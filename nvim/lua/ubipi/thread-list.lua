-- Organization and interaction semantics shared by the overview and sidebar.
local hosts = require("ubipi.service-hosts")
local layout = require("ubipi.project-layout")
local projects = require("ubipi.projects")
local icons = require("ubipi.status-icons")
local M = {}

function M.text(value)
	return type(value) == "string" and value:gsub("[%c]", " ") or ""
end

function M.model_name(model)
	return model and M.text(model.id) or nil
end

function M.active(entry)
	return entry.is_new_thread or entry.live
end

function M.same(left, right)
	return left ~= nil and right ~= nil and left.key == right.key
end

-- Lists are navigated by row, so selecting text in them has no meaning.
function M.disable_selection(buf)
	local keys = { "v", "V", "<C-v>", "<C-q>", "gv", "gn", "gN", "gh", "gH", "g<C-h>" }
	for _, button in ipairs({ "Left", "Middle", "Right" }) do
		for _, modifier in ipairs({ "", "S-", "C-", "M-" }) do
			for _, event in ipairs({ "Mouse", "Drag", "Release" }) do
				table.insert(keys, "<" .. modifier .. button .. event .. ">")
			end
			for clicks = 2, 4 do
				table.insert(keys, "<" .. modifier .. clicks .. "-" .. button .. "Mouse>")
			end
		end
	end
	for _, key in ipairs(keys) do
		vim.keymap.set("n", key, "<Nop>", { buffer = buf, nowait = true })
	end
end

local summary_order = { "Working", "Waiting", "Idle", "Done", "Loading", "Compacting", "Stopping", "Error", "Stopped", "Unknown", "Unstarted" }
local summary_status = { Retrying = "Working", Busy = "Working", Starting = "Loading", Unresponsive = "Unknown", Disconnected = "Unknown" }

function M.project_summary(node)
	local counts, parts = {}, {}
	for _, entry in ipairs(node.entries) do
		local status = summary_status[entry.status] or entry.status
		counts[status] = (counts[status] or 0) + 1
	end
	for _, status in ipairs(summary_order) do
		if counts[status] then table.insert(parts, icons.get(status).icon .. " " .. counts[status]) end
	end
	if #node.starts > 0 then table.insert(parts, #node.starts .. " not started") end
	local board = node.project and node.project.board
	if board and board.input > 0 then table.insert(parts, board.input .. " need input") end
	if board and board.review > 0 then table.insert(parts, board.review .. " for review") end
	return parts
end

function M.empty(node)
	return #node.entries == 0 and #node.starts == 0 and #node.problems == 0
end

