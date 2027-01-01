local help = require("ubipi.help")
local runtime = require("ubipi.runtime")
local hosts = require("ubipi.service-hosts")
local mux = require("ubipi.mux")
local thread_list = require("ubipi.thread-list")
local list_cursor = require("ubipi.list-cursor")
local icons = require("ubipi.status-icons")
local statusline = require("ubipi.statusline")
local local_activity = require("ubipi.local-activity")
local project_colors = require("ubipi.project-colors")
local project_layout = require("ubipi.project-layout")
local thread_navigation = require("ubipi.thread-navigation")
local M = {}
local ns = vim.api.nvim_create_namespace("ubipi-overview")
local selection_ns = vim.api.nvim_create_namespace("ubipi-overview-selection")

local function text(value)
	return type(value) == "string" and value:gsub("[%c]", " ") or ""
end

local function column(value, width)
	if width <= 0 then return "" end
	value = text(value)
	if vim.fn.strdisplaywidth(value) > width then
		while vim.fn.strdisplaywidth(value) > width - 1 do
			value = vim.fn.strcharpart(value, 0, vim.fn.strchars(value) - 1)
		end
		value = value .. "…"
	end
	return value .. string.rep(" ", math.max(0, width - vim.fn.strdisplaywidth(value)))
end

local function workspace_path(entry)
	return text(entry.workspace_cwd) ~= "" and text(entry.workspace_cwd) or text(entry.cwd)
end

local function workspace_label(entry)
	local name = vim.fn.fnamemodify(workspace_path(entry), ":t")
	local hash = name:match("^task%-%d%d%d%d%-.*%-(%x%x%x%x%x%x%x%x)$")
		or name:match("^child%-%d%d%d%d%-.*%-(%x%x%x%x%x%x%x%x)$")
	return hash or entry.place and "" or "local"
end

-- Access, integration and review modes; notifications sit under the bookmark instead.
local indicator_widths = { 1, 2, 1 }

local function indicator_columns(entry)
	local cells = {}
	local spans = {}
	local byte_offset = 0
	local visible = entry.connected ~= false and entry.status ~= "Stopped"
	local indicators = statusline.status_indicators(entry)
	for index = 1, #indicator_widths do
		local indicator = indicators[index]
		if index > 1 then
			table.insert(cells, " ")
			byte_offset = byte_offset + 1
		end
		local icon = visible and text(indicator.text) or ""
		local cell = column(icon, indicator_widths[index])
		table.insert(cells, cell)
		if icon ~= "" then
			table.insert(spans, {
				start_col = byte_offset,
				end_col = byte_offset + #icon,
				highlight = indicator.highlight,
			})
		end
		byte_offset = byte_offset + #cell
	end
	return table.concat(cells), spans
end

local function access_indicator(mode)
	return statusline.status_indicators({ access_mode = mode })[1]
end

local function controller_label(entry)
	if entry.connected == false then return "-" end
	local label = type(entry.controller) == "table" and text(entry.controller.label) or ""
	if label == "neovim@" .. vim.fn.hostname() then return "neovim@localhost" end
	return label ~= "" and label or "-"
end

local function metadata(entry)
	local host = text(entry.location) ~= "" and text(entry.location) or text(entry.host_name)
	return {
		status = text(entry.status),
		directory = text(hosts.directory_name(entry)),
		workspace = workspace_label(entry),
		host = host .. (entry.connected == false and " (unreachable)" or ""),
		controller = controller_label(entry),
		model = thread_list.model_name(entry.model),
		branches = entry.branches and #entry.branches > 0 and "branch: " .. table.concat(thread_list.branch_labels(entry), ", ") or nil,
	}
end

local function metadata_line(values)
	local parts = { values.status, values.directory .. (values.workspace ~= "" and "@" .. values.workspace or "") }
	if values.model then table.insert(parts, values.model) end
	vim.list_extend(parts, { "host: " .. values.host, "controller: " .. values.controller, values.branches })
	return table.concat(parts, " · ")
end

local function set_lines(buf, lines)
	if not vim.deep_equal(vim.api.nvim_buf_get_lines(buf, 0, -1, false), lines) then
		vim.bo[buf].modifiable = true
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
		vim.bo[buf].modifiable = false
	end
end

