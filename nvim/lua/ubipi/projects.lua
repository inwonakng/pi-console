-- Project actions for the lists and the thread view. The hub stores projects;
-- edits quote the revision they are based on.
local hosts = require("ubipi.service-hosts")
local drafts = require("ubipi.service-drafts")
local editor = require("ubipi.config-editor")
local ui = require("ubipi.ui")
local M = {}

local function notify(message, level)
	require("ubipi.logs").notify(tostring(message), level or vim.log.levels.WARN, { title = "ubipi projects", show = true })
end

-- Text from a host, for one line of a prompt or float.
local function clean(text) return (tostring(text):gsub("%c", " ")) end

function M.label(project) return clean(project.name) end

local function read(id, callback)
	hosts.hub_request("project.read", { projectId = id }, function(ok, result)
		if ok then callback(result) else notify(result.message) end
	end)
end

local function edit(payload, callback)
	hosts.hub_request("project.edit", payload, callback or function(ok, result)
		if not ok then notify(result.message) end
	end)
end

-- The selected project, if it can be changed at all.
local function editable(id)
	local project = hosts.project(id)
	if not project then notify("Select a project or one of its threads first")
	elseif project.error then notify("Project " .. M.label(project) .. " is invalid; repair its files on the hub: " .. project.error)
	else return project end
end

-- Move a thread to a project or to none.
function M.move(entry)
	if not entry then return notify("Select a thread first") end
	if not entry.thread_id then return notify("Wait for the thread to be created first") end
	local projects = hosts.projects()
	if not projects then return notify("The hub is unavailable. Check :UbipiHosts.") end
	local choices, known = { { name = "No project" } }, hosts.project(entry.project_id) ~= nil
	for _, project in ipairs(projects) do
		if not project.archived and not project.error then table.insert(choices, project) end
	end
	vim.ui.select(choices, {
		prompt = "Move thread to project",
		format_item = function(choice)
			local current = choice.id and choice.id == entry.project_id or not choice.id and not known
			return clean(choice.name) .. (current and " (current)" or "")
		end,
		ubipi_select_layout = "compact",
	}, function(choice)
		if not choice then return end
		local ok, err = hosts.organize({ action = "project", projectId = choice.id or vim.NIL }, entry)
		if not ok then notify(err) end
	end)
end

function M.create()
	local function ask(default, problem)
		vim.ui.input({ prompt = (problem and "[" .. problem .. "] " or "") .. "New project name: ", default = default }, function(value)
			local name = value and vim.trim(value)
			if not name or name == "" then return end
			edit({ action = "create", name = name }, function(ok, result)
				if ok then notify("Project " .. name .. " created. <leader>pe adds its repositories, <leader>pi its instructions.", vim.log.levels.INFO)
				-- The name is taken or malformed.
				elseif result.code == "invalid_command" then vim.schedule(function() ask(name, clean(result.message)) end)
				else notify(result.message) end
			end)
		end)
	end
	ask()
end

function M.archive(id)
	local project = editable(id)
	if not project then return end
	local archived = not project.archived
	local label = archived and "Archive project" or "Unarchive project"
	ui.confirm(label .. " " .. M.label(project) .. "?"
		.. (archived and " Its threads keep running and its reports wait. <leader>pu brings it back." or ""), label, function()
		read(id, function(current)
			edit({ action = "archive", projectId = id, expectedRevision = current.revision, archived = archived })
		end)
	end)
end

function M.unarchive()
	local archived = vim.tbl_filter(function(project) return project.archived end, hosts.projects() or {})
	if #archived == 0 then return notify("No archived projects", vim.log.levels.INFO) end
	vim.ui.select(archived, { prompt = "Unarchive project", format_item = M.label, ubipi_select_layout = "compact" }, function(project)
		if not project then return end
		read(project.id, function(current)
			edit({ action = "archive", projectId = project.id, expectedRevision = current.revision, archived = false })
		end)
	end)
