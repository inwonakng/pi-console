-- Project actions for the lists and the session view. The hub stores projects;
-- edits quote the revision they are based on.
local hosts = require("pi-integration.service-hosts")
local drafts = require("pi-integration.service-drafts")
local M = {}

local function notify(message, level)
	require("pi-integration.logs").notify(tostring(message), level or vim.log.levels.WARN, { title = "Pi projects", show = true })
end

-- Text from a host, for one line of a prompt or float.
local function clean(text) return (tostring(text):gsub("%c", " ")) end

function M.label(project) return clean(project.name or project.id or project.projectId) end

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
	elseif project.error then notify("Project " .. id .. " is invalid; repair its files on the hub: " .. project.error)
	else return project end
end

local function update(id, fields)
	read(id, function(current)
		edit(vim.tbl_extend("force", { action = "update", projectId = id, expectedRevision = current.revision }, fields))
	end)
end

-- Move a session to a project or to none.
function M.move(entry)
	if not entry then return notify("Select a conversation first") end
	if not entry.session_id then return notify("Wait for the session to be created first") end
	local projects = hosts.projects()
	if not projects then return notify("No connected host is a projects hub. Choose a local project hub in :PiHosts and restart its server.") end
	local choices, known = { { name = "No project" } }, hosts.project(entry.project_id) ~= nil
	for _, project in ipairs(projects) do
		if not project.archived and not project.error then table.insert(choices, project) end
	end
	vim.ui.select(choices, {
		prompt = "Move session to project",
		format_item = function(choice)
			local current = choice.id and choice.id == entry.project_id or not choice.id and not known
			return clean(choice.name) .. (current and " (current)" or "")
		end,
		pi_select_layout = "compact",
	}, function(choice)
		if not choice then return end
		local ok, err = hosts.organize({ action = "project", projectId = choice.id or vim.NIL }, entry)
		if not ok then notify(err) end
	end)
end

function M.recolor(id)
	local project = editable(id)
	if not project then return end
	require("pi-integration.project-colors").pick(M.label(project), project.color, function(_, err) notify(err) end,
		function(color) update(id, { color = color }) end)
end

function M.rename(id)
	local project = editable(id)
	if not project then return end
	vim.ui.input({ prompt = "Rename project: ", default = project.name }, function(name)
		name = name and vim.trim(name)
		if name and name ~= "" and name ~= project.name then update(id, { name = name }) end
	end)
end

-- Letters that Vim puts in the class of a plain one, but Unicode doesn't decompose.
local undecomposed = "[øǿđħłŧƀɓƈɗƒɠɨƙƚɵƥƫƭʈʋƴƶǥⱥȼⱦȿʉɇɉɋɍɏŀŉẚ]"
-- Mirror web/projects.js proposedId: accents are left out, and anything else that isn't a letter or digit separates words.
local function slug(name)
	-- Combining marks, U+0300 to U+036F.
	name = vim.fn.tolower(name):gsub("\204[\128-\191]", ""):gsub("\205[\128-\175]", "")
	name = vim.fn.substitute(name, undecomposed, "-", "g")
	for letter in ("abcdefghijklmnopqrstuvwxyz"):gmatch(".") do
		name = vim.fn.substitute(name, "[[=" .. letter .. "=]]", letter, "g")
	end
	return (name:gsub("[^a-z0-9]+", "-"):gsub("^%-+", ""):sub(1, 64):gsub("%-+$", ""))
end

function M.create()
	local function ask_name(name, id, problem)
		local prefix = problem and "[" .. problem .. "] " or ""
		vim.ui.input({ prompt = prefix .. "New project name: ", default = name }, function(value)
			name = value and vim.trim(value)
			if not name or name == "" then return end
			local function ask_id(default, warning)
				vim.ui.input({ prompt = (warning and "[" .. warning .. "] " or "") .. "Project ID (can't change later): ", default = default }, function(answer)
					answer = answer and vim.trim(answer)
					if not answer or answer == "" then return end
					edit({ action = "create", projectId = answer, name = name }, function(ok, result)
						if ok then notify("Project " .. name .. " created. <leader>ge adds its repositories, <leader>gi its instructions.", vim.log.levels.INFO)
						elseif result.code == "resource_conflict" then vim.schedule(function() ask_id(answer, "ID already exists") end)
						-- The message says whether the name or the ID is at fault.
						elseif result.code == "invalid_command" then vim.schedule(function() ask_name(name, answer, clean(result.message)) end)
						else notify(result.message) end
					end)
				end)
			end
			ask_id(id or slug(name))
		end)
	end
	ask_name()
end

