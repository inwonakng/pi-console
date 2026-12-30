local M = {}
local yaml = require("ubipi.settings-yaml")
local editors = {}

function M.choose(prompt, choices, done)
	vim.ui.select(choices, { prompt = prompt, ubipi_select_layout = "compact" }, function(choice)
		if choice then done(choice) end
	end)
end

function M.confirm(action, warning, done)
	M.choose(warning, { "Cancel", action }, function(choice) if choice == action then done() end end)
end

function M.input(label, default, done)
	vim.ui.input({ prompt = label .. ": ", default = default }, function(value)
		if value then done(vim.trim(value)) end
	end)
end

local function lines(text)
	return vim.split((text or ""):gsub("\n$", ""), "\n", { plain = true })
end

local function show_text(title, text)
	vim.cmd("tabnew")
	local buf = vim.api.nvim_get_current_buf()
	vim.bo[buf].buftype, vim.bo[buf].bufhidden, vim.bo[buf].swapfile = "nofile", "wipe", false
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines(text))
	vim.bo[buf].filetype, vim.bo[buf].modifiable = "yaml", false
	vim.wo.winbar = title .. "  :q close"
end

-- Keep informational rows separate from the selectable actions.
function M.menu(title, build)
	local choices, info = {}, {}
	build(function(label, run)
		if run then table.insert(choices, { label = label, run = run })
		else table.insert(info, label) end
	end)
	if #info > 0 then title = title .. "\n" .. table.concat(info, "\n") end
	if #choices == 0 then return vim.notify(title) end
	vim.ui.select(choices, { prompt = title, format_item = function(item) return item.label end }, function(item)
		if item then item.run() end
	end)
end

function M.merge_actions(row, request, merge, changed, failed)
	local labels = { cancel = "Cancel merge", complete = "Complete merge", discard = "Discard staged merge", recover = "Recover previous network" }
	if not merge or merge.state == "idle" then return end
	row("Merge: " .. merge.state .. (merge.message and (" - " .. merge.message) or ""), nil, "Title")
	if merge.warning then row(merge.warning, nil, "WarningMsg") end
	for _, action in ipairs(merge.actions or {}) do
		if labels[action] then
			local label = labels[action]
			row(label, function()
				local method = "hub.merge." .. action
				M.confirm(label, action == "recover" and "Restore the previous network on this machine? Hosts already in the merged network may need to pair again."
					or merge.warning or (label .. "?"), function()
					request(method, { id = merge.id }, function(ok, result)
						if not ok then return failed(result.message) end
						if action == "recover" and result.warning then
							M.confirm(label, result.warning, function()
								request(method, { id = merge.id, confirmed = true }, function(saved, reply)
									if saved then changed(reply) else failed(reply.message) end
								end)
							end)
						else changed(result) end
					end)
				end)
			end)
		end
	end
end

local function version(status)
	return { group = status.registry.group, generation = status.registry.generation }
end