end

-- False once the user opened something else or left the window, so a late reply must not open anything.
local function undisturbed()
	local still_here, win = hosts.still_here(), vim.api.nvim_get_current_win()
	return function() return still_here() and vim.api.nvim_get_current_win() == win end
end

-- Unsaved text of a frontend that is gone is offered the next time. `open` gets that draft or nil.
local function offer_draft(name, host_id, title, open)
	local ok, found = pcall(drafts.list)
	if not ok then notify("Could not look for unsaved text: " .. tostring(found)); return open() end
	found = vim.tbl_filter(function(draft)
		local value = draft.value
		return value.project_buffer == name and value.host == host_id and vim.uv.kill(value.pid, 0) ~= 0
	end, found)
	table.sort(found, function(a, b) return a.value.saved_at > b.value.saved_at end)
	local draft = found[1]
	if not draft then return open() end
	local restore, discard = "Restore the unsaved text", "Discard it and open the current version"
	vim.ui.select({ restore, discard }, { prompt = title .. ": unsaved text from " .. draft.value.saved_at }, function(choice)
		if choice == restore then open(draft)
		elseif choice == discard then
			drafts.remove(draft.id)
			offer_draft(name, host_id, title, open)
		end
	end)
end

local function local_host()
	return vim.iter(hosts.identified()):find(function(host) return not host.remote and host.connected end)
end

-- Resolve local paths before deriving names. Never persist a machine-local path.
local function resolve_repos(buf, value, source, done)
	local urls, tick = {}, vim.api.nvim_buf_get_changedtick(buf)
	local connection, resolving
	local function resolve(index)
		if not vim.api.nvim_buf_is_valid(buf) then return end
		if vim.api.nvim_buf_get_changedtick(buf) ~= tick then return notify("Not saved: the text changed meanwhile. Use :w again.") end
		local repo = (value.repos or {})[index]
		if not repo then
			if #urls == 0 then return done(value) end
			local store = require("ubipi.frontend-store")
			local ok, result = pcall(store.yaml, "repos", vim.json.encode({ text = source, urls = urls }))
			if not ok then return notify(result) end
			return done(vim.json.decode(store.yaml("decode", result)), result)
		end
		local url = type(repo) == "string" and repo or repo.url
		local function resolved(remote)
			table.insert(urls, { index = index - 1, url = remote })
			resolve(index + 1)
		end
		if not url:match("^[~/]") then return resolved(url) end
		local host = local_host()
		if not host then return notify("Not saved: connect this machine's service or enter remote URLs.") end
		connection, resolving = host.connection, true
		connection.request("host.directories", { path = url, origin = true, serviceEpoch = host.hello.serviceEpoch }, function(ok, page)
			resolving = false
			if not ok then return notify("Not saved: " .. page.message) end
			if not page.origin then return notify("Not saved: choose a Git checkout with a usable origin URL.") end
			resolved(page.origin)
		end)
	end
	resolve(1)
	return function() return resolving and not connection.closed end
end

