-- Organization and interaction semantics shared by the overview and sidebar.
local runtime = require("pi-integration.runtime")
local hosts = require("pi-integration.service-hosts")
local organization = require("pi-integration.session-organization")
local icons = require("pi-integration.status-icons")
local M = {}

function M.text(value)
	return type(value) == "string" and value:gsub("[%c]", " ") or ""
end

function M.active(entry)
	return entry.is_new_session or entry.live
end

function M.same(left, right)
	if not left or not right then return false end
	if left.key == right.key then return true end
	if left.kind == "session" and right.kind == "session" then
		local a, b = left.entry, right.entry
		if a.session_id and b.session_id and (a.host_id or b.host_id) then
			return a.host_id == b.host_id and a.session_id == b.session_id
		end
		return a.id == b.id or a.path ~= nil and a.path == b.path
	end
	return false
end

local summary_order = { "Working", "Waiting", "Idle", "Done", "Loading", "Compacting", "Stopping", "Error", "Stopped", "Unknown", "Unstarted" }
local summary_status = { Retrying = "Working", Busy = "Working", Starting = "Loading", Unresponsive = "Unknown", Disconnected = "Unknown" }

function M.group_summary(node)
	local counts, parts = {}, {}
	for _, entry in ipairs(node.entries) do
		local status = summary_status[entry.status] or entry.status
		counts[status] = (counts[status] or 0) + 1
	end
	for _, status in ipairs(summary_order) do
		if counts[status] then table.insert(parts, icons.get(status).icon .. " " .. counts[status]) end
	end
	return parts
end