function M.entries(status)
	local entries = {}
	for _, member in ipairs(status.registry.members) do
		local entry = vim.deepcopy(member)
		entry.fingerprint = nil
		entries[#entries + 1] = entry
	end
	return vim.list_extend(entries, vim.deepcopy(status.registry.pending))
end

local function storage(api, selected, render, enabled)
	local function size(bytes)
		return bytes < 1024 and bytes .. " B" or bytes < 1048576 and ("%.1f KiB"):format(bytes / 1024) or ("%.1f MiB"):format(bytes / 1048576)
	end
	local function measure(project)
		if not project then return end
		local results = { project.name }
		for _, member in ipairs(api.status().registry.members) do
			local host = api.find(member.hostId)
			local index = #results + 1
			results[index] = member.alias .. (host and host.connected and ": Measuring..." or ": Offline")
			if host and host.connected then
				host.connection.request("project.storage", { projectId = project.id, serviceEpoch = host.hello.serviceEpoch }, function(ok, value)
					if not enabled() then return end
					results[index] = member.alias .. ": " .. (ok and ((value.replication or "") .. "\n    Settings and instructions " .. size(value.settings)
						.. " | Memory " .. size(value.memory) .. " | Coordinator history " .. size(value.history)
						.. "\n    Managed repositories " .. size(value.bytes)) or value.message)
					render(results)
				end)
			end
		end
		render(results)
	end
	if selected then return measure({ name = selected.name, id = selected.projectId }) end
	local hub = api.status() and api.find(api.status().hub)
	local projects = hub and hub.projects or {}
	if #projects == 0 then render({ "No projects available to measure." }); return end
	vim.ui.select(projects, { prompt = "Measure storage for project", format_item = function(project)
		return project.name .. (project.archived and " (archived)" or "")
	end }, measure)
end

local function warn(message)
	vim.notify(message, vim.log.levels.WARN, { title = "ubipi Hosts" })
end

local function has_draft()
	for _, buf in pairs(editors) do
		if vim.api.nvim_buf_is_valid(buf) and vim.bo[buf].modified then return true end
	end
end

function M.pair(api, receive, endpoint)
	if has_draft() then return warn("Save or discard your host changes before pairing") end
	api.request("hub.status", {}, function(ok, status)
		if not ok then return warn(status.message) end
		if not status.file then return warn("This separate service profile cannot merge networks.") end
		if status.mergeWaiting then return warn("Finish the pending merge in Network actions first.") end
		require("ubipi.peer-pairing").open(api, status, receive, endpoint)
	end)
end

function M.can_transfer(status, member)
	return not member.hub and member.enabled ~= false and member.replicate ~= false and not status.mergeWaiting
end

function M.change_host(api, status, member, action)
	if has_draft() then return warn("Save or discard the draft before changing the network") end
	if action ~= "Set as hub" and action ~= "Remove host" then return end
	local transfer = action == "Set as hub"
	local warning = transfer and ("Transfer the hub to " .. member.alias .. "? Stop coordinators first and keep both hosts online. Worker threads stay where they are.")
		or ("Remove " .. member.alias .. " from the network? Local files stay on that machine.")
	M.confirm(action, warning, function()
		api.request("hub.change", { action = transfer and "transfer" or "remove", hostId = member.hostId,
			revision = status.revision, confirmed = true }, function(ok, result)
			if not ok then return warn(result.message) end
			api.refresh()
		end)
	end)
end

local function focus(key)
	local buf = editors[key]
	if not buf or not vim.api.nvim_buf_is_valid(buf) then return false end
	local win = vim.fn.win_findbuf(buf)[1]
	if win then vim.api.nvim_set_current_win(win) else vim.cmd("tab sbuffer " .. buf) end
	return true
end

function M.open(api, host_id, file_text)
	local key = host_id or "network"
	if not file_text and focus(key) then return end
	api.request("hub.status", {}, function(ok, status)
		if not ok then return warn(status.message) end
		if focus(key) then
			if file_text then warn("Close Network settings before opening the file draft.") end
			return
		end
		local title, kind, text = "Network settings", "network", file_text or status.text
		local entries, index, base = M.entries(status), nil, version(status)
		if host_id then
			for i, member in ipairs(entries) do if member.hostId == host_id then index = i end end
			if not index then return warn("Host no longer available") end
			local host = entries[index]
			title = "Host: " .. host.alias
			kind = #status.registry.members == 1 and "standalone" or "host"
			text = yaml.encode({ alias = host.alias, remote = host.remote, enabled = host.enabled ~= false, replicate = host.replicate ~= false })
		end
		local saving = false
		local function save(buf, value, source)
			if saving then return warn("Still saving") end
			local payload = { text = source }
			if index then
				-- Only the selected entry is editable. Keep both identity and hub role out of YAML.
				value.hostId, value.hub = host_id, entries[index].hub
				entries[index] = value
				payload = { base = base, hosts = entries }
			end
			local tick = vim.api.nvim_buf_get_changedtick(buf)
			saving = true
			api.request("hub.edit", payload, function(saved, result)
				saving = false
				if saved then api.refresh() end
				if not vim.api.nvim_buf_is_valid(buf) then return end
				if not saved then
					if result.current then show_text("Current hub YAML (your draft is unchanged)", result.current.text) end
					return warn(result.message)
				end
				base = { group = result.group, generation = result.generation }
				local unchanged = vim.api.nvim_buf_get_changedtick(buf) == tick
				if not index then
					-- Advance only the revision comment, never replace newer edits.
					local before = source:match("^[^\n]*")
					local header = result.text:match("^[^\n]*")
					if before ~= header and vim.api.nvim_buf_get_lines(buf, 0, 1, false)[1] == before then
						vim.api.nvim_buf_set_lines(buf, 0, 1, false, { header })
					end
				end
				vim.bo[buf].modified = not unchanged
				if not unchanged then warn("Submitted version saved. Newer edits remain unsaved.") end
			end)
		end
		local buf = yaml.tab("ubipi://hosts/" .. key .. ".yaml", title .. "  :w save  :NetworkActions", kind, text, save)
		editors[key] = buf
		vim.bo[buf].modified = file_text ~= nil and file_text ~= status.text
		vim.api.nvim_create_autocmd("BufWipeout", { buffer = buf, callback = function() editors[key] = nil end })
		vim.api.nvim_buf_create_user_command(buf, "NetworkActions", function() M.actions(api) end, {})
	end)
end

function M.measure(api, project)
	local buf
	storage(api, project, function(rows)
		if not buf then
			show_text("Project storage", "")
			buf = vim.api.nvim_get_current_buf()
			vim.bo[buf].filetype = ""
		end
		vim.bo[buf].modifiable = true
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines(table.concat(rows, "\n")))
		vim.bo[buf].modifiable = false
	end, function() return not buf or vim.api.nvim_buf_is_valid(buf) end)
