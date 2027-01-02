local store = require("ubipi.frontend-store")
local directories = require("ubipi.directory-history")
local transport = require("ubipi.service-connection")
local mux = require("ubipi.mux")
local ui = require("ubipi.ui")
local M = {}
local hosts, started, timer = {}, false, nil
local reminder_checked = {}
local pending_deletions = {}
local network, reading_network, announced_inactive
local function notify(message) require("ubipi.logs").notify(tostring(message), vim.log.levels.WARN, { title = "ubipi hosts" }) end
-- The outcome of something the user just asked for, also shown in the sidebar.
local function tell(message) require("ubipi.logs").notify(tostring(message), vim.log.levels.WARN, { title = "ubipi hosts", show = true }) end
local function uid() return vim.fn.sha256(tostring(vim.uv.hrtime()) .. ":" .. vim.fn.getpid()) end
local function host_label(host)
	local endpoint = host.remote or host.service_remote or host.root or host.service_root
	return (host.alias or "Saved host") .. (endpoint and (" (" .. endpoint .. ")") or "")
end
local function thread_title(row)
	return type(row.name) == "string" and row.name:match("%S") and row.name or "Untitled thread"
end
local function thread_label(host, thread_id)
	for _, row in ipairs(host and host.rows or {}) do
		if row.id == thread_id then return thread_title(row) end
	end
	return "Thread"
end
-- The default order of projects, the same as in the web UI. An invalid project can lack a name.
local function by_name(projects)
	for _, project in ipairs(projects) do project.name = project.name or "Unreadable project" end
	table.sort(projects, function(a, b)
		local left, right = vim.fn.tolower(a.name), vim.fn.tolower(b.name)
		if left ~= right then return left < right end
		return a.id < b.id
	end)
	return projects
end
local function outcome_label(receipt)
	local lines = { receipt.status or "unknown" }
	if receipt.error then table.insert(lines, receipt.error.message) end
	local result = receipt.result or {}
	if result.archived ~= nil then table.insert(lines, result.archived and "Thread archived" or "Thread unarchived") end
	if result.deleted then table.insert(lines, "Thread deleted") end
	if result.mode then table.insert(lines, "Mode: " .. result.mode) end
	if result.enabled ~= nil then table.insert(lines, result.enabled and "Enabled" or "Disabled") end
	if result.changed ~= nil then table.insert(lines, result.changed and "Changed" or "Unchanged") end
	return table.concat(lines, "\n")
end
local function flush_cache(host)
	if not host.cache_dirty or host.cache_retry_at and vim.uv.now() < host.cache_retry_at then return end
	local ok = store.update("discovery", vim.empty_dict(), function(data)
		local rows = {}
		for index, row in ipairs(host.rows) do
			-- Discovery readers do not use the live sequence; a sequence-only update need not write to disk.
			if type(row.live) == "table" and row.live.sequence ~= nil then
				row = vim.tbl_extend("force", {}, row)
				row.live = vim.tbl_extend("force", {}, row.live)
				row.live.sequence = nil
			end
			rows[index] = row
		end
		data[host.host_id] = { threads = rows, projects = host.projects }
		return true
	end)
	host.cache_dirty = not ok
	host.cache_retry_at = not ok and vim.uv.now() + 1000 or nil
end
local function cache(host, result)
	local desktop = not host.remote and result.desktopNotifications or nil
	local desktop_changed = not vim.deep_equal(host.desktop_notifications, desktop)
	host.desktop_notifications = desktop
	host.rows, host.cache_dirty = result.threads, true
	local capabilities = vim.tbl_filter(function(c) return c ~= "projects.hub" end, host.hello.capabilities)
	if result.projects then table.insert(capabilities, "projects.hub") end
	host.hello.capabilities = capabilities
	if host.key == "local" and result.registryGeneration ~= host.generation then
		host.generation = result.registryGeneration
		vim.schedule(M.refresh)
	end
	host.projects = M.supports(host, "projects.hub") and by_name(result.projects or {}) or nil
	host.projects_from = host.connection
	for _, row in ipairs(host.rows) do
		require("ubipi.logs").thread_failure(host.host_id, host.alias, row.id, row.lastFailure,
			row.live and row.live.phase)
	end
	flush_cache(host)
	local frontend = package.loaded["ubipi.service-frontend"]
	if frontend and frontend.host_rows_changed then frontend.host_rows_changed(host.host_id, desktop_changed) end
end
local function stop(host)
	if host.connected then
		vim.schedule(function()
			local frontend = package.loaded["ubipi.service-frontend"]
			if frontend and frontend.host_rows_changed then frontend.host_rows_changed(host.host_id) end
		end)
	end
	if host.connection then host.connection.close() end
	if reading_network == host.connection then reading_network = nil end
	host.connection, host.connected, host.connecting = nil, false, false
	local waiters = host.waiters or {}; host.waiters = nil
	for _, callback in ipairs(waiters) do callback(false) end
end
-- Discovery transport failure says nothing about the independent thread bridge.
-- Only registry changes and deliberate host actions revoke that attachment.
local function detach_frontend(host, reason)
	local frontend = package.loaded["ubipi.service-frontend"]
	if frontend and frontend.host_disabled then frontend.host_disabled(host.host_id, M.target(host), reason) end
end
local update_job, update_buf, update_win, check_version
-- "update", or "restart" to only restart the servers.
local update_action = "update"
local update_ns = vim.api.nvim_create_namespace("UbipiUpdate")
local function update_visible() return update_win and vim.api.nvim_win_is_valid(update_win) end
local function show_update()
	if update_visible() then vim.api.nvim_set_current_win(update_win); return end
	local width = math.max(1, math.min(90, vim.o.columns - 4))
	local height = math.max(1, math.min(16, vim.o.lines - 4))
	update_win = vim.api.nvim_open_win(update_buf, true, {
		relative = "editor", width = width, height = height,
		row = math.max(0, math.floor((vim.o.lines - height) / 2) - 1),
		col = math.max(0, math.floor((vim.o.columns - width) / 2) - 1),
		style = "minimal", border = "rounded", title = " ubipi " .. update_action .. " ", footer = " q hide ",
		zindex = 45, -- Keep the confirmation picker above this window.
	})
	vim.wo[update_win].wrap, vim.wo[update_win].linebreak = true, true
	vim.api.nvim_win_set_cursor(update_win, { vim.api.nvim_buf_line_count(update_buf), 0 })
end
local function reset_update()
	if not update_buf or not vim.api.nvim_buf_is_valid(update_buf) then
		update_buf = vim.api.nvim_create_buf(false, true)
		vim.bo[update_buf].bufhidden = "hide"
		for _, key in ipairs({ "q", "<Esc>" }) do
			vim.keymap.set("n", key, function()
				if update_visible() then vim.api.nvim_win_close(update_win, true) end
			end, { buffer = update_buf, silent = true, desc = "Hide ubipi update" })
		end
	end
	vim.bo[update_buf].modifiable = true
	vim.api.nvim_buf_set_lines(update_buf, 0, -1, false, {})
	vim.bo[update_buf].modifiable = false