-- Returns the label and the byte range and highlight of the coordinator's status in it.
function M.project_label(node, compact)
	local label = " " .. ((node.collapsed or M.empty(node)) and "▸ " or "▾ ") .. M.text(node.name)
	label = label .. (M.empty(node) and " (empty)" or " (" .. #node.entries .. ")")
	if node.project and node.project.archived then label = label .. " · archived" end
	if node.offline then label = label .. " · offline" end
	if node.collapsed and #node.problems > 0 then label = label .. " · ⚠ " .. #node.problems end
	local span
	if node.coordinator_status then
		label = label .. " · "
		local first = #label
		label = label .. icons.get(node.coordinator_status).icon .. (compact and "" or " Coordinator " .. node.coordinator_status:lower())
		span = { first, #label, icons.highlight(node.coordinator_status) }
	end
	if node.collapsed and not compact then
		local summary = M.project_summary(node)
		if #summary > 0 then label = label .. " · " .. table.concat(summary, " · ") end
	end
	return label, span
end

-- Rows below a project that are not threads: thread starts no host has accepted, and problems.
function M.notice_row(node)
	if node.kind == "problems" then
		return "   ⚠ " .. M.text(node.problems[1]) .. (#node.problems > 1 and " (+" .. #node.problems - 1 .. " more)" or ""), "DiagnosticWarn"
	end
	local start = node.start
	local label = "   " .. (start.error and "✗ " or "… ") .. M.text(start.name) .. " · "
	if start.error then return label .. "Failed on " .. M.text(start.hostAlias) .. ": " .. M.text(start.error), "DiagnosticError" end
	return label .. "Waiting " .. M.text(projects.waits_for(node.project, start)), "Comment"
end

function M.branch_labels(entry)
	local labels = {}
	for _, branch in ipairs(entry.branches or {}) do
		local repo = M.text(branch.repo):gsub("/+$", ""):gsub("%.git$", ""):match("[^/:]+$") or M.text(branch.repo)
		table.insert(labels, repo .. ":" .. M.text(branch.ref):gsub("^refs/heads/", "")
			.. (branch.deleted and " (merged, deleted)" or branch.merged and " (merged)" or ""))
	end
	return labels
end

local function workspace_path(entry)
	return M.text(entry.workspace_cwd) ~= "" and M.text(entry.workspace_cwd) or M.text(entry.cwd)
end

function M.workspace_label(entry)
	if entry.editing and #entry.editing > 0 then return table.concat(entry.editing, ", ") end
	local name = vim.fn.fnamemodify(workspace_path(entry), ":t")
	local hash = name:match("^task%-%d%d%d%d%-.*%-(%x%x%x%x%x%x%x%x)$")
		or name:match("^child%-%d%d%d%d%-.*%-(%x%x%x%x%x%x%x%x)$")
	return hash or entry.place and "" or "local"
end

local function controller_label(entry)
	if entry.connected == false then return "-" end
	local label = type(entry.controller) == "table" and M.text(entry.controller.label) or ""
	if label == "neovim@" .. vim.fn.hostname() then return "neovim@localhost" end
	return label ~= "" and label or "-"
end

function M.truncate(value, width)
	value = M.text(value)
	if vim.fn.strdisplaywidth(value) <= width then return value end
	if width <= 0 then return "" end
	local low, high = 0, vim.fn.strchars(value)
	while low < high do
		local mid = math.ceil((low + high) / 2)
		if vim.fn.strdisplaywidth(vim.fn.strcharpart(value, 0, mid)) < width then low = mid else high = mid - 1 end
	end
	return vim.fn.strcharpart(value, 0, low) .. "…"
end

-- Keep the workspace suffix intact before fitting optional fields. Fields that
-- don't fit in the summary are available under the same toggle as subagents.
function M.metadata(entry, width, compact)
	local directory = M.text(hosts.directory_name(entry))
	if compact and entry.place and entry.place.repo then
		directory = hosts.repository_name(hosts.project(entry.project_id), entry.place.repo)
	end
	local workspace = M.workspace_label(entry)
	local suffix = workspace ~= "" and "@" .. workspace or ""
	local short = M.truncate(directory, width - vim.fn.strdisplaywidth(suffix))
	local summary = short .. suffix
	local details = {}
	local function detail(key, value)
		if value ~= "" then table.insert(details, key .. ": " .. value) end
	end
	local function fit(key, value)
		if not value or value == "" then return end
		local next_text = summary .. " · " .. value
		if vim.fn.strdisplaywidth(next_text) <= width then summary = next_text else detail(key, value) end
	end
	if short ~= directory then detail("directory", directory) end
	local host = M.text(entry.location) ~= "" and M.text(entry.location) or M.text(entry.host_name)
	if entry.connected == false then host = host .. " (unreachable)" end
	fit("host", host)
	fit("model", M.model_name(entry.model))
	return summary, #short + (workspace ~= "" and 1 or 0), workspace, details
end

-- Append display lines to the parent, never separate navigation targets.
function M.append_details(lines, entry, details, width, highlight)
	for _, label in ipairs(M.branch_labels(entry)) do table.insert(details, "branch: " .. label) end
	table.insert(details, "controller: " .. controller_label(entry))
	if M.text(entry.activity) ~= "" then table.insert(details, "activity: " .. M.text(entry.activity)) end
	local guide = "    │ "
	local available = math.max(2, width - vim.fn.strdisplaywidth(guide))
	local function append(line)
		table.insert(lines, guide .. line)
		highlight(#lines, 0, #guide, "UbipiTeamGuide")
		highlight(#lines, #guide, #lines[#lines], "UbipiOverviewMetadata")
	end
	for _, value in ipairs(details) do
		local line = ""
		for _, char in ipairs(vim.fn.split(value, "\\zs")) do
			if vim.fn.strdisplaywidth(line .. char) > available then
				append(line)
				line = ""
			end
			line = line .. char
		end
		append(line)
	end
end

function M.thread_prefix(node)
	local pin = icons.pin(node.entry.pinned) .. " "
	local arrow = node.expanded and "▾ " or "▸ "
	return pin .. arrow
end

local function badge_suffix(entry)
	local suffix = ""
	if entry.managed and not entry.check then suffix = suffix .. " · managed" end
	if entry.check then suffix = suffix .. " · check" end
	if entry.check_waiting then suffix = suffix .. " · check waiting" end
	return suffix
end

function M.thread_suffix(node, width)
	local count = node.running > 0 and (" · " .. icons.subagent_icon .. " " .. node.running) or ""
	for _, part in ipairs(icons.job_counts(node.entry.running_commands, node.entry.unresolved_commands)) do
		count = count .. " · " .. part
	end
	local badges = badge_suffix(node.entry)
	-- Don't let managed/check badges crowd out the title or repository.
	if badges ~= "" and vim.fn.strdisplaywidth(count .. badges) > width / 2 then
		return count, badges:sub(#" · " + 1)
	end
	return count .. badges
end

-- `line` ends with a suffix from thread_suffix.
function M.highlight_suffix(row, line, suffix, highlight)
	if suffix == "" then return end
	local start = #line - #suffix
	highlight(row, start, #line, "UbipiSubagent")
	local first, last = suffix:find(icons.unconfirmed_job_icon .. " %d+")
	if first then highlight(row, start + first - 1, start + last, "UbipiUnconfirmedJob") end
end

-- Assignment and review state, without repeating the thread status.
function M.subagent_state(run)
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

-- Two rows like a thread, nested under the parent thread: title and slug, then
-- access mode, status, assignment state, directory and model. Each row is
-- { text, spans } where spans are { first, last, group } byte ranges.
function M.subagent_rows(node, opts)
	local run = node.run
	local access = opts.access(run.accessMode)
	local guide = "    │ "
	local title = M.text(run.title) ~= "" and M.text(run.title) or M.text(run.slug)
	local slug = M.text(run.slug)
	local first = guide .. title
	local first_spans = { { 0, #guide, "UbipiTeamGuide" }, { #guide, #first, "UbipiOverviewTitle" } }
	if slug ~= "" and slug ~= title then
		local start = #first + 2
		first = first .. "  " .. slug
		table.insert(first_spans, { start, #first, run.color or "UbipiSubagent" })
	end
	local status = M.text(run.thread_status) ~= "" and M.text(run.thread_status) or "Stopped"
	local values = { status }
	local state = M.subagent_state(run)
	if state ~= "" then table.insert(values, state) end
	for _, value in ipairs(opts.details or {}) do
		local detail = value(run)
		if detail and detail ~= "" then table.insert(values, detail) end
	end
	local lead = guide .. "  " .. (access.text ~= "" and access.text or " ") .. "  "
	local second = lead .. table.concat(values, " · ")
	local second_spans = { { 0, #guide, "UbipiTeamGuide" }, { #lead, #second, "UbipiOverviewMetadata" },
		{ #lead, #lead + #status, icons.highlight(status) } }
	if access.text ~= "" then table.insert(second_spans, { #guide + 2, #guide + 2 + #access.text, access.highlight }) end
	if opts.width then
		first = opts.truncate(first, opts.width)
		second = opts.truncate(second, opts.width)
	end
	return { { first, first_spans }, { second, second_spans } }
end

function M.new()
	local list = {}
	local collapsed, expanded = {}, {}
	local host_filter, sections

	function list.build(entries, query, reveal)
		local rows, offline = hosts.projects()
		local all, err = layout.sections(entries, rows or {})
		if not all then return nil, err end
		-- An archived project stays out of the list unless a thread of it still runs.
		sections = vim.tbl_filter(function(section)
			return not (section.project and section.project.archived) or vim.iter(section.entries):any(function(entry) return entry.live end)
		end, all)
		local nodes = {}
		query = (query or ""):lower()
		local function matches(...)
			return query == "" or table.concat({ ... }, " "):lower():find(query, 1, true) ~= nil
		end
		for _, section in ipairs(sections) do
			local project = section.project
			local entries_shown, starts, waiting = {}, {}, {}
			for _, start in ipairs(project and project.starts or {}) do
				if start.check and start.requestedBy and not start.error then waiting[start.requestedBy] = true end
				if (not host_filter or host_filter == start.hostId) and matches(M.text(start.name), M.text(start.hostAlias), section.name) then
					table.insert(starts, start)
				end
			end
			for _, entry in ipairs(section.entries) do
				if (not host_filter or host_filter == entry.host_id) and matches(M.text(entry.title), M.text(entry.cwd), M.text(hosts.directory_name(entry)), M.text(entry.status),
					M.text(entry.host_name), M.text(entry.host_id), section.name) then table.insert(entries_shown, entry) end
				if reveal and entry.id == reveal.id then collapsed[section.id] = false end
				entry.check_waiting = waiting[entry.thread_id or ""]
			end
			if #entries_shown > 0 or #starts > 0 or matches(section.name) then
				local color = project and project.color
				local node = {
					kind = "project", key = "project:" .. section.id, id = section.id, section = section.id, name = section.name,
					project = project, color = color, entries = entries_shown, starts = starts, problems = project and projects.problems(project) or {},
					offline = project ~= nil and offline, coordinator_status = project and hosts.coordinator_status(project),
					collapsed = collapsed[section.id] == true,
				}
				table.insert(nodes, node)
				if not node.collapsed then
					if #node.problems > 0 then
						table.insert(nodes, { kind = "problems", key = "problems:" .. section.id, section = section.id, color = color, project = project, problems = node.problems })
					end
					for _, start in ipairs(starts) do
						table.insert(nodes, { kind = "start", key = "start:" .. start.threadId, section = section.id, color = color, project = project, start = start })
					end
					for _, entry in ipairs(entries_shown) do
						local running = entry.subagent_runs or {}
						local row = {
							kind = "thread", key = entry.id, entry = entry,
							section = section.id, color = color, neighbors = entries_shown,
							running = #running,
							expanded = expanded[entry.id] == true,
						}
						table.insert(nodes, row)
						if row.expanded then
							for _, run in ipairs(running) do
								table.insert(nodes, { kind = "subagent", key = entry.id .. "/" .. run.runId, entry = entry, run = run, section = section.id, color = color })
							end
						end
					end
				end
			end
		end
		return nodes, entries
	end

	function list.bind(map, selected, navigation, config, report, refresh)
		local function thread()
			local node = selected()
			return node and node.kind == "thread" and node.entry or nil
		end
		local function toggle()
			local node = selected()
			if not node then return end
			if node.kind == "project" then
				if M.empty(node) then return end
				collapsed[node.id] = not node.collapsed
			elseif node.kind == "thread" then
				expanded[node.key] = not node.expanded
			end
			refresh()
		end
		do
			map("<leader>uh", function() require("ubipi.service-hosts").picker() end, "Hosts: add/connect/disconnect/edit/forget")
			map("H", function()
				local choices, seen = { { name = "All hosts" } }, {}
				local entries, err = hosts.list()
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
			end, "Filter host within projects")
		end
		map("j", function() navigation.move(vim.v.count1) end, "Next project or thread")
		map("k", function() navigation.move(-vim.v.count1) end, "Previous project or thread")
		map("<Down>", function() navigation.move(vim.v.count1) end, "Next project or thread")
		map("<Up>", function() navigation.move(-vim.v.count1) end, "Previous project or thread")
		map("<C-n>", function() navigation.move(vim.v.count1) end, "Next project or thread")
		map("<C-p>", function() navigation.move(-vim.v.count1) end, "Previous project or thread")
		map("<Tab>", toggle, "Expand/collapse project or thread details and subagents")
		map("b", function()
			local node = selected()
			if node and node.entry then require("ubipi.team").from_list(node.entry, node.run) end
		end, "Team board")
		local function open()
			local node = selected()
			if node and node.run then return report(hosts.open({ host_id = node.entry.host_id, thread_id = node.run.runId })) end
			if node and node.kind == "project" then
				if node.id == layout.NONE then return toggle() end
				return report(hosts.open_project(node.id))
			end
			if node and node.kind == "problems" then return projects.show_details(projects.label(node.project), node.problems) end
			if node and node.kind == "start" then
				return projects.show_details(M.text(node.start.name), { node.start.error or "Waiting " .. projects.waits_for(node.project, node.start) })
			end
			local entry = thread()
			if not entry then return end
			report(hosts.open(entry))
		end
		map("<CR>", open, "Open project coordinator or focus/reopen thread")
		map("<2-LeftMouse>", function()
			if navigation.select_clicked(selected) then open() end
		end, "Open the clicked row")
		map("p", function()
			local entry = thread()
			if entry then report(hosts.organize({ action = "pin", pinned = not entry.pinned }, entry)) end
		end, "Toggle thread pin")
		for key, delta in pairs({ J = 1, K = -1 }) do
			map(key, function()
				local node = selected()
				if node and sections then report(layout.move(node, sections, delta * vim.v.count1)) end
			end, delta == 1 and "Move project/thread down" or "Move project/thread up")
		end
		local function section()
			local node = selected()
			return node and node.section or nil
		end
		local function new_project_thread() hosts.new_thread(section()) end
		map("n", new_project_thread, "New thread in selected project")
		map("<leader>un", new_project_thread, "New thread in selected project on chosen host")
		local function new_like_selected()
			local entry = thread()
			if entry then report(hosts.new_like(entry)) else report(nil, "Select a thread first") end
		end
		map("N", new_like_selected, "New thread like the selected one (host, directory, project, model)")
		map("<leader>uN", new_like_selected, "New thread like the selected one (host, directory, project, model)")
		map("<leader>pA", function() projects.manage(thread(), true) end, "Assign to coordinator")
		map("<leader>pt", function() projects.manage(thread(), false) end, "Take over from coordinator")
		map("<leader>ub", function() projects.thread_board(thread()) end, "Thread board")
		map("<leader>pa", function() projects.move(thread()) end, "Move thread to a project or to none")
		local function board(messages)
			local id = section()
			if not id or id == layout.NONE then return report(nil, "Select a project first") end
			require("ubipi.project-board").open(id, messages, function(err) report(nil, err) end)
		end
		map("<leader>pb", function() board(false) end, "Project board")
		map("<leader>pB", function() board(true) end, "Project messages")
		map("<leader>pn", projects.create, "New project")
		map("<leader>pi", function() projects.edit_instructions(section()) end, "Edit project instructions")
		map("<leader>pe", function() projects.edit_settings(section()) end, "Edit project settings")
		map("<leader>pm", function() projects.read_memory(section()) end, "Read a project memory")
		map("<leader>px", function() projects.archive(section()) end, "Archive project")
		map("<leader>pu", projects.unarchive, "Unarchive a project")
		if config.role == "overview" then
			map("<Esc><Esc>", function()
				local entry = thread()
				if entry then report(hosts.manage(entry, "interrupt")) end
			end, "Interrupt current turn (keep thread running)")
		end
		map("dd", function()
			local node = selected()
			if not node then return end
			if node.kind == "start" then return projects.cancel_start(node.section, node.start) end
			if node.kind == "project" and node.id ~= layout.NONE then return report(nil, "Projects can't be deleted here; <leader>px archives one") end
			local entry = thread()
			if not entry then return end
			report(hosts.manage(entry, "kill"))
		end, "Stop thread and close controller / cancel or dismiss a thread start")
	end

	return list
end

return M