local function settings_action(field, apply)
	local path = field and field.path or {}
	if path[1] == "color" then
		return vim.ui.select({ "#ea999c", "#ef9f76", "#e5c890", "#a6d189", "#81c8be", "#85c1dc", "#8caaee", "#ca9ee6", "#f4b8e4" },
			{ prompt = "Project color" }, function(color) if color then apply({ path = path, value = color }) end end)
	end
	local host = local_host()
	if not host then return notify("Connect this machine's service to select a checkout.") end
	local add = path[1] ~= "repos" or path[2] == nil
	local generate = not add and path[3] ~= nil and path[3] ~= "url"
	vim.ui.input({ prompt = "Local checkout: ", completion = "dir", default = field and field.url and field.url:match("^[~/].*") or "~/" }, function(dir)
		if not dir or dir == "" then return end
		local epoch = host.hello.serviceEpoch
		host.connection.request("host.directories", { path = dir, origin = true, serviceEpoch = epoch }, function(ok, page)
			if not ok then return notify(page.message) end
			if not page.origin then return notify("Choose a Git checkout with a usable origin URL.") end
			if generate and field.url ~= page.origin and field.url ~= dir then return notify("Choose a checkout of this repository.") end
			local function insert(description)
				if add then apply({ append = true, value = { url = page.origin, description = description or "" } })
				elseif generate then apply({ path = { "repos", path[2], "description" }, value = description })
				else apply({ path = path, value = page.origin }) end
			end
			if not add and not generate then return insert() end
			local draft = add and "Generate description" or "Replace description with draft"
			local plain = add and "Add without description" or "Cancel"
			vim.ui.select({ draft, plain }, { ubipi_select_layout = "compact",
				prompt = "Send committed README.md, AGENTS.md, package.json and top-level names to the title model?" }, function(choice)
				if choice == plain and add then return insert() end
				if choice ~= draft then return end
				host.connection.request("host.describeRepo", { path = page.path, url = page.origin, serviceEpoch = epoch }, function(success, result)
					if success then return insert(result.description) end
					notify(result.message)
					if add then insert() end
				end)
			end)
		end)
	end)
end

local function to_lines(text) return vim.split((text:gsub("\n$", "")), "\n", { plain = true }) end