local function scratch(name)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.api.nvim_buf_set_name(buf, name)
	vim.bo[buf].bufhidden = "hide"
	vim.bo[buf].filetype = "ubipi-overview"
	vim.bo[buf].modifiable = false
	return buf
end

local hints = { " 󰕮", "Enter open", "Tab expand", "j/k move", "<leader>? keys", "/ filter" }

local function window_options(win, statusline)
	for name, value in pairs({ number = false, relativenumber = false, signcolumn = "no", wrap = false, spell = false, fillchars = "stl: ,stlnc: ", statusline = statusline }) do
		vim.api.nvim_set_option_value(name, value, { win = win })
	end
end

function M.open(config)
	local registered, registration_error = runtime.start_overview()
	if not registered then
		require("ubipi.logs").notify(registration_error, vim.log.levels.WARN, { title = "ubipi overview" })
	end
	local list_buf = scratch("ubipi://overview")
	local list_win = vim.api.nvim_get_current_win()
	vim.api.nvim_win_set_buf(list_win, list_buf)
	window_options(list_win, "%#Normal#%=")
	local update_footer, close_footer = statusline.overview_footer(list_win, list_buf, hints)
	vim.wo[list_win].cursorline = true
	vim.wo[list_win].cursorlineopt = "line"
	list_cursor.attach(list_buf)
	thread_list.disable_selection(list_buf)

	local list = thread_list.new()
	local rows = {}
	local navigation = thread_navigation.new(list_win)
	local query = ""
	local updating = false
	local closed = false
	local refreshing = false
	local select_last_focused = true
	local focus_autocmd, resize_autocmd
	local timer = vim.uv.new_timer()
	local activity_timer = vim.uv.new_timer()
	local busy = false
	local function update_activity()
		if closed then return end
		local visible = vim.api.nvim_win_is_valid(list_win) and vim.api.nvim_win_get_buf(list_win) == list_buf
		local label = visible and local_activity.current() or nil
		update_footer(label)
		if registered and (label ~= nil) ~= busy then
			busy = label ~= nil
			mux.set_overview_busy(busy)
		end
	end
	local function selected()
		if vim.api.nvim_win_is_valid(list_win) then
			return rows[vim.api.nvim_win_get_cursor(list_win)[1]]
		end
	end
	local function highlight_selection()
		vim.api.nvim_buf_clear_namespace(list_buf, selection_ns, 0, -1)
		local row = vim.api.nvim_win_get_cursor(list_win)[1]
		local node = rows[row]
		if not node or node.kind ~= "thread" and node.kind ~= "subagent" then return end
		if rows[row - 1] == node then row = row - 1 end
		for line = row, row + 1 do
			vim.api.nvim_buf_set_extmark(list_buf, selection_ns, line - 1, 0, {
				end_row = line, end_col = 0, hl_group = "CursorLine", hl_eol = true, priority = 200,
			})
		end
	end
	local function render(instances, err)
		if closed or not vim.api.nvim_win_is_valid(list_win) or vim.api.nvim_win_get_buf(list_win) ~= list_buf then return end
		local previous = selected()
		local view = vim.api.nvim_win_call(list_win, vim.fn.winsaveview)
		local focus_target = select_last_focused and runtime.last_focused(instances or {}) or nil
		local nodes, entries
		if instances then nodes, entries = list.build(instances, query, focus_target) end
		-- Keep the last successful list on backend or persistence failures.
		if not nodes then
			require("ubipi.logs").notify("Could not refresh threads: " .. text(entries or err), vim.log.levels.WARN, { key = "overview-refresh", title = "ubipi overview" })
			return
		end
		-- Compact empty projects above the trailing threads without a project.
		local ordered_nodes, empty_projects = {}, {}
		local unassigned_start
		for index, node in ipairs(nodes) do
			if node.kind == "project" and node.id == project_layout.NONE then
				unassigned_start = index
				break
			end
			local destination = node.kind == "project" and thread_list.empty(node) and empty_projects or ordered_nodes
			table.insert(destination, node)
		end
		vim.list_extend(ordered_nodes, empty_projects)
		if unassigned_start then vim.list_extend(ordered_nodes, nodes, unassigned_start) end
		nodes = ordered_nodes
		select_last_focused = false
		rows = {}
		local starts, highlights, stripes = {}, {}, {}
		local active, pinned_count = 0, 0
		for _, entry in ipairs(entries) do
			if thread_list.active(entry) then active = active + 1 end
			if entry.pinned then pinned_count = pinned_count + 1 end
		end
		local lines = {
			" ubipi threads · " .. active .. " active · " .. pinned_count .. " pinned",
			query == "" and "" or (" Filter: " .. query),
			"",
		}
		local function highlight(row, first, last, group)
			table.insert(highlights, { row = row - 1, first = first, last = last, group = group })
		end
		highlight(1, 0, #lines[1], "Title")
		local cursor, nearest_row, focused_row
		local previous_empty = false
		for _, node in ipairs(nodes) do
			local empty_project = node.kind == "project" and node.id ~= project_layout.NONE and thread_list.empty(node)
			if node.kind == "project" and #starts > 0 and not (empty_project and previous_empty) then table.insert(lines, "") end
			previous_empty = empty_project
			local row = #lines + 1
			if node.kind == "project" then
				local label, status = thread_list.project_label(node)
				table.insert(lines, label)
				highlight(row, 0, #label, project_colors.highlight(node.color, true))
				if status then highlight(row, status[1], status[2], status[3]) end
			elseif node.kind == "start" or node.kind == "problems" then
				local text_row, hl = thread_list.notice_row(node)
				table.insert(lines, text_row)
				highlight(row, 0, #text_row, hl)
				table.insert(stripes, { row = row - 1, color = node.color })
			elseif node.kind == "subagent" then
				local subagent_rows = thread_list.subagent_rows(node, { access = access_indicator, details = {
					function(run)
						local workspace = workspace_label({ cwd = run.cwd, place = node.entry.place })
						return text(hosts.directory_name(node.entry)) .. (workspace ~= "" and "@" .. workspace or "")
					end,
					function(run) return thread_list.model_name(run.selectedModel) end,
				} })
				for offset, subagent_row in ipairs(subagent_rows) do
					table.insert(lines, subagent_row[1])
					for _, span in ipairs(subagent_row[2]) do highlight(row + offset - 1, span[1], span[2], span[3]) end
					table.insert(stripes, { row = row + offset - 2, color = node.color })
					rows[row + offset - 1] = node
				end
			else
				local entry = node.entry
				local prefix = " " .. thread_list.thread_prefix(node)
				local suffix = (node.running > 0 and (" · " .. icons.subagent_icon .. " " .. node.running) or "") .. thread_list.command_suffix(entry)
				table.insert(lines, prefix .. text(entry.title) .. suffix)
				local pin_icon, pin_hl = icons.pin(entry.pinned)
				highlight(row, 1, 1 + #pin_icon, pin_hl)
				highlight(row, #prefix, #lines[row] - #suffix, entry.is_new_thread and "UbipiOverviewNewThread" or "UbipiOverviewTitle")
				if suffix ~= "" then highlight(row, #lines[row] - #suffix, #lines[row], "UbipiSubagent") end
				local values = metadata(entry)
				local indicators, spans = indicator_columns(entry)
				local lead, bell_hl, bell_bytes = icons.notification_lead(entry)
				local metadata_prefix = lead .. indicators .. "  "
				local metadata_text = metadata_prefix .. metadata_line(values)
				table.insert(lines, metadata_text)
				table.insert(stripes, { row = row - 1, color = node.color })
				table.insert(stripes, { row = row, color = node.color })
				highlight(row + 1, #metadata_prefix, #metadata_prefix + #values.status, icons.highlight(entry.status))
				local workspace_start = #metadata_prefix + #values.status + #" · " + #values.directory + (values.workspace ~= "" and #"@" or 0)
				local workspace_end = workspace_start + #values.workspace
				highlight(row + 1, #metadata_prefix + #values.status, workspace_start, "UbipiOverviewMetadata")
				highlight(row + 1, workspace_start, workspace_end, values.workspace == "local" and "UbipiWorkspaceLocal" or "UbipiWorkspaceActive")
				highlight(row + 1, workspace_end, #metadata_text, "UbipiOverviewMetadata")
				for _, span in ipairs(spans) do
					highlight(row + 1, #lead + span.start_col, #lead + span.end_col, span.highlight)
				end
				if bell_hl then highlight(row + 1, 1, 1 + bell_bytes, bell_hl) end
				rows[row + 1] = node
				if focus_target and entry.id == focus_target.id then focused_row = row end
			end
			rows[row] = node
			table.insert(starts, row)
			if not nearest_row or math.abs(row - view.lnum) < math.abs(nearest_row - view.lnum) then nearest_row = row end
			if thread_list.same(previous, node) then cursor = row end
		end
		cursor = focused_row or cursor
		if #starts == 0 then
			table.insert(lines, " No matching threads. Press <leader>un to start one.")
		end
		cursor = cursor or nearest_row or math.max(1, math.min(view.lnum, #lines))
		updating = true
		set_lines(list_buf, lines)
		vim.api.nvim_buf_clear_namespace(list_buf, ns, 0, -1)
		for _, hl in ipairs(highlights) do
			vim.api.nvim_buf_set_extmark(list_buf, ns, hl.row, hl.first, { end_col = hl.last, hl_group = hl.group })
		end
		for _, stripe in ipairs(stripes) do project_colors.stripe(list_buf, ns, stripe.row, stripe.color) end
		-- Preserve ordinary scrolling; only reveal selection if its row moved.
		local height = vim.api.nvim_win_get_height(list_win)
		if cursor < view.topline then
			view.topline = cursor
		elseif cursor >= view.topline + height then
			view.topline = cursor - height + 1
		end
		view.lnum, view.col = cursor, 0
		vim.api.nvim_win_call(list_win, function() vim.fn.winrestview(view) end)
		navigation.set_rows(starts)
		highlight_selection()
		updating = false
	end
	local function refresh(foreground)
		if closed or not vim.api.nvim_win_is_valid(list_win) or vim.api.nvim_win_get_buf(list_win) ~= list_buf then return end
		if foreground == true then local_activity.set("overview-refresh", "loading threads") end
		if refreshing then return end
		refreshing = true
		hosts.list_async(function(instances, err)
			refreshing = false
			local_activity.set("overview-refresh", nil)
			-- Selection and viewport are read by render after the query returns,
			-- preserving navigation performed while the subprocess was running.
			render(instances, err)
		end)
	end
	local function report(result, err)
		if not result then
			require("ubipi.logs").notify(err or "Thread operation failed", vim.log.levels.WARN, { title = "ubipi overview" })
		end
		refresh()
	end
	local mapping_specs = {}
	local help_state = {}
	local function map(key, callback, description)
		table.insert(mapping_specs, { lhs = key, desc = description })
		vim.keymap.set("n", key, callback, { buffer = list_buf, desc = description, silent = true })
		if key == "<CR>" then
			mux.register_enter(list_buf, callback)
		end
	end
	local function require_selected()
		local entry = selected()
		if not entry or entry.kind ~= "thread" then
			require("ubipi.logs").notify("Select a thread first", vim.log.levels.WARN, { title = "ubipi overview" })
			return nil
		end
		return entry.entry
	end
	local function control_selected(action, argument)
		local entry = require_selected()
		if entry then
			report(hosts.manage(entry, action, argument))
		end
	end
	local function pick_mode(values, prompt, action)
		local entry = require_selected()
		if not entry then
			return
		end
		vim.ui.select(values, { prompt = prompt, ubipi_select_layout = "compact" }, function(choice)
			if choice then
				report(hosts.manage(entry, action, choice))
			end
		end)
	end

	list.bind(map, selected, navigation, config, report, refresh)
	map("/", function()
		vim.ui.input({ prompt = "Filter threads: ", default = query }, function(value)
			if value then
				query = text(value)
				refresh()
			end
		end)
	end, "Filter threads")
	map("c", function()
		query = ""
		refresh()
	end, "Clear filter")
	map("r", function() refresh(true) end, "Refresh overview")
	map("<leader>ur", function() require("ubipi").restart_frontend() end, "Restart frontend")
	map("<leader>uu", "<cmd>UbipiUpdate<cr>", "Update ubipi on enabled hosts")
	vim.api.nvim_buf_create_user_command(list_buf, "UbipiConfig", function()
		require("ubipi.config-editor").open({ title = "ubipi settings", schema = "ubipi",
			path = require("ubipi.frontend-store").path("config", "config") })
	end, { desc = "Edit local ubipi settings" })
	map("<leader>uC", "<cmd>UbipiConfig<cr>", "Edit local ubipi settings (:UbipiConfig)")
	for _, preset in ipairs(require("ubipi.keymaps").mode_presets) do
		map(preset.lhs, function()
			control_selected(preset.action, preset)
		end, preset.desc)
	end
	map("<leader>a", function()
		control_selected("cycle_access_mode")
	end, "Cycle selected thread access mode")
	map("<leader>A", function()
		pick_mode(config.access_modes or {}, "ubipi access mode", "set_access_mode")
	end, "Pick selected thread access mode")
	map("<leader>i", function()
		control_selected("cycle_integration_mode")
	end, "Cycle selected thread integration mode")
	map("<leader>I", function()
		pick_mode(config.integration_modes or {}, "ubipi integration mode", "set_integration_mode")
	end, "Pick selected thread integration mode")
	map("<leader>v", function()
		control_selected("cycle_review_mode")
	end, "Cycle selected thread review mode")
	map("<leader>V", function()
		pick_mode(config.review_modes or {}, "ubipi review mode", "set_review_mode")
	end, "Pick selected thread review mode")
	map("<leader>n", function()
		control_selected("toggle_notifications")
	end, "Toggle selected thread notifications")
	map("<leader>s", function() require("ubipi.service-hosts").history_picker() end, "Pick thread")
	map("<leader>ps", function()
		local node = selected()
		if not node then
			require("ubipi.logs").notify("Select a project or thread first", vim.log.levels.WARN, { title = "ubipi overview" })
			return
		end
		hosts.history_picker(nil, { all_hosts = true, project_id = node.section })
	end, "Search project threads (including stopped)")
	map("<leader>pd", function()
		local node = selected()
		local project = hosts.project(node and node.section)
		if not project then
			require("ubipi.logs").notify("Select a project first", vim.log.levels.WARN, { title = "ubipi overview" })
			return
		end
		hosts.measure_storage(project)
	end, "Measure project storage")
	vim.api.nvim_buf_create_user_command(list_buf, "UbipiNew", function()
		local node = selected()
		hosts.new_thread(node and node.section)
	end, {})
	map("<leader>?", function()
		local lines = { "# 󰕮 Help", "", "## Keys", "" }
		for _, spec in ipairs(mapping_specs) do
			table.insert(lines, "- `" .. spec.lhs .. "` " .. spec.desc .. ".")
		end
		vim.list_extend(lines, { "- `q` or `<Esc>` close this help." })
		help.toggle_window(help_state, {
			name = "ubipi://overview-help",
			title = "󰕮 Help",
			lines = lines,
		})
	end, "ubipi overview help")

	local which_key_specs = {}
	for _, spec in ipairs(mapping_specs) do
		table.insert(which_key_specs, { spec.lhs, buffer = list_buf, desc = spec.desc })
	end
	require("which-key").add(which_key_specs)
	vim.api.nvim_create_autocmd("CursorMoved", {
		buffer = list_buf,
		callback = function()
			if not updating then
				local row = vim.api.nvim_win_get_cursor(list_win)[1]
				if rows[row] and rows[row] == rows[row - 1] then
					vim.api.nvim_win_set_cursor(list_win, { row - 1, 0 })
				end
				navigation.snap()
				highlight_selection()
			end
		end,
	})
	local function stop(leaving)
		if closed then return end
		closed = true
		vim.api.nvim_del_autocmd(focus_autocmd)
		vim.api.nvim_del_autocmd(resize_autocmd)
		timer:stop(); timer:close()
		activity_timer:stop(); activity_timer:close()
		if not leaving then
			vim.schedule(close_footer)
			if busy then mux.set_overview_busy(false) end
		end
	end
	focus_autocmd = vim.api.nvim_create_autocmd("FocusGained", {
		callback = function()
			select_last_focused = true
			refresh()
		end,
	})
	resize_autocmd = vim.api.nvim_create_autocmd("WinResized", { callback = refresh })
	-- The footer is a real split; don't let it keep the editor open on :quit.
	vim.api.nvim_create_autocmd("QuitPre", { buffer = list_buf, callback = close_footer })
	vim.api.nvim_create_autocmd("BufWipeout", { buffer = list_buf, once = true, callback = function() stop(false) end })
	vim.api.nvim_create_autocmd("VimLeavePre", { once = true, callback = function() stop(true) end })
	update_activity()
	refresh(true)
	activity_timer:start(250, 250, vim.schedule_wrap(update_activity))
	timer:start(1000, 1000, vim.schedule_wrap(refresh))
end

return M