end

function M.actions(api)
	local function write_action(action, method, payload, warning)
		if has_draft() then return warn("Save or discard your network edits first") end
		M.confirm(action, warning, function()
			api.request(method, payload, function(ok, reply)
				if not ok then return warn(reply.message) end
				if reply.problem then return warn(reply.problem.message) end
				if reply.informed == false then warn("Left. Remove this machine from its old hub if it remains listed there.") end
				api.refresh()
			end)
		end)
	end
	api.request("hub.status", {}, function(ok, status)
		if not ok then return warn(status.message) end
		api.request("hub.merge.status", {}, function(found, merge)
			M.menu("Network actions", function(row)
				if status.issue then row(status.issue, nil, "WarningMsg") end
				if status.problem then row(status.problem.message, nil, "WarningMsg") end
				if #status.inactive > 0 then row("Inactive project copies (kept on disk): " .. table.concat(status.inactive, ", "), nil, "WarningMsg") end
				local problem = status.file and status.file.problem
				if problem then
					row("hosts.yaml (" .. problem.code .. "): " .. problem.message, nil, "WarningMsg")
					if problem.text then
						row("Review file edits", function() show_text("hosts.yaml edits", problem.text) end)
						row("Edit file changes as a YAML draft", function() M.open(api, nil, problem.text) end)
					end
					row("Retry file edit", function() write_action("Retry file edit", "hub.file", { action = "retry" }, "Submit the current hosts.yaml edits again?") end)
					if problem.digest then row("Discard file edit", function()
						write_action("Discard file edit", "hub.file", { action = "discard", digest = problem.digest }, "Replace these file edits with the hub's current configuration?")
					end) end
				end
				if status.activation and status.issue and not status.mergeWaiting and status.hub ~= status.self then
					row("Recover hub from local replica", function()
						write_action("Recover hub", "hub.change", { action = "recover", hostId = status.self, revision = status.revision, activation = status.activation, confirmed = true },
							"Unsynced changes on the old hub are not in this replica. Recover the hub here?")
					end)
				end
				if #status.registry.members > 1 and not status.mergeWaiting then
					if status.hub ~= status.self or status.problem and status.problem.code == "identity" then
						row("Leave network", function()
							write_action("Leave network", "hub.leave", { revision = status.revision, confirmed = true },
								"Start a network of one here? Threads and workspaces stay. Project copies become inactive. If the old hub is offline, remove this machine there later.")
						end, "WarningMsg")
					else row("To leave, first set another host as hub.", nil, "Comment") end
				end
				if found then M.merge_actions(row, api.request, merge, api.refresh, warn) end
				if status.file and not status.mergeWaiting then
					for _, entry in ipairs(status.registry.pending) do
						row("Pair " .. entry.alias, function() M.pair(api, false, entry.remote) end)
					end
				end
				row("Measure project storage", function() M.measure(api) end)
			end)
		end, true)
	end)
end

return M