end
local function update_line(text, level)
	require("ubipi.logs").add(level, (update_action == "restart" and "Restart: " or "Update: ") .. text)
	local lines = vim.split(text, "\n", { plain = true })
	local first = vim.api.nvim_buf_line_count(update_buf)
	if first == 1 and vim.api.nvim_buf_get_lines(update_buf, 0, 1, false)[1] == "" then first = 0 end
	vim.bo[update_buf].modifiable = true
	vim.api.nvim_buf_set_lines(update_buf, first, -1, false, lines)
	vim.bo[update_buf].modifiable = false
	if level == vim.log.levels.ERROR then
		for row = first, first + #lines - 1 do
			vim.api.nvim_buf_set_extmark(update_buf, update_ns, row, 0, { line_hl_group = "ErrorMsg" })
		end
	end
	if update_visible() then vim.api.nvim_win_set_cursor(update_win, { first + #lines, 0 }) end
end
-- Updating remote hosts alone may not have installed a local frontend.
local function frontend_installed(commit)
	local versions = vim.fs.dirname(require("ubipi.build-info").snapshot().app_root)
	local selected = vim.uv.fs_realpath(vim.fs.joinpath(vim.fs.dirname(versions), "current"))
	return vim.fs.basename(versions) == "versions" and selected ~= nil and vim.fs.dirname(selected) == versions
		and vim.startswith(vim.fs.basename(selected), commit .. "-full-")
end
-- Relaunch when possible; otherwise return what the user needs to do.
local function relaunch_updated(commit)
	if not frontend_installed(commit) then return "Hosts updated. Install the matching frontend locally before relaunching." end
	require("ubipi.service-frontend").restart_frontend()
end
local function run_update(action)
	if update_job then show_update(); return end
	update_action = action
	local job, commit, last, last_level
	reset_update()
	show_update()
	local function report(text, level)
		last, last_level = text, level or vim.log.levels.INFO
		update_line(last, last_level)
	end
	local consume = require("ubipi.service-frames").new(function(event)
		if event.type == "progress" then report(event.message)
		elseif event.type == "error" then report(event.message, vim.log.levels.ERROR)
		elseif event.type == "confirm" then
			local answered = false
			local function answer(confirmed)
				if answered or update_job ~= job then return end
				answered = true
				vim.fn.chansend(job, confirmed and "yes\n" or "no\n")
			end
			ui.confirm(event.prompt .. "\n" .. event.warning, action == "restart" and "Restart servers" or "Update and restart",
				function() answer(true) end, nil, function() answer(false) end)
		elseif event.type == "updated" then commit = event.commit end
	end, function(err)
		report(err, vim.log.levels.ERROR)
		vim.fn.jobstop(job)
	end)
	local cmd = { "node", vim.fs.joinpath(vim.g.ubipi_root, "server/dist/update.js"), "--frontend" }
	if action == "restart" then table.insert(cmd, "--restart") end
	job = vim.fn.jobstart(cmd, {
		on_stdout = function(_, chunks) consume(chunks) end,
		stderr_buffered = true,
		on_stderr = function(_, lines)
			local err = vim.trim(table.concat(lines, "\n"))
			if err ~= "" then report(err, vim.log.levels.ERROR) end
		end,
		on_exit = vim.schedule_wrap(function(_, code)
			update_job = nil
			if code ~= 0 then
				if last_level ~= vim.log.levels.ERROR then report(action == "restart" and "Restart failed." or "Update failed.", vim.log.levels.ERROR) end
			elseif commit then
				local message = relaunch_updated(commit)
				if not message then return end
				report(message)
			end
			-- Hiding the window must not hide the outcome.
			if last and not update_visible() then require("ubipi.logs").display(last, last_level) end
			if action == "restart" then
				for _, host in pairs(hosts) do
					if host.connected then check_version(host) end
				end
			end
		end),
	})
	if job <= 0 then report("Could not start the updater.", vim.log.levels.ERROR); return end
	update_job = job
end
function M.update_all() run_update("update") end
function M.restart_all() run_update("restart") end

local function close_warning(host)
	if host.warning_buf then require("ubipi.pending-picker").close_fzf(host.warning_buf) end
	host.warning_buf = nil
end
check_version = function(host)
	-- Relaunching now would end the restart job; it checks versions when it exits.
	if update_job and update_action == "restart" then return end
	local hello = host.hello
	local commit = hello.buildCommit
	local frontend = require("ubipi.build-info").snapshot().commit
	if not commit or frontend == "" or host.warned_commit == commit then return end
	-- The host changed builds, so an open warning is out of date.
	close_warning(host)
	host.warned_commit = nil
	if commit == frontend then return end
	if not update_job and frontend_installed(commit) then
		-- Threads wait for their own host to finish restarting.
		local own_host = require("ubipi.service-frontend").config.expected_host
		if own_host and own_host ~= host.host_id then return end
		host.warned_commit = commit
		require("ubipi.service-frontend").restart_frontend()
		return
	end
	host.warned_commit = commit
	if update_job then return end
	local warning = ("%s runs %s; this frontend runs %s."):format(host.alias, commit:sub(1, 10), frontend:sub(1, 10))
	if not vim.tbl_contains(hello.capabilities, "service.install") then
		notify(warning .. " Reinstall and restart this server manually to enable updates.")
	else
		vim.ui.select({ "Update all hosts", "Dismiss" }, { prompt = warning,
			on_create = function(event) host.warning_buf = event.bufnr end }, function(choice)
			if choice == "Update all hosts" and host.connected and host.hello.buildCommit == commit then M.update_all() end
		end)
	end
end
local function connect(host)
	if host.connection or host.connecting or host.retry_at and vim.uv.now() < host.retry_at then return end
	host.connecting, host.error = true, nil
	local connection
	connection = transport.open(host, function(record)
		if host.connection ~= connection then return end
		if record.type == "hello" then
			local hello = record.result
			if not vim.tbl_contains(hello.capabilities or {}, "threads.subscribe") then
				host.error = "Incompatible discovery protocol"; host.retry_at = vim.uv.now() + 30000; stop(host); return
			end
			if host.host_id and host.host_id ~= hello.hostId then
				host.error = "Service identity changed"; host.retry_at = vim.uv.now() + 30000; stop(host); return
			end
			host.host_id, host.hello, host.connected, host.connecting = hello.hostId, hello, true, false
			host.target.host_id = hello.hostId
			host.attempts, host.retry_at = 0, nil
			if host.key == "local" then vim.schedule(M.refresh) end
			local waiters = host.waiters or {}; host.waiters = nil
			for _, callback in ipairs(waiters) do callback(true) end
			if host.connection ~= connection then return end
			connection.request("threads.subscribe", {}, function(ok, result)
				if host.connection ~= connection then return end
				if ok and result.hostId == host.host_id and result.serviceEpoch == hello.serviceEpoch then
					cache(host, result)
					check_version(host)
					M.maybe_prompt_archive(host.host_id)
				else host.error = result.message or "Invalid thread summaries"; host.retry_at = vim.uv.now() + 30000; stop(host) end
			end)
		elseif record.type == "summaries" then
			if host.connected and record.result.hostId == host.host_id
				and record.result.serviceEpoch == host.hello.serviceEpoch then cache(host, record.result) end
		elseif record.type == "disconnected" then
			require("ubipi.logs").add(vim.log.levels.WARN, "Discovery disconnected: " .. tostring(record.message),
				{ host = host_label(host), host_id = host.host_id, code = record.code,
					connection_id = record.connectionId or host.hello and host.hello.connectionId },
				{ host = host.host_id or host.key, host_label = host.alias })
			host.error, host.attempts = record.message, (host.attempts or 0) + 1
			host.retry_at = vim.uv.now() + math.min(30000, 1000 * 2 ^ math.min(host.attempts - 1, 5))
			stop(host)
		end
	end)
	host.connection = connection
end
local function reconcile()
	local machine = hosts["local"]
	if not machine then
		local target = { key = "local", alias = "localhost", root = vim.env.UBIPI_SERVICE_ROOT }
		machine = vim.tbl_extend("force", target, { target = vim.deepcopy(target), rows = {} })
		hosts["local"] = machine
	end
	local retained = { ["local"] = true }
	for _, member in ipairs(network and network.registry.members or {}) do
		if member.hostId == network.self then
			machine.alias, machine.target.alias = member.alias, member.alias
		else
			local key = member.hostId
			local target = { key = key, host_id = key, alias = member.alias, remote = member.remote, enabled = member.enabled ~= false }
			local host = hosts[key]
			if host and (host.remote ~= target.remote or host.target.enabled ~= target.enabled) then
				if not target.enabled then detach_frontend(host, "Host disabled in this network") end
				stop(host)
				host.retry_at = nil
			end
			if not host then
				local loaded, data = pcall(store.load, "discovery", vim.empty_dict())
				local saved = loaded and type(data) == "table" and data[key] or {}
				host = { key = key, host_id = key, rows = saved.threads or {},
					projects = type(saved.projects) == "table" and by_name(saved.projects) or nil }
				hosts[key] = host
			end
			host.alias, host.remote, host.target = member.alias, member.remote, target
			retained[key] = true
		end
	end
	for key, host in pairs(hosts) do
		if not retained[key] then
			detach_frontend(host, "Host removed from this network"); stop(host); hosts[key] = nil
		else
			if host.target.enabled ~= false then connect(host) end
			flush_cache(host)
		end
	end
end

function M.network_request(method, payload, callback, quiet)
	local local_host = hosts["local"]
	if not local_host or not local_host.connected then return callback(false, { message = "The local service is not connected" }) end
	return local_host.connection.request(method, payload, callback, quiet)
end

function M.refresh()
	reconcile()
	local machine = hosts["local"]
	if not machine.connected or reading_network then return end
	local connection = machine.connection
	reading_network = connection
	M.network_request("hub.status", {}, function(ok, status)
		if reading_network == connection then reading_network = nil end
		if not ok or machine.connection ~= connection then return end
		local prior = network
		network = status
		if not prior or prior.revision ~= status.revision or prior.active ~= status.active then
			reconcile()
			local frontend = package.loaded["ubipi.service-frontend"]
			if frontend and frontend.host_rows_changed then frontend.host_rows_changed(machine.host_id) end
		end
		if #status.inactive > 0 and announced_inactive ~= status.registry.group then
			announced_inactive = status.registry.group
			tell("Inactive project copies on this machine: " .. table.concat(status.inactive, ", "))
		end
	end, true)
end
function M.start()
	if started then return end
	started = true
	M.refresh()
	timer = vim.uv.new_timer()
	timer:start(1000, 1000, vim.schedule_wrap(M.refresh))
end
-- Each service reports the Rex server it runs alongside. Settled once no
-- enabled host is still connecting.
function M.find_rex_host(rex_host_id)
	local settled = true
	for _, host in pairs(hosts) do
		if host.connected and host.hello.rexHostId == rex_host_id then return host, true end
		if host.target.enabled ~= false and host.connecting then settled = false end
	end
	return nil, settled
end
function M.find(identity)
	if not identity then return end
	local fallback
	for _, host in pairs(hosts) do
		if host.host_id == identity then
			if host.connected then return host end
			if not fallback or fallback.target.enabled == false and host.target.enabled ~= false then fallback = host end
		end
	end
	return fallback
end
local function notification_service(identity)
	local host = M.find(identity)
	return host and not host.remote and host or hosts["local"]
end
-- A service without a separate default for these threads treats them like any other.
local function coordinator_started(prefs, identity, thread_id)
	if not prefs or prefs.coordinatorDefaultEnabled == nil then return false end
	local host = M.find(identity)
	for _, row in ipairs(host and host.rows or {}) do
		if row.id == thread_id then return row.managed == true or (row.managed == nil and row.origin == "coordinator") end
	end
	return false
end
function M.notification_status(identity, thread_id)
	if not identity or not thread_id then return nil end
	local service = notification_service(identity)
	local prefs = service and service.connected and service.desktop_notifications
	if not prefs then return nil end
	local enabled = prefs.overrides[identity .. ":" .. thread_id]
	if enabled == nil then
		if coordinator_started(prefs, identity, thread_id) then enabled = prefs.coordinatorDefaultEnabled
		else enabled = prefs.defaultEnabled end
	end
	return enabled and "notify on" or "notify off"
end
function M.toggle_notifications(identity, thread_id)
	if not identity or not thread_id then return nil, "No thread to notify about" end
	M.start()
	local service = notification_service(identity)
	if not service or not service.connected then return nil, "Local notification service disconnected" end
	if not vim.tbl_contains(service.hello.capabilities or {}, "notifications.desktop.toggle") then
		return nil, "Update and restart the local notification service"
	end
	local origin = coordinator_started(service.desktop_notifications, identity, thread_id) and "coordinator" or nil
	service.connection.request("notifications.desktop.toggle", { hostId = identity, threadId = thread_id, origin = origin }, function(ok, result)
		if ok then notify(result.enabled and "Desktop notifications on" or "Desktop notifications off")
		else notify(result.message or "Could not change desktop notifications") end
	end)
	return true
end
local function known_hosts(connected_only)
	local owners = {}
	local keys = vim.tbl_keys(hosts); table.sort(keys)
	for _, key in ipairs(keys) do
		local host = hosts[key]
		if host.host_id and (not connected_only or host.connected) then
			local previous = owners[host.host_id]
			if not previous or host.connected and not previous.connected then owners[host.host_id] = host end
		end
	end
	return owners
end

function M.supports(host, capability)
	return vim.tbl_contains(host.hello and host.hello.capabilities or {}, capability)
end

-- Every host with a known identity, by alias.
function M.identified()
	local list = vim.tbl_values(known_hosts())
	table.sort(list, function(a, b) return a.alias < b.alias or a.alias == b.alias and a.host_id < b.host_id end)
	return list
end

-- The registry identifies the hub even while its project rows are unavailable.
local function hub_host()
	return network and M.find(network.hub) or nil
end

-- The hub's project rows, whether they are only the last known ones, and the hub; nil without a hub.
function M.projects()
	local hub = hub_host()
	if not hub then return nil end
	-- A first connection attempt in progress is not reported as offline.
	local offline = not hub.connected and (hub.target.enabled == false or hub.retry_at ~= nil or (hub.attempts or 0) > 0)
	return hub.projects, offline, hub
end

function M.project(id)
	for _, project in ipairs(id and M.projects() or {}) do
		if project.id == id then return project end
	end
end

local function clean(value) return (tostring(value):gsub("%c", " ")) end
local function repository_name(repo, parts)
	local path = clean(repo):gsub("/+$", ""):gsub("%.git$", ""):gsub(":", "/")
	local names = vim.split(path, "/", { trimempty = true })
	return table.concat(names, "/", math.max(1, #names - parts + 1))
end
-- The repository's own name, with its owner if the project has another one of that name.
function M.repository_name(project, repo)
	local name = repository_name(repo, 1)
	for _, other in ipairs(project and project.repos or {}) do
		if other ~= repo and repository_name(other, 1) == name then return repository_name(repo, 2) end
	end
	return name
end
-- Names for a directory that ubipi chose for a project thread, whose path says nothing. Nil for other directories.
function M.place_name(project_id, place)
	if not place then return nil end
	local project = M.project(project_id)
	if not project_id then return place.repo and M.repository_name(nil, place.repo) or "project workspace" end
	local name = project and project.name and clean(project.name) or "project"
	return place.repo and name .. "/" .. M.repository_name(project, place.repo) or name
end
-- The same before the host has reported the thread.
function M.unstarted_place(cwd)
	return type(cwd) == "string" and cwd:find("/project-workspaces/", 1, true) and vim.empty_dict() or nil
end
function M.directory_name(entry)
	return M.place_name(entry.project_id, entry.place) or vim.fn.fnamemodify(type(entry.cwd) == "string" and entry.cwd or "", ":t")
end
local function row_directory(row)
	local directory = M.place_name(row.projectId, row.place) or row.cwd
	return directory and " | " .. directory or ""
end

-- The project if new threads can start in it, else nil and the reason. Without current
-- rows from the hub it is kept; the hub itself then refuses it.
function M.startable_project(id)
	local hub = id and hub_host()
	if not hub or not hub.connected or hub.projects_from ~= hub.connection then return id end
	local project = M.project(id)
	if not project then return nil, "The project no longer exists" end
	if project.error then return nil, "Project " .. project.name .. " is invalid on the hub" end
	if project.archived then return nil, "Project " .. project.name .. " is archived" end
	return id
end

local navigations = 0
-- A check for late replies: false once the user opened or started something else.
function M.still_here()
	navigations = navigations + 1
	local mine, frontend = navigations, require("ubipi.service-frontend")
	local same_thread = frontend.config.role == "thread" and frontend.selection_check()
	return function() return navigations == mine and (not same_thread or same_thread()) end
end

-- Current status of a project's coordinator, or nil while it is not running.
function M.coordinator_status(project)
	local hub = hub_host()
	for _, row in ipairs(hub and hub.connected and project.coordinatorThreadId and hub.rows or {}) do
		if row.id == project.coordinatorThreadId then return row.live and (row.live.status or "Idle") end
	end
end

local project_thread_states = { Working = "working", Compacting = "working", Retrying = "working", Busy = "working", Waiting = "blocked" }
-- Project discovery only carries board totals, which cannot identify blocked threads.
-- Count open threads on all hosts, including those last seen open on disconnected hosts.
function M.project_threads(id)
	local counts = { total = 0, working = 0, blocked = 0, idle = 0, offline = 0 }
	for _, host in pairs(known_hosts()) do
		for _, row in ipairs(host.rows) do
			if row.projectId == id and not row.parentThreadId and row.role ~= "coordinator" and not row.archived
				and row.live and row.live.status ~= "Stopped" then
				local state = not host.connected and "offline" or project_thread_states[row.live.status] or "idle"
				counts.total, counts[state] = counts.total + 1, counts[state] + 1
			end
		end
	end
	return counts
end

function M.is_hub(identity)
	local hub = hub_host()
	return hub ~= nil and hub.host_id == identity
end

-- Change or read projects on the hub. Failures reach the callback as { code, message }, without a code if
-- the hub did not answer. Returns the connection; closing it deliberately drops the callback.
function M.hub_request(method, payload, callback)
	local hub = hub_host()
	if not hub then return callback(false, { message = "The hub is unavailable. Check :UbipiHosts." }) end
	if not hub.connected then
		return callback(false, { message = "The hub " .. hub.alias .. " is not connected; projects can't be opened or changed." })
	end
	hub.connection.request(method, payload, callback)
	return hub.connection
end

function M.organize(payload, entry, on_success)
	if not entry.thread_id then return nil, "Wait for the thread to be created first" end
	local host = M.find(entry.host_id)
	if not host or not host.connected then return nil, "Host disconnected; cached threads cannot be changed" end
	if not M.supports(host, payload.action == "project" and "projects" or "host.organize") then
		return nil, host_label(host) .. ": update this host first; it does not support this"
	end
	payload = vim.tbl_extend("force", payload, { threadId = entry.thread_id, serviceEpoch = host.hello.serviceEpoch })
	host.connection.request("host.organize", payload, function(ok, result)
		if not ok then tell(host_label(host) .. ": " .. result.message)
		elseif on_success then on_success() end
	end)
	return true
end

-- Subagents in spawn order: the parent thread's run record plus the subagent's own
-- thread row (status, directory, controller) and its team color.
function M.team_members(identity, parent_id)
	local host = M.find(identity)
	local runs, rows, members = {}, {}, {}
	for _, row in ipairs(host and host.rows or {}) do
		if row.id == parent_id and row.live then
			for _, run in ipairs(row.live.subagentRuns or {}) do runs[run.runId] = run end
		end
		if row.parentThreadId == parent_id then table.insert(rows, row) end
	end
	table.sort(rows, function(a, b) return (a.createdAt or "") < (b.createdAt or "") end)
	for index, row in ipairs(rows) do
		local member = vim.tbl_extend("force", { runId = row.id, slug = row.name, status = "Stopped" }, runs[row.id] or {})
		member.thread_status = host.connected and (row.live and (row.live.status or "Idle") or "Stopped") or "Unknown"
		member.cwd = row.live and row.live.cwd or row.cwd
		member.controller = row.live and row.live.controller
		member.color = require("ubipi.team-colors").subagent(index)
		table.insert(members, member)
	end
	return members
end

local function list_entries(attachments)
	attachments = attachments or {}
	local owners, entries = known_hosts(), {}
	local identities = vim.tbl_keys(owners); table.sort(identities)
	for _, identity in ipairs(identities) do
		local host = owners[identity]
		for _, row in ipairs(host.rows) do
			if not row.continuedBy and not row.parentThreadId and row.role ~= "coordinator" and not row.archived and (row.live or row.pinned) then
				local id = vim.json.encode({ identity, row.id })
				local live, focused = host.connected and row.live or {}
				local chosen = { model = live.model, thinking_level = live.thinkingLevel }
				for _, pane in ipairs(attachments) do
					if pane.host_id == identity and pane.thread_id == row.id then
						focused = math.max(focused or 0, pane.last_focused_at or 0)
						chosen = pane.pending_model or chosen
					end
				end
				local members = M.team_members(identity, row.id)
				table.insert(entries, { id = id, host_id = identity, thread_id = row.id, host_name = host.alias,
					connected = host.connected == true, status = host.connected and (row.live and (live.status or "Idle") or "Stopped") or "Unknown",
					project_id = row.projectId, managed = row.managed, check = row.check, branches = row.branches, pinned = row.pinned, live = row.live ~= nil, created_at = row.createdAt,
					title = thread_title(row), cwd = row.cwd, place = row.place,
					location = host.alias, controller = live.controller, activity = live.busyLabel,
					workspace_cwd = row.live and row.live.cwd or row.cwd, editing = row.live and row.live.editing, last_focused_at = focused,
					subagent_runs = members,
					running_commands = tonumber(live.runningCommands) or 0, unresolved_commands = tonumber(live.unresolvedCommands) or 0,
					access_mode = live.accessMode, integration_mode = live.integrationMode, review_mode = live.reviewMode,
					model = chosen.model, thinking_level = chosen.thinking_level,
					notification_status = M.notification_status(identity, row.id),
					service_epoch = host.hello and host.hello.serviceEpoch,
					runtime_revision = row.live and row.live.runtimeRevision })
			end
		end
	end
	-- An empty frontend has a pane identity, never a fabricated owner thread ID.
	for _, pane in ipairs(attachments) do
		if pane.frontend_attachment and not pane.thread_id then
			local host = M.find(pane.host_id)
			local entry = vim.deepcopy(pane)
			entry.id = "pane:" .. pane.id
			entry.frontend_pane, entry.project_id = pane.id, pane.intended_project
			entry.place = pane.intended_project and M.unstarted_place(pane.cwd) or nil
			entry.host_name = host and host.alias or "Unconnected frontend"
			entry.location = host and host.alias or pane.location
			entry.is_new_thread = true
			if pane.pending_model then entry.model, entry.thinking_level = pane.pending_model.model, pane.pending_model.thinking_level end
			table.insert(entries, entry)
		end
	end
	return entries
end
function M.list()
	M.start()
	return list_entries(mux.available() and mux.list())
end
function M.list_async(callback)
	M.start()
	if mux.available() then
		mux.list_async(function(attachments) callback(list_entries(attachments)) end)
	else
		vim.schedule(function() callback(list_entries()) end)
	end
end
function M.expected_identity(target)
	if target.service_remote and network then
		for _, member in ipairs(network.registry.members) do
			if member.remote == target.service_remote then return member.hostId end
		end
	end
end
function M.target(host)
	return { service_root = host.root, service_remote = host.remote, expected_host = host.host_id }
end
local function launch_thread(host, thread_id, cwd, project_id, source)
	local config = require("ubipi.service-frontend").config
	local function add_sidebar(pane)
		mux.ensure_sidebar(config.launcher, pane, function(ok, err)
			if not ok then notify("Thread opened without its sidebar: " .. err) end
		end)
	end
	return mux.launch_service(config.launcher, M.target(host), thread_id, cwd, project_id,
		{ on_open = config.role == "sidebar" and add_sidebar or nil,
			model = source and source.model, thinking_level = source and source.thinking_level })
end
function M.open(entry)
	navigations = navigations + 1
	if entry.frontend_pane then return mux.focus(entry.frontend_pane) end
	local host = M.find(entry.host_id)
	if not host or not host.connected then return nil, "Host disconnected; cached rows cannot be attached or mutated" end
	local live = false
	for _, row in ipairs(host.rows or {}) do
		if row.id == entry.thread_id then
			if row.archived and not entry.resumed then notify("Thread is archived on " .. host.alias .. "; explicitly unarchive it in :UbipiThreads before resuming."); return true end
			live = row.live and row.live.status ~= "Stopped"
			break
		end
	end
	if not mux.available() then return nil, "Opening a thread from this view requires a supported terminal multiplexer" end
	local panes, err = mux.list()
	if not panes then return nil, err end
	for _, pane in ipairs(panes) do
		if pane.host_id == entry.host_id and pane.thread_id == entry.thread_id then
			-- A reserved pane is already launching with --resume.
			if not live and not pane.is_starting and pane.pid ~= vim.fn.getpid() then
				local requested, failure, code = mux.resume_frontend(pane)
				if not requested then
					if code == "busy" then return nil, failure end
					notify(failure)
				end
			end
			return mux.focus(pane.id)
		end
	end
	return launch_thread(host, entry.thread_id)
end
-- Opening a project opens its coordinator, which the hub creates or resumes first.
function M.open_project(id)
	local project = M.project(id)
	if not project then return nil, "The hub does not know this project" end
	if project.error then return nil, "Project " .. project.name .. " can't be opened: " .. project.error end
	if project.archived then return nil, "Project " .. project.name .. " is archived; unarchive it first" end
	local _, _, hub = M.projects()
	local wanted, as_client = M.still_here(), mux.keep_client and mux.keep_client()
	M.hub_request("project.coordinator", { projectId = id }, function(ok, result)
		if not wanted() then return end
		if not ok then return tell(result.message) end
		-- The hub's summaries can still show the coordinator as archived or stopped.
		local function open() return M.open({ host_id = hub.host_id, thread_id = result.threadId, resumed = true }) end
		local opened, err
		if as_client then opened, err = as_client(open) else opened, err = open() end
		if not opened then tell(err) end
	end)
	return true
end
local function saved_request(host, envelope, callback)
	local key = host.host_id .. "/" .. envelope.id
	-- Persist intent before delivery. Recovery only looks up this exact ID.
	local ok, err = store.update("saved-requests", vim.empty_dict(), function(data)
		for _, item in pairs(data) do
			if item.host_id == host.host_id and item.envelope.payload.threadId == envelope.payload.threadId
				and not item.reviewed and (not item.receipt or item.receipt.status == "accepted" or item.receipt.status == "unknown" or item.receipt.status == "uncertain") then
				return nil, "The original request may already have run. Inspect :UbipiSavedOperations before authorizing new work."
			end
		end
		data[key] = { envelope = envelope, host_id = host.host_id, target = M.target(host) }
		return true
	end)
	if not ok then
		notify("Saved-thread request was not sent: " .. tostring(err))
		if callback then callback({ status = "not_sent", error = { message = tostring(err) } }) end
		return
	end
	local connection = host.connection
	connection.request("host.command", envelope, function(success, receipt)
		if success then
			local saved, failure = store.update("saved-requests", vim.empty_dict(), function(data)
				if data[key] then data[key].receipt = receipt end
				return true
			end)
			if not saved then notify("Couldn't save the result. Check :UbipiSavedOperations for details: " .. tostring(failure)) end
			notify(envelope.operation .. ": " .. receipt.status .. (receipt.error and ("\n" .. receipt.error.message) or ""))
			if callback then callback(receipt) end
		else
			notify("Couldn't confirm whether the request succeeded. " .. tostring(receipt.message or "Lost connection.") .. " Check :UbipiSavedOperations.")
			if callback then callback({ status = "unknown", error = { message = receipt.message or "Disconnected; inspect :UbipiSavedOperations" } }) end
		end
	end)
end
function M.saved_operations()
	M.start()
	local data = store.load("saved-requests", vim.empty_dict())
	local entries = vim.tbl_values(data)
	vim.ui.select(entries, { prompt = "Check saved-thread requests", format_item = function(item)
		local host = M.find(item.host_id)
		return host_label(host or item.target or {}) .. " | " .. thread_label(host, item.envelope.payload.threadId)
			.. " | " .. item.envelope.operation .. " | " .. (item.receipt and item.receipt.status or "unknown")
	end }, function(item)
		if not item then return end
		local host = M.find(item.host_id)
		if not host or not host.connected then notify("Connect to that host to check the result."); return end
		host.connection.request("host.status", { serviceEpoch = item.envelope.serviceEpoch, commandId = item.envelope.id }, function(ok, receipt)
			if ok then
				store.update("saved-requests", vim.empty_dict(), function(records)
					local key = item.host_id .. "/" .. item.envelope.id
					if records[key] then records[key].receipt = receipt end
					return true
				end)
				require("ubipi.logs").notify(item.envelope.operation .. ": " .. outcome_label(receipt), vim.log.levels.INFO, { title = "Saved-thread outcome" })
				if receipt.status == "unknown" or receipt.status == "uncertain" then
					ui.confirm("Original work may have partially or fully run. Inspect the thread/workspace state on that host first.", "Allow a new saved-thread request", function()
						local saved, err = store.update("saved-requests", vim.empty_dict(), function(records)
							local entry = records[item.host_id .. "/" .. item.envelope.id]
							if entry then entry.reviewed = true end
							return true
						end)
						if not saved then notify(err) end
					end, "Keep protected")
				end
			else notify(receipt.message or "Status unavailable") end
		end)
	end)
end
local function saved_actions(host, rows, operation, archived, done)
	if #rows == 0 then if done then done() end; return end
	local connection, epoch = host.connection, host.hello.serviceEpoch
	local function current() return not connection.closed and host.connected and host.connection == connection and host.hello.serviceEpoch == epoch end
	local allowed, failures, succeeded = {}, {}, 0
	local background = false
	local function pending_key(row) return host.host_id .. "/" .. row.id end
	-- Deliberate disconnects discard transport callbacks. Settle locally without replay.
	local function watch(callback)
		local waiting = true
		local function complete(ok, result)
			if not waiting then return end
			waiting = false
			callback(ok, result)
		end
		local function check_connection()
			if not waiting then return end
			if not current() then complete(false, { message = "Host connection changed; inspect :UbipiSavedOperations for any sent request" })
			else vim.defer_fn(check_connection, 100) end
		end
		vim.defer_fn(check_connection, 100)
		return complete
	end
	local verb = operation == "host.archive" and (archived and "Archive" or "Unarchive") or "Delete"
	local function failed(row, message) table.insert(failures, thread_title(row) .. ": " .. tostring(message)) end
	local function finish()
		require("ubipi.logs").notify(verb .. ": " .. succeeded .. " completed, " .. #failures .. " skipped/failed"
			.. (#failures > 0 and ("\n" .. table.concat(failures, "\n")) or "")
			.. (background and #failures > 0 and "\nReopen the list to refresh failed or skipped threads. Check :UbipiSavedOperations for requests without a confirmed result." or ""),
			#failures > 0 and vim.log.levels.WARN or vim.log.levels.INFO, { title = "ubipi threads" })
		if not background and done then done() end
	end
	local function confirm()
		if not current() then
			for _, item in ipairs(allowed) do failed(item.row, "Host connection changed; not sent") end
			finish(); return
		end
		if #allowed == 0 then finish(); return end
		local lines = { verb .. " " .. #allowed .. " threads (" .. #allowed .. " files) on " .. host_label(host) .. "?" }
		for _, item in ipairs(allowed) do
			table.insert(lines, thread_title(item.row) .. row_directory(item.row))
			local preview = item.preview
			if operation == "host.delete" then
				table.insert(lines, preview.mode == "trash" and "Move to trash on this host" or "PERMANENT deletion")
				if #(preview.workspaces or {}) > 0 then
					table.insert(lines, "Remaining worktrees will be removed and unintegrated changes discarded; existing destination changes will not be reverted.")
					for _, workspace in ipairs(preview.workspaces) do
						table.insert(lines, "Workspace: " .. workspace.worktreePath .. (workspace.retained and "" or " (retry incomplete cleanup)"))
						table.insert(lines, "Recovery patch: " .. workspace.resultPatchPath)
					end
					table.insert(lines, "Recovery patches are prepared after confirmation. Ignored untracked files, including copied ignored files, are NOT in patches and will be removed with worktrees. Patches and workspace records are kept on this host.")
				end
			end
		end
		ui.confirm(table.concat(lines, "\n"), verb, function()
			local ready = {}
			for _, item in ipairs(allowed) do
				if pending_deletions[pending_key(item.row)] then failed(item.row, "Deletion already pending")
				else table.insert(ready, item) end
			end
			allowed = ready
			if #allowed == 0 then finish(); return end
			background = operation == "host.delete"
			if background then
				for _, item in ipairs(allowed) do pending_deletions[pending_key(item.row)] = true end
			end
			local function send(index)
				local item = allowed[index]
				if not item then finish(); return end
				if not current() then
					for remaining = index, #allowed do
						pending_deletions[pending_key(allowed[remaining].row)] = nil
						failed(allowed[remaining].row, "Host connection changed; not sent")
					end
					finish(); return
				end
				local payload = { threadId = item.row.id, expectedVersion = item.preview.version, confirmed = true }
				if operation == "host.archive" then payload.archived = archived else payload.mode = item.preview.mode end
				local complete = watch(function(ok, receipt)
					pending_deletions[pending_key(item.row)] = nil
					if ok and receipt.status == "completed" then succeeded = succeeded + 1
					else failed(item.row, ok and (receipt.status .. (receipt.error and (": " .. receipt.error.message) or "")) or receipt.message) end
					send(index + 1)
				end)
				saved_request(host, { id = uid(), serviceEpoch = epoch, operation = operation, payload = payload }, function(receipt)
					complete(true, receipt)
				end)
			end
			send(1)
			if background and done then done() end
		end, nil, done)
	end
	local function preview(index)
		if not rows[index] then confirm(); return end
		if not current() then
			for _, item in ipairs(allowed) do failed(item.row, "Host connection changed; not sent") end
			for remaining = index, #rows do failed(rows[remaining], "Host connection changed; not sent") end
			finish(); return
		end
		local batch, ids = {}, {}
		local next_index = math.min(index + 128, #rows + 1)
		for position = index, next_index - 1 do
			local row = rows[position]
			if pending_deletions[pending_key(row)] then failed(row, "Deletion already pending")
			else table.insert(batch, row); table.insert(ids, row.id) end
		end
		if #batch == 0 then preview(next_index); return end
		local complete = watch(function(ok, result)
			local by_id = {}
			if ok and current() then
				for _, entry in ipairs(result.threads or {}) do by_id[entry.threadId] = entry end
			end
			for _, row in ipairs(batch) do
				local entry = by_id[row.id]
				local data = entry and entry.preview
				if not ok then failed(row, result.message)
				elseif not data then failed(row, entry and entry.error and entry.error.message or "Saved-thread preview unavailable; select it again")
				elseif operation == "host.archive" and data.archiveBlocked then failed(row, "Linked workspace protects this thread from archival")
				elseif operation == "host.archive" and data.archived == archived then failed(row, "Archive state already changed; select it again")
				else table.insert(allowed, { row = row, preview = data }) end
			end
			preview(next_index)
		end)
		connection.request("host.saved", { serviceEpoch = epoch, threadIds = ids }, complete)
	end
	preview(1)
end
function M.history_picker(identity, opts)
	M.start()
	opts = opts or {}
	local project_id = opts.project_id
	local known_project = M.project(project_id)
	local function pick(targets, all)
		if #targets == 0 then notify("No connected hosts; connect/retry in Hosts."); return end
		local rows, owners, pending = {}, {}, #targets
		local label = all and "all connected hosts" or host_label(targets[1])
		if project_id then label = label .. " · " .. (known_project and "project: " .. known_project.name or "no project") end
		local function reopen(overrides)
			local next_opts = vim.tbl_extend("force", opts, overrides or {}, { all_hosts = all })
			M.history_picker(not all and targets[1].host_id or nil, next_opts)
		end
		local function show()
			local protected = vim.deepcopy(pending_deletions)
			-- Completed receipts also override discovery snapshots captured before deletion.
			for _, item in pairs(store.load("saved-requests", vim.empty_dict())) do
				if item.envelope.operation == "host.delete" and (item.receipt and item.receipt.status == "completed"
					or not item.reviewed and (not item.receipt or item.receipt.status == "accepted" or item.receipt.status == "unknown" or item.receipt.status == "uncertain")) then
					protected[item.host_id .. "/" .. item.envelope.payload.threadId] = true
				end
			end
			rows = vim.tbl_filter(function(row) return not protected[owners[row].host.host_id .. "/" .. row.id] end, rows)
			local function status(row) return row.live and (row.live.status or "Idle") or "Stopped" end
			table.sort(rows, function(a, b)
				local stopped = status(a) == "Stopped"
				if stopped ~= (status(b) == "Stopped") then return not stopped end
				local left, right = a.lastActivityAt or a.createdAt or "", b.lastActivityAt or b.createdAt or ""
				if left ~= right then return left > right end
				if owners[a].host.host_id ~= owners[b].host.host_id then return owners[a].host.host_id < owners[b].host.host_id end
				return a.id < b.id
			end)
			local function mutate(chosen, operation)
				local groups, ordered = {}, {}
				for _, row in ipairs(chosen) do
					local owner = owners[row]
					if not groups[owner] then groups[owner] = {}; table.insert(ordered, owner) end
					table.insert(groups[owner], row)
				end
				local function next_host(index)
					local owner = ordered[index]
					if not owner then reopen(); return end
					if not owner.current() then
						notify(host_label(owner.host) .. ": host connection changed; selected threads were skipped")
						next_host(index + 1); return
					end
					saved_actions(owner.host, groups[owner], operation, not opts.archived, function() next_host(index + 1) end)
				end
				if #ordered > 0 then next_host(1) end
			end
			require("ubipi.history-picker").pick(label, rows, owners, function(row)
				local timestamp = tostring(row.lastActivityAt or row.createdAt or "Unknown time"):gsub("T", " "):gsub("%.%d+Z$", " UTC")
				return status(row) .. " | " .. (all and (owners[row].host.alias .. " | ") or "") .. thread_title(row)
					.. " | " .. timestamp .. (row.cwd and (" | " .. row.cwd) or "") .. " | " .. row.id
			end, function(chosen, preview_opts)
				if #chosen == 0 then return end
				if not opts.archived then
					local function open()
						for _, row in ipairs(chosen) do
							local owner = owners[row]
							if owner.current() then
								local ok, err = M.open({ host_id = owner.host.host_id, thread_id = row.id })
								if not ok then notify(err) end
							else notify(host_label(owner.host) .. ": host connection changed; thread was not opened") end
						end
					end
					if #chosen == 1 then open(); return end
					local lines = { "Resume/open " .. #chosen .. " threads on " .. label .. "?" }
					for _, row in ipairs(chosen) do
						table.insert(lines, host_label(owners[row].host) .. " | " .. thread_title(row) .. row_directory(row))
					end
					ui.confirm(table.concat(lines, "\n"), "Resume", open)
					return
				end
				local select_opts = vim.tbl_extend("force", preview_opts, {
					prompt = "Archived threads on " .. label .. ": " .. #chosen .. " selected",
				})
				vim.ui.select({ "Unarchive", "Delete" }, select_opts, function(action)
					if action then mutate(chosen, action == "Delete" and "host.delete" or "host.archive") end
				end)
			end, { archived = opts.archived, select_all = opts.select_all,
				on_archive = function(chosen) mutate(chosen, "host.archive") end,
				on_delete = function(chosen) mutate(chosen, "host.delete") end,
				on_toggle_view = function() reopen({ archived = not opts.archived, thread_ids = false, select_all = false }) end })
		end
		local requests = {}
		for _, host in ipairs(targets) do
			local connection, epoch = host.connection, host.hello.serviceEpoch
			local function current() return not connection.closed and host.connected and host.connection == connection and host.hello.serviceEpoch == epoch end
			local owner = { host = host, connection = connection, epoch = epoch, current = current }
			local completed = false
			local function complete(ok, result)
				if completed then return end
				completed = true
				if not current() then notify(host_label(host) .. ": host connection changed; search results were skipped")
				elseif not ok then notify(host_label(host) .. ": " .. result.message)
				else
					for _, row in ipairs(result.threads) do
						if not row.parentThreadId and row.role ~= "coordinator" and not row.deleted and (row.archived == true) == (opts.archived == true) and (not opts.thread_ids or opts.thread_ids[row.id])
							and (not project_id or (known_project and row.projectId == project_id or not known_project and not M.project(row.projectId))) then
							table.insert(rows, row); owners[row] = owner
						end
					end
				end
				pending = pending - 1
				if pending == 0 then show() end
			end
			table.insert(requests, function() if not current() then complete(false) end end)
			connection.request("threads", {}, complete)
		end
		-- Deliberate disconnects discard transport callbacks; do not hold up other hosts.
		local function check_connections()
			if pending == 0 then return end
			for _, check in ipairs(requests) do check() end
			if pending > 0 then vim.defer_fn(check_connections, 100) end
		end
		if pending > 0 then vim.defer_fn(check_connections, 100) end
	end
	if opts.all_hosts then
		local connected = vim.tbl_values(known_hosts(true))
		table.sort(connected, function(a, b) return a.host_id < b.host_id end)
		pick(connected, true)
	elseif identity then
		local host = M.find(identity)
		if not host or not host.connected then notify("Current host unavailable; connect/retry in Hosts."); return end
		pick({ host }, false)
	else
		M.select_host(function(host) pick({ host }, false) end, function()
			M.history_picker(nil, vim.tbl_extend("force", opts, { all_hosts = true }))
		end)
	end
end
function M.maybe_prompt_archive(identity)
	local host = M.find(identity)
	if not host or not host.connected or reminder_checked[identity] then return end
	local ok, config = pcall(store.load, "config", {}, "config")
	if not ok then notify(config); return end
	if config == vim.NIL then config = {} end
	if type(config) ~= "table" then notify("The hosts file must be a mapping"); return end
	local days = type(config["thread-picker"]) == "table" and config["thread-picker"]["archive-after-days"] or 180
	if type(days) ~= "number" or days <= 0 or days % 1 ~= 0 then notify("thread-picker.archive-after-days must be a positive integer"); return end
	local loaded, reminders = pcall(store.load, "archive-reminders", vim.empty_dict())
	if not loaded then notify(reminders); return end
	local now = os.time()
	if type(reminders[identity]) == "number" and now - reminders[identity] < 30 * 86400 then reminder_checked[identity] = true; return end
	local connection, epoch = host.connection, host.hello.serviceEpoch
	connection.request("threads", {}, function(success, result)
		if not host.connected or host.connection ~= connection or host.hello.serviceEpoch ~= epoch then return end
		if not success then notify(result.message); return end
		reminder_checked[identity] = true
		local cutoff, stale, count = os.date("!%Y-%m-%dT%H:%M:%S", now - days * 86400), {}, 0
		for _, row in ipairs(result.threads) do
			local timestamp = row.lastActivityAt or row.createdAt
			if not row.parentThreadId and row.role ~= "coordinator" and not row.deleted and not row.archived and not row.live and type(timestamp) == "string" and timestamp < cutoff then
				stale[row.id], count = true, count + 1
			end
		end
		if count == 0 then return end
		local should_prompt = false
		local saved, err = store.update("archive-reminders", vim.empty_dict(), function(data)
			-- Another frontend may have shown the reminder while this owner was queried.
			if type(data[identity]) ~= "number" or now - data[identity] >= 30 * 86400 then
				data[identity], should_prompt = now, true
			end
			return true
		end)
		if not saved then notify("Could not save archive reminder: " .. tostring(err)); return end
		if not should_prompt then return end
		ui.confirm("Review " .. count .. " threads on " .. host_label(host) .. " inactive for over " .. days .. " days for archiving?", "Review threads", function()
			if host.connected and host.connection == connection and host.hello.serviceEpoch == epoch then
				M.history_picker(identity, { thread_ids = stale, select_all = true })
			end
		end, "Not now")
	end, true) -- Background archive reminder.
end
local function with_connected_host(host, callback)
	local function ready(connected)
		if not connected then notify("Host unavailable; connect/retry in Hosts."); return end
		callback(host)
	end
	if host.connecting then host.waiters = host.waiters or {}; table.insert(host.waiters, ready)
	else ready(host.connected) end
end
local function sorted_hosts()
	local choices = {}
	for _, host in pairs(hosts) do table.insert(choices, host) end
	table.sort(choices, function(a, b)
		if (a.key == "local") ~= (b.key == "local") then return a.key == "local" end
		return a.alias < b.alias
	end)
	return choices
end
-- A project thread starts in a new directory of its own, never in the one of another thread.
function M.project_workspace(host, project_id, done)
	if not host or not host.connected then return tell("Host disconnected; no thread was started") end
	if not M.supports(host, "project.workspace") then
		return tell(host_label(host) .. " does not support project workspaces; update ubipi there, or start the thread on another host")
	end
	host.connection.request("project.workspace", { projectId = project_id, serviceEpoch = host.hello.serviceEpoch }, function(ok, result)
		if ok then done(result.path) else tell(result.message) end
	end)
end
function M.new_thread(project_id)
	local project = M.project(project_id)
	if project and project.error then return tell("Project " .. project.name .. " can't take new threads: " .. project.error) end
	if project and project.archived then return tell("Project " .. project.name .. " is archived; unarchive it first") end
	local wanted = M.still_here()
	M.select_host(function(host)
		if not wanted() then return end
		local connection = host.connection
		local epoch = host.hello.serviceEpoch
		local function current() return host.connected and host.connection == connection and host.hello.serviceEpoch == epoch end
		local function launch(cwd)
			if not wanted() then return tell("Something else was opened meanwhile; no thread was started") end
			if not current() then return tell("Host connection changed; no thread was started") end
			local opened, err = launch_thread(host, nil, cwd, project and project.id)
			if not opened then tell(err) end
		end
		local function browse()
			if not current() then return tell("Host connection changed; no thread was started") end
			connection.request("threads", {}, function(ok, result)
				if not current() or not wanted() then return end
				if not ok then return tell(result.message) end
				directories.owner_input({ label = host.alias, key = host.host_id,
					default = directories.default_cwd(result.threads),
					current = current, request = function(query, callback)
						connection.request("host.directories", vim.tbl_extend("force", query, { serviceEpoch = epoch }), callback)
					end }, launch)
			end)
		end
		if project then M.project_workspace(host, project.id, launch) else browse() end
	end, nil, project_id)
end
-- A new thread with the host, project, model and thinking level of another, and outside a project also its directory.
function M.new_like(entry)
	local host = M.find(entry.host_id)
	if not host or not host.connected then return nil, "Host disconnected" end
	local project_id, problem = M.startable_project(entry.project_id)
	if project_id then
		local wanted = M.still_here()
		M.project_workspace(host, project_id, function(cwd)
			if not wanted() then return tell("Something else was opened meanwhile; no thread was started") end
			local opened, err = launch_thread(host, nil, cwd, project_id, entry)
			if not opened then tell(err) end
		end)
		return true
	end
	local cwd = entry.cwd
	if type(cwd) ~= "string" or cwd == "" or entry.place then return nil, "Choose a directory on the selected host first" end
	if problem then tell(problem .. "; the thread starts without a project.") end
	return launch_thread(host, nil, cwd, nil, entry)
end

local function save_management(host_id, envelope, receipt)
	return store.update("management", vim.empty_dict(), function(records)
		records[host_id .. "/" .. envelope.id] = { host_id = host_id, envelope = envelope, receipt = receipt }
		return true
	end)
end
function M.management_operations()
	local records = store.load("management", vim.empty_dict())
	vim.ui.select(vim.tbl_values(records), { prompt = "Management outcomes", format_item = function(item)
		local host = M.find(item.host_id)
		return host_label(host or {}) .. " | " .. thread_label(host, item.envelope.threadId) .. " | " .. item.envelope.operation .. " | " .. (item.receipt and item.receipt.status or "unknown")
	end }, function(item)
		if not item then return end
		local host = M.find(item.host_id)
		if not host or not host.connected then notify("Connect to that host to check the result."); return end
		host.connection.request("thread.manage.status", { serviceEpoch = item.envelope.serviceEpoch,
			threadId = item.envelope.threadId, commandId = item.envelope.id }, function(ok, receipt)
			if not ok then notify(receipt.message); return end
			local saved, err = save_management(item.host_id, item.envelope, receipt)
			if not saved then notify(err) end
			require("ubipi.logs").notify(item.envelope.operation .. ": " .. outcome_label(receipt), vim.log.levels.INFO, { title = "Management outcome" })
		end)
	end)
end
function M.manage(entry, action, argument)
	if action == "toggle_notifications" then return M.toggle_notifications(entry.host_id, entry.thread_id) end
	if not entry.thread_id then
		if action ~= "kill" or not entry.frontend_pane then return nil, "Frontend has no thread yet" end
		ui.confirm("Close this unstarted frontend? Local drafts are preserved.", "Close frontend", function()
			local closed, err = mux.close_frontend(entry)
			if not closed then notify(err) end
		end)
		return true
	end
	if entry.status == "Stopped" then return nil, "Thread is stopped" end
	local host = M.find(entry.host_id)
	if not host or not host.connected then return nil, "Host disconnected; mutations disabled" end
	if not vim.tbl_contains(host.hello.capabilities or {}, "thread.manage") then return nil, "Server does not support thread management" end
	local preset = action == "set_mode_preset" and argument
	if preset then
		-- The owner accepts only one mode change at a time.
		action, argument = "set_" .. (preset.step or "access") .. "_mode", preset[preset.step or "access"]
	end
	local operations = { cycle_access_mode = "access.cycle", set_access_mode = "access.set",
		cycle_integration_mode = "integration.cycle", set_integration_mode = "integration.set",
		cycle_review_mode = "review.cycle", set_review_mode = "review.set",
		kill = "thread.kill", interrupt = "turn.abort" }
	local operation = operations[action]
	if not operation then return nil, "Unsupported management action" end
	local function reviews() return vim.tbl_contains(host.hello.capabilities or {}, "review.set") end
	if operation:match("^review%.") and not reviews() then return nil, "Update ubipi on this host to set its review mode" end
	local frontend = require("ubipi.service-frontend")
	local connection = host.connection
	local function send()
		if not host.connected or host.connection ~= connection or host.hello.serviceEpoch ~= entry.service_epoch then
			notify("Host changed; select the action again"); return
		end
		local payload
		if action == "cycle_access_mode" then payload = { modes = frontend.config.access_modes }
		elseif action == "cycle_integration_mode" then payload = { modes = frontend.config.integration_modes }
		elseif action == "cycle_review_mode" then payload = { modes = frontend.config.review_modes }
		elseif action == "set_access_mode" or action == "set_integration_mode" or action == "set_review_mode" then payload = { mode = argument }
		elseif action == "interrupt" then payload = {}
		else payload = { confirmed = true } end
		local envelope = { version = 1, id = uid(), threadId = entry.thread_id, serviceEpoch = entry.service_epoch,
			runtimeRevision = entry.runtime_revision, operation = operation, payload = payload }
		local saved, err = save_management(entry.host_id, envelope)
		if not saved then notify("Nothing sent: " .. tostring(err)); return end
		connection.request("thread.manage", envelope, function(ok, receipt)
			if not ok then notify(tostring(receipt.message) .. " Inspect :UbipiManagement."); return end
			local stored, failure = save_management(entry.host_id, envelope, receipt)
			if not stored then notify(failure) end
			local function finish(outcome)
				if preset and outcome.status == "completed" then
					if not preset.step and outcome.result.mode ~= preset.access then notify("Access mode unavailable; merge and review unchanged."); return end
					local step = not preset.step and "integration" or preset.step == "integration" and reviews() and "review" or nil
					if not step then notify("Thread mode preset: completed"); return end
					local sent, problem = M.manage(entry, "set_mode_preset", vim.tbl_extend("force", preset, { step = step }))
					if not sent then notify(problem) end
				elseif outcome.error and outcome.error.code == "delivery_uncertain" then
					local message = entry.title .. ": " .. outcome.error.message
					require("ubipi.logs").notify(message, vim.log.levels.ERROR, { full = message:find("\n", 1, true) ~= nil })
				else notify(operation .. ": " .. outcome.status .. (outcome.error and ("\n" .. outcome.error.message) or "")) end
			end
			local attempts = 0
			local function inspect()
				if not host.connected or host.connection ~= connection then return end
				connection.request("thread.manage.status", { serviceEpoch = envelope.serviceEpoch,
					threadId = envelope.threadId, commandId = envelope.id }, function(found, outcome)
					if not found then notify("Check :UbipiManagement to see whether the request succeeded."); return end
					local persisted, problem = save_management(entry.host_id, envelope, outcome)
					if not persisted then notify(problem) end
					attempts = attempts + 1
					if outcome.status == "accepted" and attempts < 30 then vim.defer_fn(inspect, 1000)
					else finish(outcome) end
				end)
			end
			if receipt.status == "accepted" then vim.defer_fn(inspect, 250)
			else finish(receipt) end
		end)
	end
	if action == "kill" then
		local prompt = "Stop thread and close its controller?"
		if entry.controller and not frontend.controls_thread(entry) then
			prompt = 'Thread "' .. entry.title .. '" on ' .. host.alias .. ' is controlled by '
				.. entry.controller.label .. '. Stop it and close that controller? Active work will be interrupted; history is preserved.'
		end
		ui.confirm(prompt, "Stop thread", send)
	else send() end
	return true
end

-- Browser approvals live on the host serving the page, so ask every connected host with a web UI.
-- `on_reply` returns true to stop early; otherwise `on_done` runs after the last reply or the timeout.
local function ask_web_hosts(capability, method, payload, timeout, on_reply, on_done)
	local targets, finished = {}, false
	for _, host in pairs(hosts) do
		if host.connected and vim.tbl_contains(host.hello.capabilities or {}, capability) then table.insert(targets, host) end
	end
	local waiting = #targets
	local function finish()
		if finished then return end
		finished = true
		on_done(#targets)
	end
	if waiting == 0 then return finish() end
	for _, host in ipairs(targets) do
		host.connection.request(method, payload, function(ok, result)
			if finished then return end
			if on_reply(host, ok, result) then finished = true; return end
			waiting = waiting - 1
			if waiting == 0 then finish() end
		end)
	end
	if not finished then vim.defer_fn(finish, timeout) end
end
local function browser_host_request(host, method, payload, callback)
	if not host.connected then return tell(host.alias .. " is not connected.") end
	host.connection.request(method, payload, function(ok, result)
		if ok then callback() else tell(host.alias .. ": " .. result.message) end
	end)
end
local function approve_browser(host, attempt)
	vim.ui.input({ prompt = "Name this browser or Home Screen app: " }, function(name)
		if not name or vim.trim(name) == "" then return end
		name = vim.trim(name)
		ui.confirm("Pair " .. name .. " at " .. attempt.origin .. "?\nVerify the address in the browser. This grants owner access to "
			.. host.alias .. " and, through it, to the other hosts in this network.", "Approve owner access", function()
			browser_host_request(host, "browser.pair.approve", { approvalId = attempt.approvalId, name = name, origin = attempt.origin, confirmed = true }, function()
				tell("Approved. Return to the browser to finish pairing.")
			end)
		end)
	end)
end
local function pair_browser()
	local previous = vim.fn.histnr("input")
	local ok, code = pcall(vim.fn.input, "4-digit browser code (Enter to cancel): ")
	if vim.fn.histnr("input") > previous then vim.fn.histdel("input", -1) end
	if not ok or vim.trim(code) == "" then return end
	code = vim.trim(code)
	if not code:match("^%d%d%d%d$") then return tell("Enter the four digits shown in the browser.") end
	local problems = {}
	ask_web_hosts("browser.pair", "browser.pair.preview", { code = code }, 10000, function(host, found, result)
		if found then approve_browser(host, result); return true end
		-- Every host but the one serving the page rejects the code.
		if result.code ~= "invalid_command" then table.insert(problems, host.alias .. ": " .. result.message) end
	end, function(asked)
		if asked == 0 then return tell("No connected host has the web UI enabled.") end
		table.insert(problems, 1, "No connected host recognizes this code. Get a new code, and check that the host serving the page is connected.")
		tell(table.concat(problems, "\n"))
	end)
end
local function remove_browser(host, device)
	ui.confirm("Remove browser " .. device.name .. "?\nPaired with " .. host.alias .. " at " .. device.origin .. " until "
		.. os.date("%Y-%m-%d", math.floor(device.expiresAt / 1000)) .. ". It will disconnect and stop receiving notifications.", "Remove browser", function()
		browser_host_request(host, "browser.devices.revoke", { id = device.id, confirmed = true }, function() tell("Removed browser " .. device.name .. ".") end)
	end)
end
local function browser_choices(callback)
	local choices = {}
	ask_web_hosts("browser.devices", "browser.devices.list", {}, 1000, function(host, ok, devices)
		if not ok then tell(host.alias .. ": could not list browsers: " .. devices.message); return end
		for _, device in ipairs(devices) do
			table.insert(choices, { alias = device.name .. " [browser]", run = function() remove_browser(host, device) end })
		end
	end, function()
		table.sort(choices, function(left, right) return left.alias < right.alias end)
		callback(choices)
	end)
end
-- The host of the project's newest thread, else one its repositories name.
local function preferred_host(project_id)
	local newest, preferred
	local owners, project = known_hosts(), M.project(project_id)
	for _, host in pairs(owners) do
		for _, row in ipairs(host.rows) do
			if (project and row.projectId == project_id or not project and not M.project(row.projectId))
				and directories.newer_thread(row, newest) then
				newest, preferred = row, host
			end
		end
	end
	if preferred or not project then return preferred end
	return hub_host()
end
local settings = require("ubipi.network-settings")
local network_api = {
	request = M.network_request, refresh = M.refresh, find = M.find, status = function() return network end,
	local_host = function() return hosts["local"] end,
}
function M.measure_storage(project) settings.measure(network_api, project) end
local function add_host() settings.pair(network_api, false) end
local function show_hosts(choices, callback)
	vim.ui.select(choices, { prompt = "Hosts", ubipi_select_layout = "compact", format_item = function(host)
		if host.run then return host.alias end
		local status = host.target.enabled == false and "disabled"
			or host.connected and "connected" or host.connecting and "connecting" or "disconnected"
		local label = host.alias
		if M.is_hub(host.host_id) then
			label = "\27[1;36m" .. label .. " [Hub]\27[0m"
		end
		return label .. " [" .. status .. "]"
	end }, function(host)
		if not host then return end
		if host.run then return host.run() end
		callback(host)
	end)
end
function M.select_host(callback, on_all, project_id)
	M.start()
	local choices = sorted_hosts()
	local preferred = project_id and preferred_host(project_id)
	preferred = preferred and preferred.key
	if not preferred then
		local loaded, recent = pcall(store.load, "last-host", vim.empty_dict())
		if loaded then preferred = recent.key end
	end
	for index, host in ipairs(choices) do
		if host.key == preferred then table.insert(choices, 1, table.remove(choices, index)); break end
	end
	if on_all then table.insert(choices, 1, { alias = "All hosts (connected)", run = on_all }) end
	table.insert(choices, { alias = "+ Add host", run = add_host })
	show_hosts(choices, function(host)
		local saved, err = store.update("last-host", vim.empty_dict(), function(data) data.key = host.key; return true end)
		if not saved then require("ubipi.logs").add("warn", tostring(err)) end
		with_connected_host(host, callback)
	end)
end
local function restart_supported(host)
	return host.connected and vim.tbl_contains(host.hello.capabilities or {}, "service.restart")
end
local function restart_message(host, receipt)
	if not receipt or receipt == vim.NIL then return host.alias .. ": no record of the last restart" end
	local message = host.alias .. ": server restart " .. receipt.status .. " (" .. receipt.id .. ")"
	if receipt.error then message = message .. "\n" .. receipt.error.message end
	if receipt.result then message = message .. "\nBuild: " .. receipt.result.buildId end
	return message
end
local restart_server
local function poll_restart(host, pending)
	if host.restart ~= pending then return end
	if hosts[host.key] ~= host or host.target.enabled == false then host.restart = nil; return end
	if vim.uv.hrtime() / 1e6 > pending.deadline then
		host.restart = nil
		notify(host.alias .. ": couldn't confirm whether the server restarted. Check Last server restart or service.log. Request " .. pending.id .. ".")
		return
	end
	if host.connected and host.connection and pending.connection ~= host.connection then pending.reading = false end
	if host.connected and host.connection and not pending.reading then
		pending.reading, pending.connection = true, host.connection
		host.connection.request("service.restart.status", { serviceEpoch = pending.epoch, id = pending.id }, function(ok, receipt)
			pending.reading = false
			if host.restart ~= pending or not ok or not receipt or receipt == vim.NIL then return end
			if receipt.status == "failed" then
				host.restart = nil
				notify(restart_message(host, receipt))
				if receipt.error and receipt.error.code == "thread_busy" and not pending.force then
					ui.confirm(host.alias .. ": interrupt owned work? History/workspaces kept. Threads that were open come back idle.", "Force restart server", function()
						restart_server(host, true)
					end)
				end
			elseif receipt.status == "completed" then
				if host.hello.serviceEpoch == receipt.result.serviceEpoch and host.hello.buildId == receipt.result.buildId then
					host.restart = nil
					notify(restart_message(host, receipt) .. "\nReconnect to your saved threads. Restart the frontend separately if needed.")
				else stop(host); host.retry_at = nil; M.refresh() end
			end
		end)
	elseif not host.connected then host.retry_at = nil; M.refresh() end
	vim.defer_fn(function() poll_restart(host, pending) end, 1000)
end
restart_server = function(host, force)
	if not restart_supported(host) then notify("Connect to a server supporting frontend restart first"); return end
	if host.restart then notify("A restart is pending. Use Last server restart."); return end
	local identity, epoch, connection = host.host_id, host.hello.serviceEpoch, host.connection
	local label = force and "Force restart server" or "Restart server"
	ui.confirm(label .. " on " .. host_label(host) .. "? "
		.. (force and "Interrupts owned work." or "The server must be idle."), label, function()
		if host.host_id ~= identity or host.connection ~= connection or host.hello.serviceEpoch ~= epoch then notify("Host connection changed; select restart again"); return end
		local pending = { id = uid(), epoch = epoch, force = force == true, deadline = vim.uv.hrtime() / 1e6 + 120000 }
		host.restart = pending
		connection.request("service.restart", { id = pending.id, serviceEpoch = epoch, hostId = identity, confirmed = true, force = pending.force }, function(ok, result)
			if not ok then
				if result.code and result.code ~= "disconnected" and result.code ~= "service_disconnected" then host.restart = nil end
				notify(result.message .. "\nRequest " .. pending.id .. ".")
			end
		end)
		poll_restart(host, pending)
	end)
end
local function last_restart(host)
	if not restart_supported(host) then notify("Connect to a server supporting restart status first"); return end
	host.connection.request("service.restart.status", {}, function(ok, receipt)
		if not ok then notify(receipt.message); return end
		notify(restart_message(host, receipt))
	end)
end
local function host_actions(host, on_attach)
	local actions = { "Reconnect", "Restart server", "Last server restart" }
	if on_attach then table.insert(actions, 1, "Attach current frontend") end
	local status = network
	local member = status and vim.iter(status.registry.members):find(function(entry) return entry.hostId == host.host_id end)
	if member then
		table.insert(actions, "Edit host")
		if settings.can_transfer(status, member) then table.insert(actions, "Set as hub") end
		if not member.hub and member.hostId ~= status.self and not status.mergeWaiting then
			vim.list_extend(actions, { member.enabled == false and "Enable host" or "Disable host", "Remove host" })
		end
	end
	vim.ui.select(actions, { prompt = host.alias, ubipi_select_layout = "compact" }, function(action)
		if not action then return M.picker(on_attach) end
		if hosts[host.key] ~= host then return tell("Host no longer available") end
		if action == "Reconnect" then stop(host); host.retry_at = nil; M.refresh()
		elseif action == "Restart server" then restart_server(host, false)
		elseif action == "Last server restart" then last_restart(host)
		elseif action == "Attach current frontend" then with_connected_host(host, on_attach)
		elseif action == "Edit host" then settings.open(network_api, member.hostId)
		else settings.change_host(network_api, status, member, action) end
	end)
end
function M.picker(on_attach)
	M.start()
	browser_choices(function(browsers)
		local choices = vim.list_extend(sorted_hosts(), browsers)
		table.insert(choices, { alias = "+ Add host", run = add_host })
		table.insert(choices, { alias = "+ Receive pairing", run = function() settings.pair(network_api, true) end })
		table.insert(choices, { alias = "+ Pair browser", run = pair_browser })
		table.insert(choices, { alias = "Edit hosts", run = function() settings.open(network_api) end })
		table.insert(choices, { alias = "Network actions", run = function() settings.actions(network_api) end })
		show_hosts(choices, function(host) host_actions(host, on_attach) end)
	end)
end
vim.api.nvim_create_autocmd("VimLeavePre", { callback = function()
	if timer then timer:stop(); timer:close(); timer = nil end
	for _, host in pairs(hosts) do if host.connection then host.connection.close() end end
end })
return M
