local store = require("ubipi.frontend-store")
local directories = require("ubipi.directory-history")
local transport = require("ubipi.service-connection")
local mux = require("ubipi.mux")
local M = {}
local hosts, started, timer = {}, false, nil
local forgotten_explicit = {}
local reminder_checked = {}
local pending_deletions = {}
local initial = {}
local peer_endpoints = {}
local function peer_endpoint(remote)
	if not peer_endpoints[remote] then peer_endpoints[remote] = store.yaml("peer-endpoint", remote) end
	return peer_endpoints[remote]
end
local function same_endpoint(a, b)
	if a.remote and b.remote then return a.remote == b.remote or peer_endpoint(a.remote) == peer_endpoint(b.remote) end
	return not a.remote and not b.remote and a.root == b.root
end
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
-- The default order of projects, the same as in the web UI.
local function by_name(projects)
	table.sort(projects, function(a, b)
		local left, right = vim.fn.tolower(a.name or a.id), vim.fn.tolower(b.name or b.id)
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
local function target_key(target)
	if not target.remote and not target.root then return "local" end
	return "endpoint:" .. vim.fn.sha256(vim.json.encode({ target.remote or "", target.root or "" }))
end
local function identities()
	local data = store.load("host-identities", vim.empty_dict())
	assert(type(data) == "table", "Invalid saved host identities")
	for key, identity in pairs(data) do
		assert(type(key) == "string" and type(identity) == "string" and identity ~= "", "Invalid saved host identity")
	end
	return data
end
local function normalize(data, for_write)
	assert(type(data) == "table" and vim.islist(data), "Invalid hosts file: " .. store.path("hosts", "config"))
	local saved, seen, hub = identities(), {}, false
	for i, target in ipairs(data) do
		local prefix = "Invalid host entry " .. i .. ": "
		assert(type(target) == "table", prefix .. "expected a mapping")
		assert(target.remote == nil or type(target.remote) == "string", prefix .. "remote must be an HTTPS origin")
		assert(target.root == nil or type(target.root) == "string" and target.root:sub(1, 1) == "/", prefix .. "root must be absolute")
		assert(not (target.remote and target.root), prefix .. "choose remote or root")
		assert(target.alias == nil or type(target.alias) == "string" and not target.alias:find("%c"), prefix .. "alias must be text")
		assert(target.enabled == nil or type(target.enabled) == "boolean", prefix .. "enabled must be boolean")
		assert(target.host_id == nil or type(target.host_id) == "string" and target.host_id ~= "", prefix .. "invalid legacy host_id")
		target.key = target_key(target)
		assert(target.hub == nil or not target.root and type(target.hub) == "boolean", prefix .. "invalid hub setting")
		assert(not (target.hub and hub), prefix .. "only one host can be the hub")
		hub = hub or target.hub
		assert(not seen[target.key], prefix .. "duplicate endpoint")
		seen[target.key] = true
		if not for_write then
			target.shared = nil
			target.alias = target.alias and target.alias:match("%S") and target.alias or target.remote or target.root or "localhost"
		end
		target.host_id = saved[target.key] or target.host_id
	end
	return data, saved
end
local function config()
	return normalize(store.load("hosts", initial, "config"))
end
local function shared_registry()
	local path = store.path("hosts", "config")
	return vim.fn.filereadable(path) == 1 and (vim.fn.readfile(path, "", 1)[1] or ""):match("^# ubipi ")
end
local function update(callback)
	if shared_registry() then notify("Manage shared hosts through the hub"); return end
	local ok, err = store.update("hosts", initial, function(data)
		normalize(data, true)
		-- Retain legacy pins before removing their fields from the YAML.
		local saved, err = store.update("host-identities", vim.empty_dict(), function(pins)
			for _, target in ipairs(data) do
				if target.host_id and not pins[target.key] then pins[target.key] = target.host_id end
			end
			return true
		end)
		if not saved then return nil, err end
		local answer, failure = callback(data)
		if not answer then return nil, failure end
		normalize(data, true)
		for _, target in ipairs(data) do target.key, target.host_id = nil, nil end
		return answer
	end, "config")
	if not ok then notify(err) end
	return ok
end
local host_changed = "Host configuration changed; select it again in Hosts"
local function current_entry(data, selected, register)
	local unregistered = selected.unsaved or selected.implicit
	for _, entry in ipairs(data) do
		if entry.key == selected.key or unregistered and same_endpoint(entry, selected) then
			if unregistered or entry.host_id ~= selected.host_id then return nil, host_changed end
			return entry
		end
	end
	if register and unregistered then
		local entry = { alias = selected.alias, remote = selected.remote, root = selected.root }
		table.insert(data, entry)
		return entry
	end
	return nil, host_changed
end
local function update_entry(selected, mutate)
	return update(function(data)
		local entry, err = current_entry(data, selected, true)
		if not entry then return nil, err end
		return mutate(entry)
	end)
end
local function save_identity(target, identity, replace)
	local key = target_key(target)
	local loaded, saved = pcall(identities)
	if not loaded then return nil, tostring(saved) end
	if saved[key] == identity then return true end
	return store.update("host-identities", vim.empty_dict(), function(data)
		local previous = data[key] or target.host_id
		if previous and previous ~= identity and not replace then
			return nil, "Endpoint service identity changed; confirm the replacement in Hosts before attaching"
		end
		data[key] = identity
		return true
	end)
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
	if host.key == "local" and result.localOrigins and not vim.deep_equal(host.hello.localOrigins, result.localOrigins) then
		host.hello.localOrigins = result.localOrigins
		vim.schedule(M.refresh)
	end
	local desktop = not host.remote and result.desktopNotifications or nil
	local desktop_changed = not vim.deep_equal(host.desktop_notifications, desktop)
	host.desktop_notifications = desktop
	host.rows, host.cache_dirty = result.threads, true
	if M.supports(host, "hub.registry") then
		local capabilities = vim.tbl_filter(function(c) return c ~= "projects.hub" end, host.hello.capabilities)
		if result.projects then table.insert(capabilities, "projects.hub") end
		host.hello.capabilities = capabilities
		if host.key == "local" and result.registryGeneration ~= host.generation then
			if result.registryGeneration == 0 then
				vim.schedule(function() tell("Set up a hub in :UbipiHosts: create one on this machine or join a paired host.") end)
			end
			host.generation = result.registryGeneration
			vim.schedule(M.refresh)
		end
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
	if host.connection then host.connection.close() end
	host.connection, host.connected, host.connecting, host.pending_identity = nil, false, false, nil
	local waiters = host.waiters or {}; host.waiters = nil
	for _, callback in ipairs(waiters) do callback(false) end
end
-- Discovery transport failure says nothing about the independent thread bridge.
-- Only registry changes and deliberate host actions revoke that attachment.
local function detach_frontend(host, reason)
	local frontend = package.loaded["ubipi.service-frontend"]
	if frontend and frontend.host_disabled then frontend.host_disabled(host.host_id, M.target(host), reason) end
end
local update_job, update_buf, update_win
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
		style = "minimal", border = "rounded", title = " ubipi update ", footer = " q hide ",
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
	require("ubipi.logs").add(level, "Update: " .. text)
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
function M.update_all()
	if update_job then show_update(); return end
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
			local function answer(choice)
				if answered or update_job ~= job then return end
				answered = true
				vim.fn.chansend(job, choice == "Update and restart" and "yes\n" or "no\n")
			end
			vim.ui.select({ "Update and restart", "Cancel" }, {
				prompt = event.prompt .. "\n" .. event.warning, ubipi_on_failure = answer,
			}, answer)
		elseif event.type == "updated" then commit = event.commit end
	end, function(err)
		report(err, vim.log.levels.ERROR)
		vim.fn.jobstop(job)
	end)
	job = vim.fn.jobstart({ "node", vim.fs.joinpath(vim.g.ubipi_root, "server/dist/update.js"), "--frontend" }, {
		on_stdout = function(_, chunks) consume(chunks) end,
		stderr_buffered = true,
		on_stderr = function(_, lines)
			local err = vim.trim(table.concat(lines, "\n"))
			if err ~= "" then report(err, vim.log.levels.ERROR) end
		end,
		on_exit = vim.schedule_wrap(function(_, code)
			update_job = nil
			if code ~= 0 then
				if last_level ~= vim.log.levels.ERROR then report("Update failed.", vim.log.levels.ERROR) end
			elseif commit then
				local message = relaunch_updated(commit)
				if not message then return end
				report(message)
			end
			-- Hiding the window must not hide the outcome.
			if last and not update_visible() then require("ubipi.logs").display(last, last_level) end
		end),
	})
	if job <= 0 then report("Could not start the updater.", vim.log.levels.ERROR); return end
	update_job = job