function M.archive(id)
	local project = editable(id)
	if not project then return end
	local archived = not project.archived
	local label = archived and "Archive project" or "Unarchive project"
	vim.ui.select({ label, "Cancel" }, { prompt = label .. " " .. M.label(project) .. "?"
		.. (archived and " Its threads keep running and its reports wait. <leader>gu brings it back." or "") }, function(choice)
		if choice ~= label then return end
		read(id, function(current)
			edit({ action = "archive", projectId = id, expectedRevision = current.revision, archived = archived })
		end)
	end)
end

function M.unarchive()
	local archived = vim.tbl_filter(function(project) return project.archived end, hosts.projects() or {})
	if #archived == 0 then return notify("No archived projects", vim.log.levels.INFO) end
	vim.ui.select(archived, { prompt = "Unarchive project", format_item = M.label, pi_select_layout = "compact" }, function(project)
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

local function to_lines(text) return vim.split((text:gsub("\n$", "")), "\n", { plain = true }) end

-- Edit part of a project in an ordinary buffer. `render` turns the project value into
-- text and `parse` turns the text into its fields. A conflicting save keeps the user's text.
local function edit_buffer(id, kind, action, filetype, render, parse)
	local name = "pi://project/" .. id .. "/" .. kind
	local function find()
		return vim.iter(vim.api.nvim_list_bufs()):find(function(buf) return vim.api.nvim_buf_get_name(buf) == name end)
	end
	local existing = find()
	if existing then
		local win = vim.fn.win_findbuf(existing)[1]
		if win then vim.api.nvim_set_current_win(win) else vim.cmd("tab sbuffer " .. existing) end
		return
	end
	local function open(project, host_id, draft)
		-- A draft continues from the version it was based on, so saving it detects later changes.
		if draft then project = draft.value.project end
		vim.cmd("tabnew")
		local buf, win = vim.api.nvim_get_current_buf(), vim.api.nvim_get_current_win()
		vim.api.nvim_buf_set_name(buf, name)
		-- Wiping on close makes :q refuse while there are unsaved changes.
		vim.bo[buf].buftype, vim.bo[buf].bufhidden, vim.bo[buf].swapfile = "acwrite", "wipe", false
		local function load(lines)
			vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines or to_lines(render(project)))
			vim.bo[buf].modified = lines ~= nil
		end
		load(draft and draft.value.input_lines)
		vim.bo[buf].filetype = filetype
		vim.wo[win].winbar = " " .. kind:gsub("^%l", string.upper) .. " of " .. M.label(project):gsub("%%", "%%%%") .. "  :w save  :q close"

		-- Closing the pane does not ask, so unsaved text is also kept on disk, with the version it
		-- was last in line with. A conflict that is not saved yet is then reported again.
		local settled = project
		local draft_id, backup_scheduled = draft and draft.id or vim.fn.sha256(name .. vim.uv.hrtime() .. vim.uv.os_getpid()), false
		local function backup()
			if not vim.api.nvim_buf_is_valid(buf) then return end
			if not vim.bo[buf].modified then return drafts.remove(draft_id) end
			local ok, err = pcall(drafts.save, draft_id, { project_buffer = name, project = settled, host = host_id, pid = vim.uv.os_getpid(),
				channel = vim.env.PI_CONSOLE_CHANNEL or "stable", saved_at = os.date("!%Y-%m-%dT%H:%M:%SZ"),
				input_lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false) })
			if not ok then notify("Could not keep a copy of the unsaved text: " .. tostring(err)) end
		end

		-- `sent_on` is the connection of a save, or of its read, without an answer yet. `uncertain` means that such an answer
		-- was lost, or may have been before the text was restored.
		local sent_on, uncertain, other = nil, draft ~= nil, nil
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
		local function save()
			if sent_on and not sent_on.closed then return notify("Still saving") end
			local lines, tick = vim.api.nvim_buf_get_lines(buf, 0, -1, false), vim.api.nvim_buf_get_changedtick(buf)
			local fields, err = parse(table.concat(lines, "\n") .. "\n")
			if not fields then return notify(err) end
			local function changes()
				if vim.deep_equal(lines, to_lines(render(project))) then return end
				local changed = {}
				for key, value in pairs(fields) do if not vim.deep_equal(value, project[key]) then changed[key] = value end end
				return next(changed) and changed
			end
			local function done(message)
				uncertain, settled = false, project
				if vim.api.nvim_buf_get_changedtick(buf) == tick then vim.bo[buf].modified = false end
				backup()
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
					elseif same then save()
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
		-- :w FILE and :saveas write a copy; only a plain :w saves to the hub.
		local function copy(file)
			if vim.api.nvim_buf_get_name(buf) ~= name then
				vim.schedule(function()
					local renamed = find()
					if renamed then vim.api.nvim_buf_delete(renamed, { force = true }) end
					vim.api.nvim_buf_set_name(buf, name)
				end)
			end
			if vim.v.cmdbang == 0 and vim.uv.fs_stat(file) then return notify("Nothing written: " .. file .. " exists; add ! to overwrite it") end
			local ok, err = pcall(vim.fn.writefile, vim.api.nvim_buf_get_lines(buf, 0, -1, false), file)
			if ok then notify("Wrote a copy to " .. file .. "; nothing was saved to the hub", vim.log.levels.INFO)
			else notify("Nothing written: " .. tostring(err)) end
		end
		vim.api.nvim_create_autocmd("BufWriteCmd", { buffer = buf, callback = function(event)
			if event.file == name then save() else copy(event.file) end
		end })
		vim.api.nvim_create_autocmd({ "FileWriteCmd", "FileAppendCmd" }, { buffer = buf, callback = function()
			notify("Nothing written: use :w to save all of the text, or :w FILE for a copy")
		end })
		vim.api.nvim_create_autocmd("BufReadCmd", { buffer = buf, callback = function() load() end })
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
		offer_draft(name, hub.host_id, kind:gsub("^%l", string.upper) .. " of " .. M.label(project), function(draft)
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
	local store = require("pi-integration.frontend-store")
	local function encode(key, value) return store.yaml("encode", '{"' .. key .. '":' .. value .. "}") end
	local repos = {}
	for _, repo in ipairs(project.repos) do
		local fields = {}
		for _, key in ipairs({ "remote", "paths", "host", "checks" }) do
			if repo[key] ~= nil then table.insert(fields, '"' .. key .. '":' .. vim.json.encode(repo[key])) end
		end
		table.insert(repos, "{" .. table.concat(fields, ",") .. "}")
	end
	return table.concat({
		"# ask | allowed | allowed-push: how threads started by the coordinator integrate\n", encode("merge", vim.json.encode(project.merge)),
		"# Tool names for an exact list, or +name / -name to change the defaults\n", encode("tools", #project.tools > 0 and vim.json.encode(project.tools) or "[]"),
		"# - remote: git@example.com:me/repo.git\n#   paths:\n#     <host ID>: /absolute/checkout\n#   host: <host ID>     (optional, default host for threads)\n#   checks: <host ID>   (optional, host for checks)\n",
		encode("repos", "[" .. table.concat(repos, ",") .. "]"),
	})
end

local function parse_settings(text)
	local ok, value = pcall(function() return vim.json.decode(require("pi-integration.frontend-store").yaml("decode", text)) end)
	if not ok then return nil, "Not saved: " .. tostring(value):gsub("^.-Invalid hosts YAML: ", "Invalid YAML: ") end
	if type(value) ~= "table" or vim.islist(value) and #value > 0 then return nil, "Not saved: expected merge, tools and repos" end
	for _, key in ipairs({ "tools", "repos" }) do
		if value[key] == nil or value[key] == vim.NIL then value[key] = {} end
	end
	if value.merge == nil or value.merge == vim.NIL then value.merge = "ask" end
	return value
end

function M.edit_settings(id)
	if not editable(id) then return end
	local lines = { "# Host IDs:" }
	for _, host in ipairs(hosts.identified()) do table.insert(lines, "#   " .. host.host_id .. "  " .. host.alias:gsub("%c", " ")) end
	local header = table.concat(lines, "\n") .. "\n\n"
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
				require("pi-integration.help").toggle_window(memory_state, { name = "pi://project-memory", title = memory.name,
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
	vim.ui.select({ label, "Keep" }, { prompt = clean(start.error and "Dismiss " .. start.name .. "? It failed on " .. start.hostAlias .. ": " .. start.error
		or "Cancel " .. start.name .. ", which is waiting " .. M.waits_for(hosts.project(id), start) .. "?") }, function(choice)
		if choice ~= label then return end
		hosts.hub_request("thread.cancel", { projectId = id, threadId = start.threadId }, function(ok, result)
			if not ok then notify(result.message) end
		end)
	end)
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
	require("pi-integration.help").toggle_window(detail_state, { name = "pi://project-details", title = title,
		lines = vim.split(table.concat(vim.tbl_map(clean, lines), "\n\n"), "\n", { plain = true }) })
end

-- Summarize what is new in a thread for its project now.
function M.report_thread(identity, session_id)
	local host = hosts.find(identity)
	if not host or not host.connected then return notify("Host disconnected; nothing was reported") end
	if not hosts.supports(host, "projects") then return notify(host.alias .. " does not support projects") end
	notify("Reporting this thread to its project…", vim.log.levels.INFO)
	host.connection.request("thread.report", { sessionId = session_id }, function(ok, result)
		if not ok then notify("Not reported: " .. result.message)
		elseif result.status == "stored" then notify("Thread reported to its project", vim.log.levels.INFO)
		elseif result.status == "nothing" then notify("Nothing new to report", vim.log.levels.INFO)
		else notify("Report failed: " .. tostring(result.error)) end
	end, true)
end

return M