function M.group_label(node, compact)
	local label = " " .. ((node.collapsed or #node.entries == 0) and "▸ " or "▾ ") .. node.name
	if #node.entries == 0 then return label .. " (empty)" end
	label = label .. " (" .. #node.entries .. ")"
	if node.collapsed and not compact then label = label .. " · " .. table.concat(M.group_summary(node), " · ") end
	return label
end

function M.session_prefix(node)
	local pin = icons.pin(node.entry.pinned) .. " "
	local arrow = node.running > 0 and (node.expanded and "▾ " or "▸ ") or "  "
	return pin .. arrow
end

function M.command_suffix(entry)
	local suffix = ""
	local commands, unresolved = tonumber(entry.running_commands) or 0, tonumber(entry.unresolved_commands) or 0
	if commands > 0 then suffix = suffix .. " · commands " .. commands end
	if unresolved > 0 then suffix = suffix .. " · unresolved commands " .. unresolved end
	return suffix
end

function M.session_suffix(node)
	local suffix = node.running > 0 and not node.expanded and (" · " .. icons.subagent_icon .. " " .. node.running) or ""
	return suffix .. M.command_suffix(node.entry)
end

-- Assignment and review state, without repeating the session status.
function M.worker_state(run)
	for _, request in ipairs(type(run.pendingRequests) == "table" and run.pendingRequests or {}) do
		if request.kind == "permission" then return "Waiting for approval" end
	end
	local outcome = type(run.assignment) == "table" and run.assignment.outcome or nil
	local states = { completed = "Done", blocked = "Blocked", incomplete = "Incomplete", interrupted = "Interrupted" }
	local parts = {}
	if states[outcome] then table.insert(parts, states[outcome])
	elseif outcome == "pending" and run.execution == "idle" then table.insert(parts, "No report yet") end
	local code_states = {
		pending = "pending", applied = "integrated", none = "no changes",
		needs_parent = "needs attention", failed = "integration failed",
	}
	local code = code_states[run.integration]
	if run.readyForReview and (not code or run.integration == "pending") then code = "ready for review" end
	if not code and run.writerOwned then code = "unresolved" end
	if code then table.insert(parts, "code: " .. code) end
	return table.concat(parts, " · ")
end

-- Two rows like a session, nested under the orchestrator: title and slug, then
-- access mode, status, assignment state, directory and model. Each row is
-- { text, spans } where spans are { first, last, group } byte ranges.
function M.worker_rows(node, opts)
	local run = node.run
	local access = opts.access(run.accessMode)
	local guide = "    │ "
	local title = M.text(run.title) ~= "" and M.text(run.title) or M.text(run.slug)
	local slug = M.text(run.slug)
	local first = guide .. title
	local first_spans = { { 0, #guide, "PiTeamGuide" }, { #guide, #first, "PiOverviewTitle" } }
	if slug ~= "" and slug ~= title then
		local start = #first + 2
		first = first .. "  " .. slug
		table.insert(first_spans, { start, #first, run.color or "PiSubagent" })
	end
	local status = M.text(run.session_status) ~= "" and M.text(run.session_status) or "Stopped"
	local values = { status }
	local state = M.worker_state(run)
	if state ~= "" then table.insert(values, state) end
	for _, value in ipairs(opts.details or {}) do
		local detail = value(run)
		if detail and detail ~= "" then table.insert(values, detail) end
	end
	local lead = guide .. "  " .. (access.text ~= "" and access.text or " ") .. "  "
	local second = lead .. table.concat(values, " · ")
	local second_spans = { { 0, #guide, "PiTeamGuide" }, { #lead, #second, "PiOverviewMetadata" },
		{ #lead, #lead + #status, icons.highlight(status) } }
	if access.text ~= "" then table.insert(second_spans, { #guide + 2, #guide + 2 + #access.text, access.highlight }) end
	if opts.width then
		first = opts.truncate(first, opts.width)
		second = opts.truncate(second, opts.width)
	end
	return { { first, first_spans }, { second, second_spans } }
end

local function group_input(prompt, default, callback, report)
	vim.ui.input({ prompt = prompt, default = default }, function(name)
		if not name then return end
		if name:find("%c") then return report(nil, "Group names cannot contain control characters") end
		name = vim.trim(name)
		if name == "" or #name > 128 or name == "Ungrouped" then
			return report(nil, "Group name must be nonempty, at most 128 bytes, and not 'Ungrouped'")
		end
		callback(name)
	end)
end

local function confirm(prompt, callback)
	vim.ui.select({ "Yes", "No" }, { prompt = prompt, pi_select_layout = "compact" }, function(choice)
		if choice == "Yes" then callback() end
	end)
end

function M.assign_group(entry, report)
	local function assign(group)
		report(hosts.organize({ action = "assign", group = group }, entry))
	end
	local function create()
		group_input("New group: ", nil, function(group)
			if entry then
				local host = hosts.find(entry.host_id)
				if not host or not host.connected then return report(nil, "Host disconnected; session was not assigned") end
			end
			local ok, err = hosts.organize({ action = "add", group = group })
			if not ok or not entry then report(ok, err) else assign(group) end
		end, report)
	end
	if not entry then return create() end
	if not entry.session_id then return report(nil, "Wait for the session to be created first") end
	local host = hosts.find(entry.host_id)
	if not host or not host.connected then return report(nil, "Host disconnected; cached sessions cannot be changed") end
	local entries, err = runtime.list()
	if not entries then return report(nil, err) end
	local sections
	sections, err = organization.sections(entries, hosts.group_counts())
	if not sections then return report(nil, err) end
	local group = entry.group or "Ungrouped"
	local choices = { { name = "Ungrouped" } }
	for _, section in ipairs(sections) do
		if section.name ~= "Ungrouped" then table.insert(choices, { name = section.name }) end
	end
	table.insert(choices, { name = "+ New group…", create = true })
	vim.ui.select(choices, {
		prompt = "Assign session to group",
		format_item = function(choice) return choice.name .. (not choice.create and choice.name == group and " (current)" or "") end,
		pi_select_layout = "compact",
	}, function(choice)
		if not choice then return end
		if choice.create then create() else assign(choice.name == "Ungrouped" and vim.NIL or choice.name) end
	end)
end

function M.new()
	local list = {}
	local collapsed, expanded = {}, {}
	local host_filter, sections

	function list.build(entries, query, reveal)
		local err
		sections, err = organization.sections(entries, hosts.group_counts())
		if not sections then return nil, err end
		local nodes = {}
		query = (query or ""):lower()
		for _, section in ipairs(sections) do
			local matching = {}
			for _, entry in ipairs(section.entries) do
				local searchable = table.concat({
					M.text(entry.title), M.text(entry.project), M.text(entry.directory),
					M.text(entry.cwd), M.text(entry.workspace_id), M.text(entry.status), M.text(entry.host_name), M.text(entry.host_id), section.name,
				}, " "):lower()
				if (not host_filter or host_filter == entry.host_id) and (query == "" or searchable:find(query, 1, true)) then table.insert(matching, entry) end
				if reveal and (entry.id == reveal.id or reveal.path and entry.path == reveal.path) then
					collapsed[section.name] = false
				end
			end
			if query == "" or #matching > 0 then
				local group = {
					kind = "group", key = "group:" .. section.name, id = section.name, name = section.name,
					entries = matching, collapsed = collapsed[section.name] == true,
				}
				table.insert(nodes, group)
				if not group.collapsed then
					for _, entry in ipairs(matching) do
						local running = {}
						-- Old publishers provide only the count; current ones also provide rows.
						for _, run in ipairs(type(entry.subagent_runs) == "table" and entry.subagent_runs or {}) do
							if type(run) == "table" then table.insert(running, run) end
						end
						local node = {
							kind = "session", key = entry.id, entry = entry,
							group = section.name, neighbors = matching,
							running = math.max(#running, tonumber(entry.subagents) or 0),
							expanded = #running > 0 and expanded[entry.id] == true,
						}
						table.insert(nodes, node)
						if node.expanded then
							for _, run in ipairs(running) do table.insert(nodes, { kind = "subagent", key = entry.id .. "/" .. run.runId, entry = entry, run = run, group = section.name }) end
						end
					end
				end
			end
		end
		return nodes, entries
	end

	function list.bind(map, selected, navigation, config, report, refresh)
		local function session()
			local node = selected()
			return node and node.kind == "session" and node.entry or nil
		end
		local function toggle()
			local node = selected()
			if not node then return end
			if node.kind == "group" then
				if #node.entries == 0 then return end
				collapsed[node.id] = not node.collapsed
			elseif node.kind == "session" and node.running > 0 then
				expanded[node.key] = not node.expanded
			end
			refresh()
		end
		do
			map("<leader>ph", function() require("pi-integration.service-hosts").picker() end, "Hosts: add/connect/disconnect/edit/forget")
			map("H", function()
				local choices, seen = { { name = "All hosts" } }, {}
				local entries, err = runtime.list()
				if not entries then return report(nil, err) end
				for _, entry in ipairs(entries) do
					if entry.host_id and not seen[entry.host_id] then
						seen[entry.host_id] = true
						table.insert(choices, { id = entry.host_id, name = M.text(entry.host_name) ~= "" and M.text(entry.host_name) or "Host" })
					end
				end
				vim.ui.select(choices, { prompt = "Filter host", format_item = function(choice) return choice.name end }, function(choice)
					if choice then host_filter = choice.id; refresh() end
				end)
			end, "Filter host within groups")
		end
		map("j", function() navigation.move(vim.v.count1) end, "Next group or session")
		map("k", function() navigation.move(-vim.v.count1) end, "Previous group or session")
		map("<Down>", function() navigation.move(vim.v.count1) end, "Next group or session")
		map("<Up>", function() navigation.move(-vim.v.count1) end, "Previous group or session")
		map("<C-n>", function() navigation.move(vim.v.count1) end, "Next group or session")
		map("<C-p>", function() navigation.move(-vim.v.count1) end, "Previous group or session")
		map("<Tab>", toggle, "Expand/collapse group or subagents")
		map("b", function()
			local node = selected()
			if node and node.entry then require("pi-integration.team").from_list(node.entry, node.run) end
		end, "Team board")
		map("<CR>", function()
			local node = selected()
			if node and node.run then return report(runtime.open({ host_id = node.entry.host_id, session_id = node.run.runId })) end
			if node and node.kind == "group" then return toggle() end
			local entry = session()
			if not entry then return end
			report(runtime.open(entry))
		end, "Focus/reopen session or toggle group")
		map("p", function()
			local entry = session()
			if entry then report(hosts.organize({ action = "pin", pinned = not entry.pinned }, entry)) end
		end, "Toggle session pin")
		for key, delta in pairs({ J = 1, K = -1 }) do
			map(key, function()
				local node = selected()
				if node and sections then report(organization.move(node, sections, delta * vim.v.count1)) end
			end, delta == 1 and "Move group/session down" or "Move group/session up")
		end
		map("<leader>ga", function()
			M.assign_group(session(), report)
		end, "Assign session to group / create group")
		map("<leader>gc", function()
			local node = selected()
			require("pi-integration.group-colors").pick(node and (node.kind == "group" and node.id or node.group), report)
		end, "Change group color")
		map("<leader>gr", function()
			local node = selected()
			local group = node and (node.kind == "group" and node.id or node.group)
			if not group then return end
			if group == "Ungrouped" then return report(nil, "Ungrouped cannot be renamed") end
			group_input("Rename group: ", group, function(name)
				if name == group then return end
				local entries, err = runtime.list()
				if not entries then return report(nil, err) end
				local current
				current, err = organization.sections(entries, hosts.group_counts())
				if not current then return report(nil, err) end
				local function rename()
					local ok, failure = hosts.organize({ action = "rename", from = group, to = name }, nil, function()
						if collapsed[group] ~= nil then collapsed[name] = collapsed[group] end
						report(organization.rename(group, name, current))
					end)
					if not ok then report(nil, failure) end
				end
				for _, section in ipairs(current) do
					if section.name == name then return confirm("Merge '" .. group .. "' into '" .. name .. "' on connected hosts?", rename) end
				end
				rename()
			end, report)
		end, "Rename selected group or session's group")
		if config.role == "overview" then
			map("<Esc><Esc>", function()
				local entry = session()
				if entry then report(runtime.control(entry, "interrupt")) end
			end, "Interrupt current turn (keep session running)")
		end
		map("dd", function()
			local node = selected()
			if not node then return end
			if node.kind == "group" then
				if node.id == "Ungrouped" then return report(nil, "Ungrouped cannot be deleted") end
				local count = hosts.group_counts()[node.id] or 0
				confirm("Delete '" .. node.id .. "' on connected hosts and move " .. count .. " sessions to Ungrouped?", function()
					report(hosts.organize({ action = "delete", group = node.id }))
				end)
				return
			end
			local entry = session()
			if not entry then return end
			report(runtime.kill(entry))
		end, "Stop session and close controller / delete group (keep sessions)")
	end

	return list
end

return M