-- Edit part of a project in an ordinary buffer. `render` turns the project value into
-- text and `parse` turns the text into its fields. A conflicting save keeps the user's text.
local function edit_buffer(id, kind, action, filetype, render, parse)
	local key = "ubipi://project/" .. id .. "/" .. kind
	if editor.focus(key) then return end
	local function open(project, host_id, draft)
		-- A draft continues from the version it was based on, so saving it detects later changes.
		if draft then project = draft.value.project end
		local buf
		-- The tab line shows this name. Hand-edited projects can share one.
		local name = "ubipi://project/" .. M.label(project) .. "/" .. kind
		if vim.fn.bufexists(name) == 1 then name = name .. " (" .. id .. ")" end

		local function input_lines()
			return vim.api.nvim_buf_get_lines(buf, 0, -1, false)
		end

		-- Closing the pane does not ask, so unsaved text is also kept on disk, with the version it
		-- was last in line with. A conflict that is not saved yet is then reported again.
		local settled = project
		local draft_id, backup_scheduled = draft and draft.id or vim.fn.sha256(key .. vim.uv.hrtime() .. vim.uv.os_getpid()), false
		local function backup()
			if not vim.api.nvim_buf_is_valid(buf) then return end
			if not vim.bo[buf].modified then return drafts.remove(draft_id) end
			local ok, err = pcall(drafts.save, draft_id, { project_buffer = key, project = settled, host = host_id, pid = vim.uv.os_getpid(),
				saved_at = os.date("!%Y-%m-%dT%H:%M:%SZ"),
				input_lines = input_lines() })
			if not ok then notify("Could not keep a copy of the unsaved text: " .. tostring(err)) end
		end

		-- `sent_on` is the connection of a save, or of its read, without an answer yet. `uncertain` means that such an answer
		-- was lost, or may have been before the text was restored.
		local sent_on, uncertain, other = nil, draft ~= nil, nil
		local resolving
		local function saving()
			return (resolving and resolving()) or (sent_on and not sent_on.closed)
		end
		-- Not wiped when hidden: Neovim crashes when :only or :tabclose wipes both buffers of a diff.
		local function show_current()
			other = other or vim.api.nvim_create_buf(false, true)
			vim.bo[other].modifiable = true
			vim.api.nvim_buf_set_lines(other, 0, -1, false, to_lines(render(project)))
			vim.bo[other].filetype, vim.bo[other].modifiable = filetype, false
			if vim.fn.win_findbuf(other)[1] then return end
			local mine = vim.fn.win_findbuf(buf)[1]
			local side = vim.api.nvim_open_win(other, false, { split = "right", win = mine })
			vim.wo[side].winbar = " Current version on the hub (read-only)"
			for _, target in ipairs({ mine, side }) do vim.api.nvim_win_call(target, function() vim.cmd("diffthis") end) end
		end
		local function write(value, source, resolved_source)
			local lines, tick = to_lines(resolved_source or source), vim.api.nvim_buf_get_changedtick(buf)
			local fields = parse(value or source)
			local function changes()
				if vim.deep_equal(lines, to_lines(render(project))) then return end
				local changed = {}
				for key, value in pairs(fields) do if not vim.deep_equal(value, project[key]) then changed[key] = value end end
				return next(changed) and changed
			end
			local function done(message)
				uncertain, settled = false, project
				local newer = vim.api.nvim_buf_get_changedtick(buf) ~= tick
				if not newer then
					if resolved_source then editor.replace(buf, resolved_source) end
					vim.bo[buf].modified = false
				end
				backup()
				if newer then return notify("An earlier version of the " .. kind .. " is saved. Newer edits are not saved; use :w again.") end
				notify(message, vim.log.levels.INFO)
			end
			local saved = "Saved the " .. kind .. " of " .. M.label(project)
			local function compare()
				sent_on = hosts.hub_request("project.read", { projectId = id }, function(ok, current)
					sent_on = nil
					if not vim.api.nvim_buf_is_valid(buf) then return end
					if not ok then return notify("Not saved: " .. current.message) end
					-- The revision also covers parts of the project that are not edited here.
					local same = render(current) == render(project)
					project, uncertain = current, false
					if not changes() then done(saved)
					elseif same and vim.api.nvim_buf_get_changedtick(buf) == tick then write(value, source, resolved_source)
					elseif same then notify("Newer edits remain. Use :w to save them.")
					else
						show_current()
						notify("Not saved: the " .. kind .. " changed on the hub. Merge from the version beside yours, then :w again.")
					end
				end)
			end
			if uncertain then return compare() end
			local changed = changes()
			if not changed then return done("No changes to save") end
			uncertain = true
			sent_on = hosts.hub_request("project.edit", vim.tbl_extend("force", changed,
				{ action = action, projectId = id, expectedRevision = project.revision }), function(ok, result)
				sent_on = nil
				if ok or result.code then uncertain = false end
				if not vim.api.nvim_buf_is_valid(buf) then
					if not ok then notify(result.message) end
				elseif ok then
					project = result
					done(saved)
				elseif result.code == "resource_conflict" then compare()
				else notify("Not saved: " .. result.message) end
			end)
		end
		local function save(_, value, source)
			if saving() then return saving end
			if kind == "settings" then
				resolving = resolve_repos(buf, value, source, function(resolved, replacement)
					write(resolved, source, replacement)
				end)
			else write(value, source) end
			return saving
		end
		-- :w FILE and :saveas write a copy; only a plain :w saves to the hub.
		local function copy(file)
			if vim.api.nvim_buf_get_name(buf) ~= name then
				vim.schedule(function()
					local renamed = vim.iter(vim.api.nvim_list_bufs()):find(function(other_buf) return vim.api.nvim_buf_get_name(other_buf) == name end)
					if renamed then vim.api.nvim_buf_delete(renamed, { force = true }) end
					vim.api.nvim_buf_set_name(buf, name)
				end)
			end
			if vim.v.cmdbang == 0 and vim.uv.fs_stat(file) then return notify("Nothing written: " .. file .. " exists; add ! to overwrite it") end
			local ok, err = pcall(vim.fn.writefile, input_lines(), file)
			if ok then notify("Wrote a copy to " .. file .. "; nothing was saved to the hub", vim.log.levels.INFO)
			else notify("Nothing written: " .. tostring(err)) end
		end
		buf = editor.open({
			name = name, key = key, title = kind:gsub("^%l", string.upper) .. " of " .. M.label(project),
			filetype = filetype, schema = kind == "settings" and "project" or nil,
			load = function() return render(project) end, copy = copy, reload = true,
			save = save, action = kind == "settings" and settings_action or nil,
		})
		if draft then vim.api.nvim_buf_set_lines(buf, 0, -1, false, draft.value.input_lines) end
		-- Not on VimLeavePre: when the terminal closes, the buffers are already empty there.
		vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI" }, { buffer = buf, callback = function()
			if backup_scheduled then return end
			backup_scheduled = true
			vim.defer_fn(function() backup_scheduled = false; backup() end, 500)
		end })
		vim.api.nvim_create_autocmd("BufWipeout", { buffer = buf, callback = function() drafts.remove(draft_id) end })
		backup()
	end
	local wanted = undisturbed()
	local _, _, hub = hosts.projects()
	read(id, function(project)
		if not wanted() then return end
		offer_draft(key, hub.host_id, kind:gsub("^%l", string.upper) .. " of " .. M.label(project), function(draft)
			open(project, hub.host_id, draft)
		end)
	end)
