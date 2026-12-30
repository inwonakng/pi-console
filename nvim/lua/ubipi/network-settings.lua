local M = {}
local ns = vim.api.nvim_create_namespace("ubipi-network-settings")
local open_buf, focus_host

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

function M.view(buf)
	local actions = {}
	local function draw(build)
		local rows, marks = {}, {}
		actions = {}
		local function row(text, action, hl)
			for index, line in ipairs(lines(text)) do
				rows[#rows + 1] = (hl == "Title" and "  " or "    ") .. line
				if index == 1 then actions[#rows] = action end
				marks[#rows] = hl or (action and "Special" or "Normal")
			end
			return #rows
		end
		build(row)
		local modified = vim.bo[buf].modified
		vim.bo[buf].modifiable = true
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, rows)
		vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
		for i, hl in ipairs(marks) do
			if hl ~= "Normal" then vim.api.nvim_buf_add_highlight(buf, ns, hl, i - 1, 0, -1) end
		end
		vim.bo[buf].modifiable = false
		vim.bo[buf].modified = modified
	end
	vim.keymap.set("n", "<CR>", function()
		local action = actions[vim.fn.line(".")]
		if not vim.bo[buf].modifiable and action then action() end
	end, { buffer = buf, desc = "Activate setting" })
	return draw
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

local function storage(api, render, enabled)
	local function size(bytes)
		return bytes < 1024 and bytes .. " B" or bytes < 1048576 and ("%.1f KiB"):format(bytes / 1024) or ("%.1f MiB"):format(bytes / 1048576)
	end
	local hub = api.status() and api.find(api.status().hub)
	local projects = hub and hub.projects or {}
	if #projects == 0 then render({ "No projects available to measure." }); return end
	vim.ui.select(projects, { prompt = "Measure storage for project", format_item = function(project)
		return project.name .. (project.archived and " (archived)" or "")
	end }, function(project)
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
	end)
end

local function warn(message)
	vim.notify(message, vim.log.levels.WARN, { title = "ubipi Hosts" })
end

local function has_draft()
	return open_buf and vim.api.nvim_buf_is_valid(open_buf) and vim.bo[open_buf].modified
end

function M.pair(api, receive, endpoint)
	if has_draft() then return warn("Save or discard your host changes before pairing") end
	api.request("hub.status", {}, function(ok, status)
		if not ok then return warn(status.message) end
		if not status.file then return warn("This separate service profile cannot merge networks.") end
		if status.mergeWaiting then return warn("Finish the pending merge in Network settings first.") end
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

function M.open(api, host_id)
	if open_buf and vim.api.nvim_buf_is_valid(open_buf) then
		local win = vim.fn.win_findbuf(open_buf)[1]
		if win then vim.api.nvim_set_current_win(win) else vim.cmd("tab sbuffer " .. open_buf) end
		if host_id then focus_host(host_id) end
		return
	end
	vim.cmd("tabnew")
	local buf = vim.api.nvim_get_current_buf()
	open_buf = buf
	vim.api.nvim_buf_set_name(buf, "ubipi://hosts")
	vim.wo.wrap, vim.wo.linebreak = true, true
	vim.wo.winbar = " Network settings  Enter edit  :w save  :q close"
	vim.bo[buf].buftype, vim.bo[buf].bufhidden, vim.bo[buf].swapfile = "acwrite", "wipe", false
	vim.bo[buf].filetype = "ubipi-network-settings"
	local draw = M.view(buf)
	local status, merge, draft, error_text, conflict, measured
	local dirty, raw, saving, loading = false, false, false, false
	local render, load
	local function valid() return vim.api.nvim_buf_is_valid(buf) end
	local function report(message)
		error_text = message
		warn(message)
		if valid() and not raw then render() end
	end
	load = function()
		if not valid() or loading then return end
		loading = true
		api.request("hub.status", {}, function(ok, result)
			loading = false
			if not valid() then return end
			if ok then
				if not dirty and not raw and not saving then
					if not status or status.revision ~= result.revision or not draft then draft = M.entries(result) end
					status = result
				end
				if dirty or raw then
					status.issue, status.problem, status.file, status.inactive = result.issue, result.problem, result.file, result.inactive
				status.mergeWaiting = result.mergeWaiting
					if status.revision ~= result.revision then conflict = result end
				end
			elseif not status then error_text = result.message end
			api.request("hub.merge.status", {}, function(found, state)
				if not valid() then return end
				if found then merge = state end
				if not raw then render() end
			end, true)
		end, true)
	end
	local function saved(message)
		error_text, conflict, dirty, raw, draft = message, nil, false, false, nil
		vim.bo[buf].modified = false
		vim.bo[buf].filetype = "ubipi-network-settings"
		load(); api.refresh()
	end
	local function save()
		if not status or saving then return end
		local function yaml() return table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") .. "\n" end
		local edited_text = raw and yaml()
		local payload = raw and { text = edited_text }
			or { base = version(status), hosts = draft }
		saving = true
		api.request("hub.edit", payload, function(ok, result)
			saving = false
			if not valid() then return end
			if not ok then
				conflict = result.current or conflict
				if raw and result.current then show_text("Current hub YAML (your draft is unchanged)", result.current.text) end
				return report(result.message)
			end
			if raw and yaml() ~= edited_text then
				vim.bo[buf].modified = true
				show_text("Saved hub YAML (newer edits remain in your buffer)", result.text)
				return report("Submitted YAML saved. Review the current version before saving newer edits.")
			end
			saved("Hosts saved")
		end)
	end
	vim.api.nvim_create_autocmd("BufWriteCmd", { buffer = buf, callback = save })
	vim.api.nvim_create_autocmd({ "FileWriteCmd", "FileAppendCmd" }, { buffer = buf, callback = function()
		report("Use :w without a filename to save through the service")
	end })
	local function edit()
		if saving then return end
		dirty = true
		vim.bo[buf].modified = true
		render()
	end
	local function write_action(action, method, payload, warning)
		if dirty or raw or saving then return report("Save or discard the draft before changing the network") end
		M.confirm(action, warning, function()
			api.request(method, payload, function(ok, reply)
				if not valid() then return end
				if not ok then return report(reply.message) end
				if reply.problem then return report(reply.problem.message) end
				saved(reply.informed == false and "Left. Remove this machine from its old hub if it remains listed there." or action .. " requested")
			end)
		end)
	end
	local function raw_edit(text)
		if dirty then return report("Save or discard the form changes before editing YAML") end
		raw = true
		vim.bo[buf].modifiable, vim.bo[buf].filetype = true, "yaml"
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines(text))
		vim.bo[buf].modified = text ~= status.text
		vim.notify("Edit YAML, then :w to save through the hub. :HostsForm returns to the form.")
	end
	local function form()
		if not raw then return end
		local function reset() raw = false; vim.bo[buf].modified = false; vim.bo[buf].filetype = "ubipi-network-settings"; load() end
		if vim.bo[buf].modified then M.confirm("Discard YAML draft", "Discard your unsaved YAML edits?", reset) else reset() end
	end
	vim.api.nvim_buf_create_user_command(buf, "HostsForm", form, {})
	local host_rows = {}
	focus_host = function(id)
		if raw then return warn("Use :HostsForm to return to the host fields.") end
		local win = vim.fn.win_findbuf(buf)[1]
		if win and host_rows[id] then vim.api.nvim_win_set_cursor(win, { host_rows[id], 0 }) end
	end
	render = function()
		if raw or not valid() then return end
		host_rows = {}
		draw(function(row)
			row("Network settings", nil, "Title")
			if error_text then row(error_text, nil, "WarningMsg") end
			if not status or not draft then row("Connect to the local service, then refresh."); row("Refresh", load); return end
			for _, member in ipairs(status.registry.members) do
				if member.hub then row(member.alias .. " is the hub | Network version " .. status.registry.generation); break end
			end

			if status.issue then row(status.issue, nil, "WarningMsg") end
			if status.problem then row(status.problem.message, nil, "WarningMsg") end
			if #status.inactive > 0 then row("Inactive project copies (kept on disk): " .. table.concat(status.inactive, ", "), nil, "WarningMsg") end
			if conflict then
				row("Hosts changed on the hub. Your draft is preserved.", nil, "WarningMsg")
				row("View current hub YAML", function() show_text("Current hub YAML", conflict.text) end)
			end
			local problem = status.file and status.file.problem
			if problem then
				row("hosts.yaml (" .. problem.code .. "): " .. problem.message, nil, "WarningMsg")
				if problem.text then
					row("Review file edits", function() show_text("hosts.yaml edits", problem.text) end)
					row("Edit file changes as a YAML draft", function() raw_edit(problem.text) end)
				end
				row("Retry file edit", function() write_action("Retry file edit", "hub.file", { action = "retry" }, "Submit the current hosts.yaml edits again?") end)
				if problem.digest then row("Discard file edit", function()
					write_action("Discard file edit", "hub.file", { action = "discard", digest = problem.digest }, "Replace these file edits with the hub's current configuration?")
				end) end
			end
			M.merge_actions(row, api.request, merge, function() api.refresh(); load() end, report)
			row("", nil)
			for index, member in ipairs(draft) do
				local own, waiting = member.hostId == status.self, not member.hostId
				local host = member.hostId and api.find(member.hostId)
				local state = waiting and "waiting to pair" or own and "this machine" or member.enabled == false and "disabled"
					or host and host.connected and "connected" or "offline"
				row(member.alias .. " [" .. state .. (member.hub and ", Hub" or "") .. "]", nil, "Title")
				if host and host.error and not host.connected and member.enabled ~= false then row(host.error, nil, "WarningMsg") end
				local function field(title, key, fallback)
					local line = row(title .. ": " .. (member[key] or "Not set"), function()
						M.input(title, member[key] or fallback, function(value)
							if saving or draft[index] ~= member then return report("Hosts changed. Select the field again.") end
							member[key] = value ~= "" and value or (key == "alias" and "" or nil)
							edit()
						end)
					end)
					if key == "alias" and member.hostId then host_rows[member.hostId] = line end
				end
				field("Alias", "alias", "")
				field("HTTPS address", "remote", "https://")
				local function flag(name, key, editable)
					row(name .. ": " .. (member[key] ~= false and "Yes" or "No"), editable and function()
						if not saving then member[key] = member[key] == false; edit() end
					end or nil)
				end
				if waiting then
					if status.file and not status.mergeWaiting then row("Pair this address", function() M.pair(api, false, member.remote) end) end
				else
					flag("Enabled", "enabled", not own and not member.hub)
					flag("Replicate", "replicate", not member.hub)
					if M.can_transfer(status, member) then
						row("Set as hub", function() M.change_host(api, status, member, "Set as hub") end)
					end
				end
				if not own and not member.hub then row("Remove from list", function()
					if saving then return end
					local function remove()
						if draft[index] == member then table.remove(draft, index); edit() end
					end
					if waiting then remove() else M.confirm("Remove from draft", "Remove " .. member.alias .. " when you save? Local files stay on that machine.", remove) end
				end, "WarningMsg") end
				row("")
			end
			row("Add waiting entry", function()
				M.input("Alias", "", function(alias) M.input("HTTPS address", "https://", function(remote)
					if not saving and draft then draft[#draft + 1] = { alias = alias, remote = remote }; edit() end
				end) end)
			end)
			row("Save changes (:w)", save)
			if dirty or conflict then row("Discard draft and reload", function()
				M.confirm("Discard draft", "Discard your unsaved host changes?", function() saved(nil) end)
			end) end
			row("Edit as YAML", function() raw_edit(status.text) end)
			row("Refresh", load)
			if not status.file then row("This separate service profile cannot merge networks.", nil, "Comment")
			elseif not status.mergeWaiting then
				row("Add host (pair and merge networks)", function() M.pair(api, false) end)
				row("Receive pairing", function() M.pair(api, true) end)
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
			row("Measure project storage", function() storage(api, function(rows) if valid() and not raw then measured = rows; render() end end, valid) end)
			for _, text in ipairs(measured or {}) do row(text) end
		end)
		if host_id and draft then focus_host(host_id); host_id = nil end
	end
	local function poll()
		if not valid() then return end
		if not saving and vim.fn.bufwinid(buf) ~= -1 then load() end
		vim.defer_fn(poll, 2000)
	end
	render(); poll()
end

return M