end

local function close_warning(host)
	if host.warning_buf then require("ubipi.pending-picker").close_fzf(host.warning_buf) end
	host.warning_buf = nil
end
local function check_version(host)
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
	elseif host.target.unsaved then
		notify(warning .. " Save this host in :UbipiHosts to include it in :UbipiUpdate.")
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
			host.pending_identity = hello.hostId
			local delay = 100
			local function accept_hello()
				if host.connection ~= connection then return end
				local saved, err, code = save_identity(host, hello.hostId)
				if not saved then
					if code == "busy" then
						vim.defer_fn(accept_hello, delay)
						delay = math.min(1000, delay * 2)
						return
					end
					notify(err)
					host.error = err; host.retry_at = vim.uv.now() + 30000; stop(host); return
				end
				host.host_id, host.hello, host.connected, host.connecting = hello.hostId, hello, true, false
				host.pending_identity = nil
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
			end
			accept_hello()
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
local function local_target()
	return { key = "local", alias = "localhost", enabled = true, implicit = true }
end
function M.refresh()
	local ok, data, saved = pcall(config)
	if not ok then notify(data); return end
	local desired = { local_target() }
	local machine = hosts["local"]
	local origins = machine and machine.hello and machine.hello.localOrigins or {}
	local shared
	for _, target in ipairs(data) do
		if target.key == "local" then desired[1] = target
		elseif target.remote and target.enabled ~= false and vim.tbl_contains(origins, target.remote) then
			if not shared or target.hub then shared = target end
		else table.insert(desired, target) end
	end
	if shared then
		local target = desired[1]
		target.shared = shared
		if target.implicit or target.alias == "localhost" then target.alias = shared.alias end
	end
	if desired[1].alias == "This machine" then
		desired[1] = vim.tbl_extend("force", desired[1], { alias = "localhost" })
	end
	local explicit
	if vim.env.UBIPI_SERVICE_REMOTE then
		explicit = { alias = "Unsaved host",
			remote = vim.env.UBIPI_SERVICE_REMOTE, host_id = vim.env.UBIPI_SERVICE_EXPECTED_HOST, enabled = true }
	elseif vim.env.UBIPI_SERVICE_ROOT then
		explicit = { alias = "Local profile", root = vim.env.UBIPI_SERVICE_ROOT, enabled = true }
	end
	if explicit then
		explicit.key = target_key(explicit)
		local matched, registered = pcall(function()
			if explicit.remote then peer_endpoint(explicit.remote) end
			for _, target in ipairs(data) do
				if same_endpoint(target, explicit) then return target end
			end
		end)
		if not matched then notify(registered)
		elseif registered then
			-- Keep the registry spelling and pin key. Removal must not bring back an unsaved source.
			forgotten_explicit[explicit.key] = true
		elseif not forgotten_explicit[explicit.key] then
			explicit.unsaved = true; table.insert(desired, explicit)
		end
	end
	local retained = {}
	for _, target in ipairs(desired) do
		target.host_id = target.host_id or saved[target.key]
		local host = hosts[target.key]
		if host and not vim.deep_equal(host.target, target) then
			-- Another frontend may publish the same first pin while this hello
			-- waits for the store lock. That does not revoke an attachment.
			local same_identity = host.host_id == target.host_id
				or host.pending_identity and host.pending_identity == target.host_id
			if host.root == target.root and host.remote == target.remote and same_identity and host.target.enabled == target.enabled then
				host.alias, host.target = target.alias, vim.deepcopy(target)
			else
				if target.enabled == false or host.root ~= target.root or host.remote ~= target.remote or host.host_id ~= target.host_id then
					detach_frontend(host, "Host disabled or endpoint/identity configuration changed")
				end
				stop(host); host = nil
			end
		end
		if not host then
			host = vim.deepcopy(target); host.target = vim.deepcopy(target)
			local loaded, data = pcall(store.load, "discovery", vim.empty_dict())
			local saved_host = loaded and type(data) == "table" and data[target.host_id]
			if type(saved_host) ~= "table" then saved_host = {} end
			-- Older discovery files stored only an array of rows for each host.
			host.rows = type(saved_host.threads) == "table" and saved_host.threads or saved_host
			host.projects = type(saved_host.projects) == "table" and by_name(saved_host.projects) or nil
			hosts[target.key] = host
		end
		retained[target.key] = true
		-- Wait for the local hello before opening discovery bridges to potential self entries.
		if target.enabled == false then stop(host)
		elseif not target.remote or not hosts["local"].connecting or hosts["local"].hello then connect(host) end
		flush_cache(host)
	end
	for key, host in pairs(hosts) do
		if not retained[key] then detach_frontend(host, "Host removed from configuration"); stop(host); hosts[key] = nil end
	end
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
function M.notification_status(identity, thread_id)
	if not identity or not thread_id then return nil end
	local service = notification_service(identity)
	local prefs = service and service.connected and service.desktop_notifications
	if not prefs then return nil end
	local enabled = prefs.overrides[identity .. ":" .. thread_id]
	if enabled == nil then enabled = prefs.defaultEnabled end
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
	service.connection.request("notifications.desktop.toggle", { hostId = identity, threadId = thread_id }, function(ok, result)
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

local warned_hubs
-- The host that owns the projects. Offline, its cached copy still names it.
local function hub_host()
	local hubs = {}
	for _, host in pairs(known_hosts()) do
		if host.projects then table.insert(hubs, host) end
	end
	table.sort(hubs, function(a, b)
		if (a.connected == true) ~= (b.connected == true) then return a.connected == true end
		return a.host_id < b.host_id
	end)
	if hubs[2] and hubs[2].connected then
		local names = {}
		for _, host in ipairs(hubs) do if host.connected then table.insert(names, host.alias) end end
		local key = table.concat(names, "\n")
		if warned_hubs ~= key then
			warned_hubs = key
			vim.schedule(function()
				notify("Multiple hubs connected: " .. table.concat(names, ", ") .. ". Showing the projects of "
					.. names[1] .. ". Stop one of them.")
			end)
		end
	end
	return hubs[1]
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

-- The project if new threads can start in it, else nil and the reason. Without current
-- rows from the hub it is kept; the hub itself then refuses it.
function M.startable_project(id)
	local hub = id and hub_host()
	if not hub or not hub.connected or hub.projects_from ~= hub.connection then return id end
	local project = M.project(id)
	if not project then return nil, "Project " .. id .. " no longer exists" end
	if project.error then return nil, "Project " .. id .. " is invalid on the hub" end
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

function M.is_hub(identity)
	local hub = hub_host()
	return hub ~= nil and hub.host_id == identity
end

-- Change or read projects on the hub. Failures reach the callback as { code, message }, without a code if
-- the hub did not answer. Returns the connection; closing it deliberately drops the callback.
function M.hub_request(method, payload, callback)
	local hub = hub_host()
	if not hub then return callback(false, { message = "No hub connected. In :UbipiHosts, select the local host and choose Create a hub, or a paired host and choose Join hub." }) end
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
			if not row.parentThreadId and row.role ~= "coordinator" and not row.archived and (row.live or row.pinned) then
				local id = vim.json.encode({ identity, row.id })
				local live, focused = host.connected and row.live or {}
				for _, pane in ipairs(attachments) do
					if pane.host_id == identity and pane.thread_id == row.id then
						focused = math.max(focused or 0, pane.last_focused_at or 0)
					end
				end
				local members = M.team_members(identity, row.id)
				table.insert(entries, { id = id, host_id = identity, thread_id = row.id, host_name = host.alias,
					connected = host.connected == true, status = host.connected and (row.live and (live.status or "Idle") or "Stopped") or "Unknown",
					project_id = row.projectId, check = row.check, branches = row.branches, pinned = row.pinned, live = row.live ~= nil, created_at = row.createdAt,
					title = thread_title(row), cwd = row.cwd,
					location = host.alias, controller = live.controller,
					workspace_cwd = row.live and row.live.cwd or row.cwd, last_focused_at = focused,
					subagent_runs = members,
					running_commands = tonumber(live.runningCommands) or 0, unresolved_commands = tonumber(live.unresolvedCommands) or 0,
					access_mode = live.accessMode, integration_mode = live.integrationMode,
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
			entry.host_name = host and host.alias or "Unconnected frontend"
			entry.location = host and host.alias or pane.location
			entry.is_new_thread = true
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
	local data, saved_identities = config()
	local endpoint = { remote = target.service_remote, root = target.service_root }
	local identity = saved_identities[target_key(endpoint)]
	for _, saved in ipairs(data) do
		if same_endpoint(saved, endpoint) and saved.host_id then
			assert(not identity or identity == saved.host_id, "Endpoint has conflicting saved identities; confirm it in Hosts")
			identity = saved.host_id
		end
	end
	return identity
end
function M.target(host)
	return { service_root = host.root, service_remote = host.remote, expected_host = host.host_id }
end
local function launch_thread(host, thread_id, cwd, project_id)
	local config = require("ubipi.service-frontend").config
	local function add_sidebar(pane)
		mux.ensure_sidebar(config.launcher, pane, function(ok, err)
			if not ok then notify("Thread opened without its sidebar: " .. err) end
		end)
	end
	return mux.launch_service(config.launcher, M.target(host), thread_id, cwd, project_id,
		{ on_open = config.role == "sidebar" and add_sidebar or nil })
end
function M.open(entry, in_place)
	navigations = navigations + 1
	if entry.frontend_pane then return mux.focus(entry.frontend_pane) end
	local host = M.find(entry.host_id)
	if not host or not host.connected then return nil, "Host disconnected; cached rows cannot be attached or mutated" end
	local resume = entry.status == "Stopped"
	for _, row in ipairs(host.rows or {}) do
		if row.id == entry.thread_id then
			if row.archived and not entry.resumed then notify("Thread is archived on " .. host.alias .. "; explicitly unarchive it in :UbipiThreads before resuming."); return true end
			-- Picker rows can predate the overview's current live summary.
			if row.live then resume = false end
		end
	end
	local frontend = require("ubipi.service-frontend")
	if in_place == nil then in_place = frontend.config.role == "thread" end
	if in_place then
		frontend.select_owner(M.target(host), entry.thread_id, resume)
		return true
	end
	if not mux.available() then return nil, "Opening a thread from this view requires a supported terminal multiplexer" end
	local panes, err = mux.list()
	if not panes then return nil, err end
	for _, pane in ipairs(panes) do
		if pane.host_id == entry.host_id and pane.thread_id == entry.thread_id then
			-- A reserved pane is already launching with --resume.
			if not pane.is_starting then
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
	if project.error then return nil, "Project " .. id .. " can't be opened: " .. project.error end
	if project.archived then return nil, "Project " .. project.name .. " is archived; unarchive it first" end
	local _, _, hub = M.projects()
	local wanted, as_client = M.still_here(), mux.keep_client and mux.keep_client()
	M.hub_request("project.coordinator", { projectId = id }, function(ok, result)
		if not wanted() then return end
		if not ok then return tell(result.message) end
		-- The hub's summaries can still show the coordinator as archived or stopped.
		local function open() return M.open({ host_id = hub.host_id, thread_id = result.threadId, status = "Idle", resumed = true }) end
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
			if not saved then notify("Could not save outcome; inspect :UbipiSavedOperations: " .. tostring(failure)) end
			notify(envelope.operation .. ": " .. receipt.status .. (receipt.error and ("\n" .. receipt.error.message) or ""))
			if callback then callback(receipt) end
		else
			notify("Saved-thread request outcome unknown. " .. tostring(receipt.message or "Disconnected") .. " Inspect :UbipiSavedOperations.")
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
		if not host or not host.connected then notify("Connect to that host before looking up its outcome"); return end
		host.connection.request("host.status", { serviceEpoch = item.envelope.serviceEpoch, commandId = item.envelope.id }, function(ok, receipt)
			if ok then
				store.update("saved-requests", vim.empty_dict(), function(records)
					local key = item.host_id .. "/" .. item.envelope.id
					if records[key] then records[key].receipt = receipt end
					return true
				end)
				require("ubipi.logs").notify(item.envelope.operation .. ": " .. outcome_label(receipt), vim.log.levels.INFO, { title = "Saved-thread outcome" })
				if receipt.status == "unknown" or receipt.status == "uncertain" then
					vim.ui.select({ "Allow a new saved-thread request", "Keep protected" }, { prompt = "Original work may have partially or fully run. Inspect the thread/workspace state on that host first." }, function(choice)
						if choice ~= "Allow a new saved-thread request" then return end
						local saved, err = store.update("saved-requests", vim.empty_dict(), function(records)
							local entry = records[item.host_id .. "/" .. item.envelope.id]
							if entry then entry.reviewed = true end
							return true
						end)
						if not saved then notify(err) end
					end)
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
			.. (background and #failures > 0 and "\nReopen the picker to refresh failed/skipped threads; inspect :UbipiSavedOperations for uncertain outcomes." or ""),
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
			table.insert(lines, thread_title(item.row) .. (item.row.cwd and (" | " .. item.row.cwd) or ""))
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
		vim.ui.select({ verb, "Cancel" }, { prompt = table.concat(lines, "\n") }, function(choice)
			if choice ~= verb then if done then done() end; return end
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
		end)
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
		if project_id then label = label .. " · " .. (known_project and "project: " .. (known_project.name or project_id) or "no project") end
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
			table.sort(rows, function(a, b)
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
				return timestamp .. " | " .. (all and (owners[row].host.alias .. " | ") or "")
					.. thread_title(row) .. (row.cwd and (" | " .. row.cwd) or "") .. " | " .. row.id .. " (" .. (row.live and row.live.status or "Stopped") .. ")"
			end, function(chosen, preview_opts)
				if #chosen == 0 then return end
				if not opts.archived then
					local function open()
						local in_place
						if #chosen > 1 then in_place = false end
						for _, row in ipairs(chosen) do
							local owner = owners[row]
							if owner.current() then
								local ok, err = M.open({ host_id = owner.host.host_id, thread_id = row.id,
									status = row.live and "Idle" or "Stopped" }, in_place)
								if not ok then notify(err) end
							else notify(host_label(owner.host) .. ": host connection changed; thread was not opened") end
						end
					end
					if #chosen == 1 then open(); return end
					local lines = { "Resume/open " .. #chosen .. " threads on " .. label .. "?" }
					for _, row in ipairs(chosen) do
						table.insert(lines, host_label(owners[row].host) .. " | " .. thread_title(row) .. (row.cwd and (" | " .. row.cwd) or ""))
					end
					vim.ui.select({ "Resume", "Cancel" }, { prompt = table.concat(lines, "\n") }, function(choice)
						if choice == "Resume" then open() end
					end)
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
		vim.ui.select({ "Review threads", "Not now" }, { prompt = "Review " .. count .. " threads on " .. host_label(host) .. " inactive for over " .. days .. " days for archiving?" }, function(choice)
			if choice == "Review threads" and host.connected and host.connection == connection and host.hello.serviceEpoch == epoch then
				M.history_picker(identity, { thread_ids = stale, select_all = true })
			end
		end)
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
-- Project threads get a new task checkout. Browsing a directory remains explicit.
local function pick_directory(host, project, connection, browse, done)
	local choices = {}
	for _, repo in ipairs(project.repos or {}) do
		table.insert(choices, { label = "Managed: " .. repo.remote, remote = repo.remote })
	end
	if #(project.repos or {}) == 0 then table.insert(choices, { label = "Project home directory (no repositories)", home = true }) end
	if #choices == 0 then return browse() end
	table.insert(choices, { label = "Another directory…", browse = true })
	vim.ui.select(choices, { prompt = "Directory for " .. (project.name or project.id) .. " on " .. host.alias,
		format_item = function(choice) return choice.label end }, function(choice)
		if not choice then return end
		if choice.browse then return browse() end
		local method = choice.remote and "project.checkout" or "host.directories"
		connection.request(method, { projectId = project.id, repo = choice.remote, serviceEpoch = host.hello.serviceEpoch }, function(ok, page)
			if ok then done(page.path) else tell(page.message) end
		end)
	end)
end
function M.new_thread(project_id)
	local project = M.project(project_id)
	if project and project.error then return tell("Project " .. project.id .. " can't take new threads: " .. project.error) end
	if project and project.archived then return tell("Project " .. project.name .. " is archived; unarchive it first") end
	local wanted = M.still_here()
	M.select_host(function(host)
		if not wanted() then return end
		if project and not M.supports(host, "projects") then
			return tell(host_label(host) .. " does not support projects; update it, or start the thread on another host")
		end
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
					default = directories.default_cwd(result.threads, project and project.id),
					current = current, request = function(query, callback)
						connection.request("host.directories", vim.tbl_extend("force", query, { serviceEpoch = epoch }), callback)
					end }, launch)
			end)
		end
		if project then pick_directory(host, project, connection, browse, launch) else browse() end
	end, nil, project_id)
end
function M.new_in_directory(entry)
	local host = M.find(entry.host_id)
	if not host or not host.connected then return nil, "Host disconnected" end
	local cwd = entry.cwd
	if type(cwd) ~= "string" or cwd == "" then return nil, "Choose a directory on the selected host first" end
	local project_id, problem = M.startable_project(entry.project_id)
	if problem then tell(problem .. "; the thread starts without a project.") end
	return launch_thread(host, nil, cwd, project_id)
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
		if not host or not host.connected then notify("Connect to that host before looking up its outcome"); return end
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
		vim.ui.select({ "Close frontend", "Cancel" }, { prompt = "Close this unstarted frontend? Local drafts are preserved." }, function(choice)
			if choice ~= "Close frontend" then return end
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
	if preset then action, argument = "set_access_mode", preset.access end
	local operations = { cycle_access_mode = "access.cycle", set_access_mode = "access.set",
		cycle_integration_mode = "integration.cycle", set_integration_mode = "integration.set",
		kill = "thread.kill", interrupt = "turn.abort" }
	local operation = operations[action]
	if not operation then return nil, "Unsupported management action" end
	local frontend = require("ubipi.service-frontend")
	local connection = host.connection
	local function send()
		if not host.connected or host.connection ~= connection or host.hello.serviceEpoch ~= entry.service_epoch then
			notify("Host changed; select the action again"); return
		end
		local payload
		if action == "cycle_access_mode" then payload = { modes = frontend.config.access_modes }
		elseif action == "cycle_integration_mode" then payload = { modes = frontend.config.integration_modes }
		elseif action == "set_access_mode" or action == "set_integration_mode" then payload = { mode = argument }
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
					if outcome.result.mode ~= preset.access then notify("Access mode unavailable; integration unchanged."); return end
					local sent, problem = M.manage(entry, "set_integration_mode", preset.integration)
					if not sent then notify(problem) end
				else notify(operation .. ": " .. outcome.status .. (outcome.error and ("\n" .. outcome.error.message) or "")) end
			end
			local attempts = 0
			local function inspect()
				if not host.connected or host.connection ~= connection then return end
				connection.request("thread.manage.status", { serviceEpoch = envelope.serviceEpoch,
					threadId = envelope.threadId, commandId = envelope.id }, function(found, outcome)
					if not found then notify("Inspect :UbipiManagement for the request outcome"); return end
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
		vim.ui.select({ "Stop thread", "Cancel" }, { prompt = prompt }, function(choice)
			if choice == "Stop thread" then send() end
		end)
	else send() end
	return true
end

-- Pairing administration always goes to this machine's private Unix socket.
local function local_peer_connection(callback)
	local connection
	connection = transport.open({}, function(record)
		if record.type == "hello" then callback(connection)
		elseif record.type == "disconnected" then
			tell("Start the local server before managing pairing: " .. tostring(record.message))
		end
	end)
end
local function browser_request(host, method, payload, callback)
	local connection
	connection = transport.open(host, function(record)
		if record.type == "hello" then
			local capabilities = record.result.capabilities or {}
			local pairing = method == "browser.pair.preview" or method == "browser.pair.approve"
			if pairing and (record.result.permissions or not host.remote and vim.tbl_contains(capabilities, "browser.devices")
				and not vim.tbl_contains(capabilities, "browser.pair")) then
				connection.close()
				return tell("Update and restart " .. host.alias .. " for four-digit browser pairing.")
			end
			if not vim.tbl_contains(capabilities, pairing and "browser.pair" or "browser.devices") then
				connection.close()
				return tell("Enable the WebUI on " .. host.alias .. " and restart its server.")
			end
			if method == "browser.pair.preview" then
				local previous = vim.fn.histnr("input")
				local ok, code = pcall(vim.fn.input, "4-digit browser code for " .. host.alias .. " (Enter to cancel): ")
				if vim.fn.histnr("input") > previous then vim.fn.histdel("input", -1) end
				if not ok or code == "" then connection.close(); return end
				payload.code = code
			end
			connection.request(method, payload, function(ok, result)
				connection.close()
				if ok then callback(result) else tell(result.message) end
			end)
		elseif record.type == "disconnected" then
			tell(host.alias .. " unavailable: " .. tostring(record.message))
		end
	end)
end
local function pair_browser(host)
	if host.remote and (not host.host_id or host.target.enabled == false) then
		return tell("Pair and connect to " .. host.alias .. " before approving a browser.")
	end
	browser_request(host, "browser.pair.preview", {}, function(result)
		vim.ui.input({ prompt = "Name this browser or Home Screen app: " }, function(name)
			if not name or vim.trim(name) == "" then return end
			name = vim.trim(name)
			local approve = "Approve owner access"
			vim.ui.select({ approve, "Cancel" }, { prompt = "Pair " .. name .. " with " .. host_label(host) .. " at " .. result.origin .. "?\nVerify the address in the browser. This grants owner access on " .. host.alias .. "." }, function(choice)
				if choice ~= approve then return end
				browser_request(host, "browser.pair.approve", { approvalId = result.approvalId, name = name, origin = result.origin, confirmed = true }, function()
					tell("Approved. Return to the browser to finish pairing.")
				end)
			end)
		end)
	end)
end
local function browser_devices(host)
	browser_request(host, "browser.devices.list", {}, function(devices)
		if #devices == 0 then tell("No paired browsers for this service."); return end
		local function label(device) return device.name .. " (" .. device.origin .. ", " .. device.id:sub(1, 8) .. ")" end
		vim.ui.select(devices, { prompt = "Paired browsers: select a device to revoke", format_item = label }, function(device)
			if not device then return end
			local revoke = "Revoke browser access"
			vim.ui.select({ revoke, "Cancel" }, { prompt = "Revoke " .. label(device) .. "? It will disconnect and stop receiving notifications." }, function(choice)
				if choice ~= revoke then return end
				browser_request(host, "browser.devices.revoke", { id = device.id, confirmed = true }, function() tell("Browser access revoked.") end)
			end)
		end)
	end)
end
local function pairing(target)
	require("ubipi.peer-pairing").open({
		label = host_label(target), remote = target.remote, endpoint = peer_endpoint,
		local_network = function()
			local host = hosts["local"]
			if not host or not host.connected then return end
			local origin = host.hello.localOrigins and host.hello.localOrigins[1]
			if origin then return { urls = { peer_endpoint(origin) } } end
			return host.hello.network
		end,
		on_paired = function()
			local host = hosts[target_key(target)]
			if host then stop(host); host.retry_at = nil end
			M.refresh()
		end,
	})
end
local function revoke_pairing(host, clear_identity, done)
	local_peer_connection(function(connection)
		connection.request("peer.trust.revoke", { endpoint = host.remote, confirmed = true, clearIdentity = clear_identity or nil }, function(ok, result)
			connection.close()
			if not ok then tell(result.message); return end
			detach_frontend(host, "Host pairing revoked"); stop(host)
			if done then done() else M.refresh(); tell("Pairing revoked on this machine.") end
		end)
	end)
end
local function save_target(target, previous, identity)
	return update(function(data)
		local entry, err
		if previous then
			entry, err = current_entry(data, previous, true)
			if not entry then return nil, err end
		else
			entry = {}; table.insert(data, entry)
		end
		for _, other in ipairs(data) do
			if other ~= entry and same_endpoint(other, target) then return nil, "Endpoint is already registered" end
		end
		if identity then
			local saved, failure = save_identity(target, identity, true)
			if not saved then return nil, failure end
		end
		if not previous or target.alias ~= previous.alias then entry.alias = target.alias end
		entry.root, entry.remote = target.root, target.remote
		return true
	end)
end
-- Confirm a same-user local service identity before saving its profile.
local function confirm_target(target, previous)
	local probe = vim.deepcopy(target); probe.host_id = nil
	local connection
	connection = transport.open(probe, function(record)
		if record.type == "disconnected" then notify(record.message); return end
		if record.type ~= "hello" then return end
		connection.close()
		local hello = record.result
		local changed = previous and previous.host_id ~= hello.hostId
		vim.ui.select({ "Save confirmed identity", "Cancel" }, { prompt = (changed and "REPLACEMENT service. Old pins remain separate. " or "") .. host_label(target) }, function(choice)
			if choice ~= "Save confirmed identity" then return end
			if save_target(target, previous, hello.hostId) then M.refresh() end
		end)
	end)
end
local function registry_change(action, remote, alias, prompt, done)
	local host = hosts["local"]
	if not host or not host.connected then return notify("Connect to the local server first") end
	local connection = host.connection
	connection.request("hub.status", {}, function(ok, status)
		if not ok then return notify(status.message) end
		if action == "recover" and not status.activation then return notify("No complete replica available") end
		local payload = { action = action, remote = remote or status.self, alias = alias, confirmed = true,
			revision = status.revision, activation = status.activation }
		vim.ui.select({ "Confirm", "Cancel" }, { prompt = prompt }, function(choice)
			if choice ~= "Confirm" then return end
			connection.request("hub.change", payload, function(saved, reply)
				if not saved then return notify(reply.message) end
				M.refresh()
				if done then done() end
				tell(action == "transfer" and "Transfer committed. Keep both hosts online until the destination takes over." or "Hosts updated.")
			end)
		end)
	end)
end
local function edit(previous)
	local target = previous and vim.deepcopy(previous) or {}
	if previous and previous.key == "local" then return confirm_target(target, previous) end
	vim.ui.input({ prompt = "Host alias (optional): ", default = target.alias or "" }, function(alias)
		if not alias or alias:find("%c") then return end
		target.alias = vim.trim(alias)
		vim.ui.select({ "HTTPS peer", "Local service profile" }, { prompt = "Transport" }, function(kind)
			if not kind then return end
			vim.ui.input({ prompt = kind == "HTTPS peer" and "HTTPS origin (https://hostname:port): " or "Absolute local service root: ", default = target.remote or target.root or "" }, function(endpoint)
				if not endpoint or endpoint == "" then return end
				if target.alias == "" then target.alias = endpoint end
				if kind == "Local service profile" then
					if endpoint:sub(1, 1) ~= "/" then notify("Local root must be absolute"); return end
					target.root, target.remote, target.permissions = endpoint, nil, nil
					confirm_target(target, previous)
				else
					local valid = pcall(peer_endpoint, endpoint)
					if not valid then notify("Enter an HTTPS origin such as https://hostname:8443"); return end
					local peer = { remote = endpoint, alias = target.alias }
					if shared_registry() then
						registry_change("add", endpoint, peer.alias, "Add " .. peer.alias .. " to the shared registry?")
					elseif save_target(peer, previous) then M.refresh(); pairing(peer) end
				end
			end)
		end)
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
local function pick_host(callback, on_all, project_id)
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
	if on_all then table.insert(choices, 1, { alias = "All hosts (connected)", all = true }) end
	table.insert(choices, { alias = "+ Add host", add = true })
	vim.ui.select(choices, { prompt = "Hosts", format_item = function(host)
		if host.all or host.add then return host.alias end
		local status = host.target.enabled == false and "disabled"
			or host.connected and "connected" or host.connecting and "connecting" or "disconnected"
		local label = host.alias
		if host.connected and M.supports(host, "projects.hub") or not host.connected and host.projects then
			label = "\27[1;36m" .. label .. " [Hub]\27[0m"
		end
		return label .. " [" .. status .. "]"
	end }, function(host)
		if not host then return end
		if host.all then on_all(); return end
		if host.add then edit(); return end
		local saved, err = store.update("last-host", vim.empty_dict(), function(data) data.key = host.key; return true end)
		if not saved then require("ubipi.logs").add("warn", tostring(err)) end
		callback(host)
	end)
end
function M.select_host(callback, on_all, project_id)
	pick_host(function(host) with_connected_host(host, callback) end, on_all, project_id)
end
local function restart_supported(host)
	return host.connected and vim.tbl_contains(host.hello.capabilities or {}, "service.restart")
end
local function restart_message(host, receipt)
	if not receipt or receipt == vim.NIL then return host.alias .. ": no saved restart outcome" end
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
		notify(host.alias .. ": restart outcome unconfirmed. Use Last server restart or inspect service.log. Request " .. pending.id .. ".")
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
					vim.ui.select({ "Force restart server", "Cancel" }, { prompt = host.alias .. ": interrupt owned work? History/workspaces kept; threads stay stopped." }, function(choice)
						if choice == "Force restart server" then restart_server(host, true) end
					end)
				end
			elseif receipt.status == "completed" then
				if host.hello.serviceEpoch == receipt.result.serviceEpoch and host.hello.buildId == receipt.result.buildId then
					host.restart = nil
					notify(restart_message(host, receipt) .. "\nReconnect saved threads explicitly; frontend restart remains separate.")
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
	vim.ui.select({ label, "Cancel" }, { prompt = label .. " on " .. host_label(host) .. "? "
		.. (force and "Interrupts owned work." or "The server must be idle.") }, function(choice)
		if choice ~= label then return end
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
local function setup_hub(host)
	vim.ui.input({ prompt = "This machine's reachable HTTPS address: ", default = host.target.shared and host.target.shared.remote or "https://" }, function(remote)
		if not remote then return end
		vim.ui.input({ prompt = "Host alias: ", default = host.alias }, function(alias)
			if alias then registry_change("create", remote, alias, "Back up hosts.yaml and share this host list with paired machines?") end
		end)
	end)
end
function M.picker(on_attach)
	pick_host(function(host)
		local actions = { "Connect/retry", "Disconnect", "Restart server", "Last server restart", "Edit alias", "Forget" }
		if host.remote then
			vim.list_extend(actions, { "Pair host", "Pair browser", "Revoke pairing", "Reset peer identity" })
		else vim.list_extend(actions, { "Edit / confirm identity", "Pair browser", "Manage paired browsers" }) end
		local shared = shared_registry()
		local target = host.target.shared or host.target
		if shared then
			if not target.hub then
				if target.enabled ~= false and target.replicate ~= false then
					table.insert(actions, "Set as hub")
					if host.key == "local" then table.insert(actions, "Recover hub") end
				end
				table.insert(actions, target.replicate == false and "Enable replicas" or "Pause replicas")
			end
		elseif host.key == "local" then table.insert(actions, M.supports(host, "projects.hub") and "Share existing hub" or "Create a hub")
		elseif host.remote then table.insert(actions, "Join hub") end
		if on_attach then table.insert(actions, 1, "Attach current frontend") end
		local selected = host.target
		vim.ui.select(actions, { prompt = host.alias }, function(action)
			if not action then return end
			if action == "Create a hub" or action == "Share existing hub" then return setup_hub(host)
			elseif action == "Join hub" then return registry_change("join", target.remote, nil, "Back up hosts.yaml and replace it with the registry from " .. host.alias .. "?")
			elseif action == "Set as hub" then return registry_change("transfer", target.remote, nil, "Transfer projects, memory and coordinator histories to " .. host.alias .. "? Stop coordinators first. Workers stay on their hosts.")
			elseif action == "Recover hub" then return registry_change("recover", target.remote, nil, "Recover from this replica? Changes the old hub had not synced are lost here. If the old hub returns, it backs up its project data and steps down.")
			elseif action == "Enable replicas" or action == "Pause replicas" then return registry_change("replicate", target.remote, nil, action .. " on " .. host.alias .. "? Existing copies stay on disk.")
			elseif shared and action == "Forget" then return registry_change("remove", target.remote, nil, "Remove " .. host.alias .. " from all hosts? Local files remain.")
			elseif shared and (action == "Connect/retry" or action == "Disconnect") then
				if action == "Connect/retry" and target.enabled ~= false then stop(host); host.retry_at, host.attempts = nil, 0; return M.refresh() end
				if action == "Disconnect" and target.enabled == false then return end
				return registry_change("enable", target.remote, nil, action .. " for " .. host.alias .. " on all hosts?")
			elseif action == "Attach current frontend" then
				with_connected_host(host, on_attach)
			elseif action == "Connect/retry" then
				if selected.implicit and selected.shared or update_entry(selected, function(entry)
					if entry.enabled == false and selected.enabled ~= false then return nil, host_changed end
					entry.enabled = true
					return true
				end) then
					local current = hosts[host.key]
					if current then stop(current); current.retry_at, current.attempts = nil, 0 end
					M.refresh()
				end
			elseif action == "Disconnect" then
				if update(function(data)
					local entry, err = current_entry(data, selected, true)
					if not entry then return nil, err end
					entry.enabled = false
					for _, target in ipairs(data) do
						if selected.host_id and target.host_id == selected.host_id then target.enabled = false end
					end
					for _, source in pairs(hosts) do
						if source.key ~= selected.key and selected.host_id and source.host_id == selected.host_id then
							local current = current_entry(data, source.target, true)
							if current then current.enabled = false end
						end
					end
					return true
				end) then
					for _, source in pairs(hosts) do
						if source == host or host.host_id and source.host_id == host.host_id then
							detach_frontend(source, "Host explicitly disconnected"); stop(source)
						end
					end
					M.refresh()
				end
			elseif action == "Restart server" then restart_server(host, false)
			elseif action == "Last server restart" then last_restart(host)
			elseif action == "Edit alias" then
				vim.ui.input({ prompt = "Host alias: ", default = host.alias }, function(alias)
					if not alias or vim.trim(alias) == "" or alias:find("%c") then return end
					if shared then return registry_change("rename", target.remote, vim.trim(alias), "Rename " .. host.alias .. " on all hosts?") end
					local target = selected.implicit and selected.shared or selected
					if update_entry(target, function(entry) entry.alias = vim.trim(alias); return true end) then M.refresh() end
				end)
			elseif action == "Edit / confirm identity" then edit(selected)
			elseif action == "Pair browser" then pair_browser(host)
			elseif action == "Manage paired browsers" then browser_devices(host)
			elseif action == "Pair host" then
				if selected.unsaved then
					if update_entry(selected, function() return true end) then M.refresh(); pairing(selected) end
				else
					local ok, data = pcall(config)
					if not ok then notify(data); return end
					local entry, err = current_entry(data, selected)
					if not entry then notify(err)
					elseif entry.enabled == false then notify("Enable this host with Connect/retry before pairing")
					else pairing(entry) end
				end
			elseif action == "Revoke pairing" or action == "Reset peer identity" then
				vim.ui.select({ action, "Cancel" }, { prompt = action .. " for " .. host_label(host)
					.. "? The other host is not changed. Pair again to restore access." }, function(choice)
					if choice == action then revoke_pairing(host, action == "Reset peer identity") end
				end)
			elseif action == "Forget" then
				if host.key == "local" then notify("Default local source can be disconnected, not forgotten"); return end
				vim.ui.select({ "Forget host", "Cancel" }, { prompt = "Disconnect and forget this host? Execution and organization are retained." }, function(choice)
					if choice ~= "Forget host" then return end
					local function forget()
						if update(function(data)
							for i, saved in ipairs(data) do if saved.key == host.key then table.remove(data, i); break end end
							return true
						end) then
							forgotten_explicit[host.key] = true
							detach_frontend(host, "Host explicitly forgotten"); stop(host)
							M.refresh()
						end
					end
					if host.remote then revoke_pairing(host, false, forget) else forget() end
				end)
			end
		end)
	end)
end
vim.api.nvim_create_autocmd("VimLeavePre", { callback = function()
	if timer then timer:stop(); timer:close(); timer = nil end
	for _, host in pairs(hosts) do if host.connection then host.connection.close() end end
end })
return M