end

function M.edit_instructions(id)
	if not editable(id) then return end
	edit_buffer(id, "instructions", "instructions", "markdown", function(project) return project.instructions end,
		function(text) return { instructions = text:match("%S") and text or "" } end)
end

local function settings_text(project)
	return editor.encode({ name = project.name, color = project.color,
		merge = project.merge, review = project.review or "auto", delivery = project.delivery or "ask", tools = project.tools, repos = project.repos }, "project")
end

local function parse_settings(value)
	value.tools, value.repos, value.merge = value.tools or {}, value.repos or {}, value.merge or "ask"
	value.review = value.review or "auto"
	value.delivery = value.delivery or "ask"
	return value
end

function M.edit_settings(id)
	if not editable(id) then return end
	local header = "# <leader>ca: add a checkout on repos, pick a value on color, merge or review.\n"
		.. "# On a repo: pick a checkout on url, generate a draft on description.\n"
		.. "# Or type - ~/projects/app or a remote URL under repos. :w fills in the name.\n\n"
	edit_buffer(id, "settings", "update", "yaml", function(project) return header .. settings_text(project) end, parse_settings)
end

local memory_state = {}
function M.read_memory(id)
	local project = editable(id)
	if not project then return end
	local wanted = undisturbed()
	read(id, function(current)
		if not wanted() then return end
		if #current.memories == 0 then return notify(M.label(project) .. " has no memories yet", vim.log.levels.INFO) end
		vim.ui.select(current.memories, { prompt = "Memories of " .. M.label(project), format_item = function(memory)
			return clean(memory.name .. " | " .. memory.summary)
		end }, function(memory)
			if not memory then return end
			hosts.hub_request("project.read", { projectId = id, memory = memory.name }, function(ok, result)
				if not wanted() then return end
				if not ok then return notify(result.message) end
				require("ubipi.help").toggle_window(memory_state, { name = "ubipi://project-memory", title = memory.name,
					lines = vim.split(result.content, "\n", { plain = true }) })
			end)
		end)
	end)
end

-- What a start that no host has accepted waits for.
function M.waits_for(project, start)
	return project and project.archived and "until the project is unarchived" or "for " .. start.hostAlias
end

function M.cancel_start(id, start)
	local label = start.error and "Dismiss failed start" or "Cancel start"
	ui.confirm(clean(start.error and "Dismiss " .. start.name .. "? It failed on " .. start.hostAlias .. ": " .. start.error
		or "Cancel " .. start.name .. ", which is waiting " .. M.waits_for(hosts.project(id), start) .. "?"), label, function()
		hosts.hub_request("project.thread.cancel", { projectId = id, threadId = start.threadId }, function(ok, result)
			if not ok then notify(result.message) end
		end)
	end, "Keep")
end

