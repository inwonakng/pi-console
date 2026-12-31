local M = {}
local editor = require("ubipi.config-editor")
local ui = require("ubipi.ui")
local hosts_buf, marks
local host_ns = vim.api.nvim_create_namespace("ubipi-host-labels")
local menu_ns = vim.api.nvim_create_namespace("ubipi-network-menu")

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

-- Color the chunks at the end of the preview, below its centering padding.
local function highlight_chunks(buf, chunks, text)
	vim.api.nvim_buf_clear_namespace(buf, menu_ns, 0, -1)
	local row, col = vim.api.nvim_buf_line_count(buf) - #vim.split(text, "\n", { plain = true }), 0
	for _, chunk in ipairs(chunks) do
		for index, part in ipairs(vim.split(chunk[1], "\n", { plain = true })) do
			if index > 1 then row, col = row + 1, 0 end
			if chunk[2] then
				vim.api.nvim_buf_set_extmark(buf, menu_ns, row, col, { end_col = col + #part, hl_group = chunk[2] })
			end
			col = col + #part
		end
	end
end

-- Keep informational rows separate from the selectable actions. A { key, value }
-- label is colored like the approval preview. Returns a function that closes the picker.
function M.menu(title, build)
	local choices, chunks = {}, { { title, "UbipiSelectTitle" } }
	build(function(label, run, group)
		if run then return table.insert(choices, { label = group == "WarningMsg" and "\27[33m" .. label .. "\27[0m" or label, run = run }) end
		table.insert(chunks, { "\n" })
		if type(label) == "table" then
			table.insert(chunks, { label[1] .. ": ", "UbipiApprovalKey" })
			table.insert(chunks, { label[2], group or "UbipiApprovalValue" })
		else table.insert(chunks, { label, group }) end
	end)
	if #choices == 0 then
		chunks[2] = { ": " } -- A single row fits the message line without a prompt to continue.
		vim.api.nvim_echo(chunks, true, {})
		return function() end
	end
	local text = table.concat(vim.tbl_map(function(chunk) return chunk[1] end, chunks))
	local picker
	vim.ui.select(choices, { prompt = text, format_item = function(item) return item.label end,
		preview_highlight = function(buf) highlight_chunks(buf, chunks, text) end,
		on_create = function(event) picker = event.bufnr end,
	}, function(item)
		if item then item.run() end
	end)
	return function() if picker then require("ubipi.pending-picker").close_fzf(picker) end end
end

local merge_status = {
	merging = "Merging networks in the background. No action needed.",
	prepared = "Waiting for the other hub to confirm the merge.",
	committed = "Finishing the merge.",
	waiting = "Networks merged. Waiting for the first sync with %s, usually under 15 seconds.",
	cancelling = "Trying to stop the merge.",
	installed = "Networks merged successfully.",
	recovered = "Previous network restored.",
	failed = "Merge failed.",
	idle = "No merge in progress.",
}

function M.merge_status(merge, hub)
	local text = merge.state == "waiting" and merge_status.waiting:format(hub or "the hub")
		or merge_status[merge.state] or "Merge: " .. merge.state
	return text .. (merge.message and (" " .. merge.message) or "")
end

function M.merge_actions(row, request, merge, changed, failed, hub)
	local labels = { cancel = "Stop merge", complete = "Complete merge", discard = "Discard staged merge", recover = "Recover previous network" }
	if not merge or merge.state == "idle" then return end
	row(M.merge_status(merge, hub), nil, "Title")
	if merge.warning then row(merge.warning, nil, "WarningMsg") end
	for _, action in ipairs(merge.actions or {}) do
		if labels[action] then
			local label = labels[action]
			row(label, function()
				local method = "hub.merge." .. action
				local warning = action == "recover" and "Restore the previous network on this machine? Hosts already in the merged network may need to pair again."
					or (label .. "?") .. (merge.warning and ("\n" .. merge.warning) or "")
				ui.confirm(warning, label, function()
					request(method, { id = merge.id }, function(ok, result)
						if not ok then return failed(result.message) end
						if action == "recover" and result.warning then
							ui.confirm(result.warning, label, function()
								request(method, { id = merge.id, confirmed = true }, function(saved, reply)
									if saved then changed(reply) else failed(reply.message) end
								end)
							end)
						else changed(result) end
					end)
				end, action == "cancel" and "Continue merging" or nil)
			end)
		end
	end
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
	if selected then return measure(selected) end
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
	return hosts_buf and vim.api.nvim_buf_is_valid(hosts_buf) and vim.bo[hosts_buf].modified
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
	-- The service's "enable" action flips the flag; the revision keeps a stale menu from flipping it back.
	local change = ({
		["Set as hub"] = { "transfer", "Transfer the hub to " .. member.alias .. "? Stop coordinators first and keep both hosts online. Worker threads stay where they are." },
		["Remove host"] = { "remove", "Remove " .. member.alias .. " from the network? Local files stay on that machine." },
		["Disable host"] = { "enable", "Disable " .. member.alias .. " for the whole network? Its connections close until you enable it again. The pairing stays." },
		["Enable host"] = { "enable" },
	})[action]
	if not change then return end
	local function send()
		api.request("hub.change", { action = change[1], hostId = member.hostId,
			revision = status.revision, confirmed = true }, function(ok, result)
			if not ok then return warn(result.message) end
			api.refresh()
		end)
	end
	if change[2] then ui.confirm(change[2], action, send) else send() end
end

-- The service renders members in registry order, then waiting hosts. Extmarks
-- follow the entries as lines are inserted without adding metadata to YAML.
local function annotate(buf, api, status)
	marks = {}
	local index = 0
	for line, text in ipairs(vim.api.nvim_buf_get_lines(buf, 0, -1, false)) do
		if text:match("^%- ") then
			index = index + 1
			local member = status.registry.members[index]
			if not member then break end
			local host = api.find(member.hostId)
			local own = member.hostId == status.self
			local label = own and "This machine" or member.enabled == false and "Disabled"
				or host and host.connected and "Connected" or "Disconnected"
			if member.hub then label = label .. " · Hub" end
			marks[member.hostId] = vim.api.nvim_buf_set_extmark(buf, host_ns, line - 1, 0, {
				virt_text = { { "  " .. label, own and "DiagnosticInfo" or "Comment" } },
				end_row = line, end_col = 0, invalidate = true,
			})
		end
	end
end

local function jump(buf, host_id)
	if not host_id then return vim.api.nvim_win_set_cursor(0, { 1, 0 }) end
	local mark = marks[host_id]
	local pos = mark and vim.api.nvim_buf_get_extmark_by_id(buf, host_ns, mark, { details = true })
	if not pos or not pos[1] or pos[3].invalid then return warn("Host not found in this draft") end
	vim.api.nvim_win_set_cursor(0, { pos[1] + 1, 0 })
end

function M.open(api, host_id, file_text)
	local name = "ubipi://hosts/hosts.yaml"
	local function focus()
		local buf = editor.focus(name)
		if not buf then return false end
		if file_text then warn("Close Edit hosts before opening the file draft.") else jump(buf, host_id) end
		return true
	end
	if focus() then return end
	api.request("hub.status", {}, function(ok, status)
		if not ok then return warn(status.message) end
		if focus() then return end
		local pending
		local function save(buf, _, source)
			if pending and pending() then return pending end
			local tick = vim.api.nvim_buf_get_changedtick(buf)
			local connection = api.local_host().connection
			local waiting = true
			pending = function() return waiting and connection and not connection.closed end
			api.request("hub.edit", { text = source }, function(saved, result)
				waiting = false
				if saved then api.refresh() end
				if not vim.api.nvim_buf_is_valid(buf) then return end
				if not saved then
					if result.current then show_text("Current hub YAML (your draft is unchanged)", result.current.text) end
					return warn(result.message)
				end
				local unchanged = vim.api.nvim_buf_get_changedtick(buf) == tick
				-- Advance only the revision comment, never replace newer edits.
				local before = source:match("^[^\n]*")
				local header = result.text:match("^[^\n]*")
				if before ~= header and vim.api.nvim_buf_get_lines(buf, 0, 1, false)[1] == before then
					vim.api.nvim_buf_set_lines(buf, 0, 1, false, { header })
				end
				vim.bo[buf].modified = not unchanged
				if not unchanged then warn("Submitted version saved. Newer edits remain unsaved.") end
			end)
			return pending
		end
		local buf = editor.open({ name = name, title = "Hosts", hint = ":w save  :NetworkActions", schema = "network",
			load = function() return file_text or status.text end, save = save })
		hosts_buf, marks = buf, {}
		vim.bo[buf].modified = file_text ~= nil and file_text ~= status.text
		if not vim.bo[buf].modified then annotate(buf, api, status) end
		jump(buf, host_id)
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
		ui.confirm(warning, action, function()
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