-- Problems the hub reports for a project, one line each.
function M.problems(project)
	local lines = {}
	if project.error then table.insert(lines, project.error) end
	for _, problem in ipairs(project.hostErrors or {}) do table.insert(lines, problem.hostAlias .. ": " .. problem.error) end
	for _, problem in ipairs(project.memoryErrors or {}) do table.insert(lines, "Memory: " .. problem) end
	return lines
end

local detail_state = {}
function M.show_details(title, lines)
	require("ubipi.help").toggle_window(detail_state, { name = "ubipi://project-details", title = title,
		lines = vim.split(table.concat(vim.tbl_map(clean, lines), "\n\n"), "\n", { plain = true }) })
end

function M.manage(entry, managed)
	if not entry or not entry.thread_id then return notify("Select a thread first") end
	local host = hosts.find(entry.host_id)
	if not host or not host.connected or not hosts.supports(host, "project.manage") then return notify("Connect to an updated host first") end
	local row
	for _, item in ipairs(host.rows or {}) do if item.id == entry.thread_id then row = item; break end end
	if not row or not row.projectId or row.role or row.check or row.parentThreadId then return notify("Select an ordinary project thread") end
	if row.managed == managed then return notify(managed and "Already managed" or "Already independent") end
	if managed and row.live and row.live.accessMode == "full" then return notify("Switch out of full access before assigning work") end
	local function submit(notes)
		if notes == nil then return end
		local ok, err = hosts.organize({ action = "manage", projectId = row.projectId, membershipId = row.membershipId or row.id,
			managed = managed, instructions = notes }, entry, function()
			notify(managed and "Assigned to coordinator" or "Thread is independent", vim.log.levels.INFO)
		end)
		if not ok then notify(err) end
	end
	if managed then vim.ui.input({ prompt = "Assign to coordinator. Instructions (optional): " }, submit) else submit("") end
end

function M.thread_board(entry)
	if not entry or not entry.thread_id then return notify("Select a thread first") end
	local host = hosts.find(entry.host_id)
	if not host or not host.connected or not hosts.supports(host, "thread.board") then return notify("Connect to an updated host first") end
	local name = "ubipi://thread-board/" .. entry.host_id .. "/" .. entry.thread_id
	if editor.focus(name) then return end
	local connection, epoch = host.connection, host.hello.serviceEpoch
	local function request(params, callback)
		params.serviceEpoch, params.threadId = epoch, entry.thread_id
		connection.request("thread.board", params, callback)
	end
	request({}, function(ok, board)
		if not ok then return notify(board.message) end
		local saving = false
		editor.open({ name = name, title = "Thread board", filetype = "markdown", load = function() return board.text end,
			save = function(buf, _, source)
				if saving then return notify("Still saving the thread board") end
				local tick = vim.api.nvim_buf_get_changedtick(buf)
				saving = true
				request({ revision = board.revision, text = source }, function(saved, result)
					saving = false
					if not saved then return notify(result.message) end
					board = result
					if vim.api.nvim_buf_is_valid(buf) and tick == vim.api.nvim_buf_get_changedtick(buf) then vim.bo[buf].modified = false end
				end)
				return function() return saving end
			end })
	end)
end

-- Summarize what is new in a thread for its project now.
function M.report_thread(identity, thread_id)
	local host = hosts.find(identity)
	if not host or not host.connected then return notify("Host disconnected; nothing was reported") end
	if not hosts.supports(host, "projects") then return notify(host.alias .. " does not support projects") end
	notify("Reporting this thread to its project…", vim.log.levels.INFO)
	host.connection.request("project.thread.report", { threadId = thread_id }, function(ok, result)
		if not ok then notify("Not reported: " .. result.message)
		elseif result.status == "stored" then notify("Thread reported to its project", vim.log.levels.INFO)
		elseif result.status == "nothing" then notify("Nothing new to report", vim.log.levels.INFO)
		else notify("Report failed: " .. tostring(result.error)) end
	end, true)
end

return M
