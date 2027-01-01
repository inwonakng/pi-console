local runtime = require("ubipi.runtime")
local hosts = require("ubipi.service-hosts")
local mux = require("ubipi.mux")
local help = require("ubipi.help")
local build_info = require("ubipi.build-info")
local thread_list = require("ubipi.thread-list")
local list_cursor = require("ubipi.list-cursor")
local icons = require("ubipi.status-icons")
local project_colors = require("ubipi.project-colors")
local thread_navigation = require("ubipi.thread-navigation")
local M = {}

local function text(value)
	return type(value) == "string" and value:gsub("[%c]", " ") or ""
end

local function truncate(value, width)
	value = text(value)
	if vim.fn.strdisplaywidth(value) <= width then
		return value
	end
	while vim.fn.strdisplaywidth(value) > math.max(0, width - 1) do
		value = vim.fn.strcharpart(value, 0, vim.fn.strchars(value) - 1)
	end
	return width > 0 and (value .. "…") or ""
end

function M.render_statusline()
	local win = vim.g.statusline_winid or vim.api.nvim_get_current_win()
	return build_info.statusline(vim.api.nvim_win_get_width(win))
end

function M.open(config)
	-- This is only a viewer: do not publish a thread or register it as
	-- the persistent overview used by the thread launcher.
	local buf = vim.api.nvim_create_buf(false, true)
	local win = vim.api.nvim_get_current_win()
	vim.api.nvim_buf_set_name(buf, "ubipi://sidebar")
	vim.bo[buf].filetype = "ubipi-sidebar"
	vim.bo[buf].bufhidden = "wipe"
	vim.api.nvim_win_set_buf(win, buf)
	for option, value in pairs({ number = false, relativenumber = false, signcolumn = "no", wrap = false, spell = false, cursorline = true }) do
		vim.api.nvim_set_option_value(option, value, { win = win })
	end
	vim.wo[win].cursorlineopt = "line"
	list_cursor.attach(buf)
	thread_list.disable_selection(buf)
	vim.o.laststatus = 2
	vim.wo[win].fillchars = "stl: ,stlnc: "
	vim.wo[win].statusline = "%!v:lua.require('ubipi.sidebar').render_statusline()"
	vim.o.showtabline = 0
	vim.o.cmdheight = 0
	vim.o.showmode = false
	vim.o.ruler = false
	local ns = vim.api.nvim_create_namespace("ubipi-sidebar")
	local selection_ns = vim.api.nvim_create_namespace("ubipi-sidebar-selection")
	local list = thread_list.new()
	local rows, starts, status_icons = {}, {}, {}
	local navigation = thread_navigation.new(win)
	local updating = false
	local last_focused_at = 0
	local timer = vim.uv.new_timer()
	local animation_timer = vim.uv.new_timer()
	local closed = false
	local refreshing = false
	local query = ""
	local function selected()
		return vim.api.nvim_win_is_valid(win) and rows[vim.api.nvim_win_get_cursor(win)[1]] or nil
	end
	local function highlight_selection()
		vim.api.nvim_buf_clear_namespace(buf, selection_ns, 0, -1)
		local row = vim.api.nvim_win_get_cursor(win)[1]
		local node = rows[row]
		if not node or node.kind ~= "thread" and node.kind ~= "subagent" then return end
		for line = row, row + 1 do
			vim.api.nvim_buf_set_extmark(buf, selection_ns, line - 1, 0, {
				end_row = line, end_col = 0, hl_group = "CursorLine", hl_eol = true, priority = 200,
			})
		end
	end
	local function notify(err)
		require("ubipi.logs").notify(err or "Thread operation failed", vim.log.levels.WARN, { title = "ubipi sidebar", show = true })
	end
	local function render(instances, err)
		if closed or not vim.api.nvim_win_is_valid(win) or not vim.api.nvim_buf_is_valid(buf) then
			return
		end
		local previous = selected()
		local view = vim.api.nvim_win_call(win, vim.fn.winsaveview)
		-- Follow a new focus event, not every refresh, so manual browsing sticks.
		local latest = instances and runtime.last_focused(instances) or nil
		local reveal = latest and latest.last_focused_at > last_focused_at and latest or nil
		local nodes, entries
		if instances then nodes, entries = list.build(instances, query, reveal) end
		if not nodes then
			vim.api.nvim_buf_set_extmark(buf, ns, 0, 0, {
				id = 1, virt_lines = { { { "  " .. truncate(entries or err, vim.api.nvim_win_get_width(win) - 4), "DiagnosticError" } } },
			})
			return
		end
		if reveal then last_focused_at = latest.last_focused_at end
		local active, waiting = 0, 0
		for _, entry in ipairs(entries) do
			if thread_list.active(entry) then active = active + 1 end
			if entry.status == "Waiting" then waiting = waiting + 1 end
		end
		local width = math.max(1, vim.api.nvim_win_get_width(win) - 2)
		local lines = { " 󰕮 · " .. active .. " open", "" }
		local highlights = { { row = 0, start = 0, finish = #lines[1], group = "Title" } }
		local function highlight(row, first, last, group)
			table.insert(highlights, { row = row - 1, start = first, finish = last, group = group })
		end
		if waiting > 0 then
			local prefix = lines[1] .. " · "
			lines[1] = prefix .. icons.get("Waiting").icon .. " " .. waiting
			highlight(1, #prefix, #lines[1], icons.highlight("Waiting"))
		end
		rows, starts, status_icons = {}, {}, {}
		local stripes = {}
		local cursor, focused_row
		for _, node in ipairs(nodes) do
			if node.kind == "project" and #starts > 0 then table.insert(lines, "") end
			local row = #lines + 1
			if node.kind == "project" then
				local label, status = thread_list.project_label(node, true)
				table.insert(lines, truncate(label, width))
				highlight(row, 0, #lines[row], project_colors.highlight(node.color, true))
				if status and lines[row] == label then
					highlight(row, status[1], status[2], status[3])
					table.insert(status_icons, { row = row - 1, col = status[1], status = node.coordinator_status, icon = label:sub(status[1] + 1, status[2]) })
				end
				if node.collapsed and #node.entries + #node.starts > 0 then
					local summary = "   "
					for _, part in ipairs(thread_list.project_summary(node)) do
						local separator = summary == "   " and "" or " · "
						if vim.fn.strdisplaywidth(summary .. separator .. part) > width then
							table.insert(lines, summary)
							highlight(#lines, 0, #summary, "Comment")
							summary, separator = "   ", ""
						end
						summary = summary .. separator .. part
					end
					table.insert(lines, summary)
					highlight(#lines, 0, #summary, "Comment")
				end
			elseif node.kind == "start" or node.kind == "problems" then
				local text_row, hl = thread_list.notice_row(node)
				table.insert(lines, truncate(text_row, width))
				highlight(row, 0, #lines[row], hl)
				table.insert(stripes, { row = row - 1, color = node.color })
			elseif node.kind == "subagent" then
				local subagent_rows = thread_list.subagent_rows(node, { width = width, truncate = truncate,
					details = { function(run) return thread_list.model_name(run.selectedModel) end },
					access = function(mode) return require("ubipi.statusline").status_indicators({ access_mode = mode })[1] end })
				for offset, subagent_row in ipairs(subagent_rows) do
					table.insert(lines, subagent_row[1])
					for _, span in ipairs(subagent_row[2]) do
						if span[1] < #subagent_row[1] then highlight(row + offset - 1, span[1], math.min(span[2], #subagent_row[1]), span[3]) end
					end
					table.insert(stripes, { row = row + offset - 2, color = node.color })
				end
			else
				local entry = node.entry
				local icon = icons.get(entry.status).icon
				local icon_col = 1 + #thread_list.thread_prefix(node)
				table.insert(status_icons, { row = row - 1, col = icon_col, status = entry.status, icon = icon })
				local prefix = " " .. thread_list.thread_prefix(node) .. icon .. " "
				local pin_icon, pin_hl = icons.pin(entry.pinned)
				highlight(row, 1, 1 + #pin_icon, pin_hl)
				highlight(row, 1 + #thread_list.thread_prefix(node), #prefix - 1, icons.highlight(entry.status))
				table.insert(lines, prefix .. truncate(entry.title, width - vim.fn.strdisplaywidth(prefix)))
				local detail = (entry.host_id and text(entry.host_name) .. " · " or "") .. text(hosts.directory_name(entry))
				local model = thread_list.model_name(entry.model)
				if model then detail = detail .. " · " .. model end
				if text(entry.activity) ~= "" then detail = detail .. " · " .. text(entry.activity) end
				local suffix = thread_list.thread_suffix(node)
				-- Reserve space for the running count even when activity is long.
				local lead, bell_hl, bell_bytes = icons.notification_lead(entry)
				table.insert(lines, lead .. truncate(detail, width - 5 - vim.fn.strdisplaywidth(suffix)) .. suffix)
				highlight(row + 1, #lead, #lines[row + 1] - #suffix, "Comment")
				if bell_hl then highlight(row + 1, 1, 1 + bell_bytes, bell_hl) end
				table.insert(stripes, { row = row - 1, color = node.color })
				table.insert(stripes, { row = row, color = node.color })
				if suffix ~= "" then highlight(row + 1, #lines[row + 1] - #suffix, #lines[row + 1], "UbipiSubagent") end
				if reveal and entry.id == reveal.id then focused_row = row end
			end
			for line = row, #lines do rows[line] = node end
			table.insert(starts, row)
			if thread_list.same(previous, node) then cursor = row end
		end
		cursor = focused_row or cursor
		if #starts == 0 then table.insert(lines, " No open or pinned threads.") end
		if not cursor then
			cursor = starts[1] or 1
			for _, row in ipairs(starts) do
				if math.abs(row - view.lnum) < math.abs(cursor - view.lnum) then
					cursor = row
				end
			end
		end
		updating = true
		vim.bo[buf].modifiable = true
		if not vim.deep_equal(vim.api.nvim_buf_get_lines(buf, 0, -1, false), lines) then
			vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
		end
		vim.bo[buf].modifiable = false
		vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
		for _, hl in ipairs(highlights) do
			vim.api.nvim_buf_set_extmark(buf, ns, hl.row, hl.start, { end_col = hl.finish, hl_group = hl.group })
		end
		for _, stripe in ipairs(stripes) do project_colors.stripe(buf, ns, stripe.row, stripe.color) end
		-- Keep the viewport stable unless the selected thread moves out of view.
		local height = vim.api.nvim_win_get_height(win)
		if cursor < view.topline then
			view.topline = cursor
		elseif cursor >= view.topline + height then
			view.topline = cursor - height + 1
		end
		view.lnum, view.col = cursor, 0
		vim.api.nvim_win_call(win, function()
			vim.fn.winrestview(view)
		end)
		navigation.set_rows(starts)
		highlight_selection()
		updating = false
	end
	local function refresh()
		if closed or refreshing or not vim.api.nvim_buf_is_valid(buf) or not vim.api.nvim_win_is_valid(win) then return end
		refreshing = true
		hosts.list_async(function(instances, err)
			refreshing = false
			render(instances, err)
		end)
	end
	local mapping_specs, help_state = {}, {}
	local function map(key, action, description)
		table.insert(mapping_specs, { key, buffer = buf, desc = description })
		vim.keymap.set("n", key, action, { buffer = buf, silent = true, desc = description })
		if key == "<CR>" then
			mux.register_enter(buf, action)
		end
	end
	local function run_action(action)
		action(config.launcher, function(ok, err)
			if not ok then notify(err) end
		end)
	end
	list.bind(map, selected, navigation, config, function(result, err)
		if not result then notify(err) end
		refresh()
	end, refresh)
	map("o", function() run_action(mux.open_overview) end, "Open full overview")
	map("q", function() run_action(mux.toggle_sidebar) end, "Close sidebar")
	map("r", refresh, "Refresh summary")
	map("<leader>ur", function() require("ubipi").restart_frontend() end, "Restart frontend")
	map("/", function()
		vim.ui.input({ prompt = "Filter threads/hosts: ", default = query }, function(value) if value then query = value; refresh() end end)
	end, "Search threads/hosts")
	map("c", function() query = ""; refresh() end, "Clear search")
	map("<leader>?", function()
		local lines = { "# 󰕮 Sidebar", "", "## Keys", "" }
		for _, spec in ipairs(mapping_specs) do
			table.insert(lines, "- `" .. spec[1] .. "` " .. spec.desc .. ".")
		end
		help.toggle_window(help_state, { name = "ubipi://sidebar-help", title = "󰕮 Help", lines = lines })
	end, "ubipi sidebar help")
	require("which-key").add(mapping_specs)
	local function stop()
		if not closed then
			closed = true
			timer:stop()
			timer:close()
			animation_timer:stop()
			animation_timer:close()
		end
	end
	vim.api.nvim_create_autocmd("CursorMoved", {
		buffer = buf,
		callback = function()
			if not updating then
				navigation.snap()
				highlight_selection()
			end
		end,
	})
	vim.api.nvim_create_autocmd("BufWipeout", { buffer = buf, once = true, callback = stop })
	vim.api.nvim_create_autocmd("VimLeavePre", { once = true, callback = stop })
	vim.api.nvim_create_autocmd({ "VimResized", "ColorScheme" }, { callback = refresh })
	refresh()
	-- Keep discovery/list rebuilding at its existing cadence; animate cached rows locally.
	timer:start(500, 500, vim.schedule_wrap(refresh))
	animation_timer:start(icons.animation_interval_ms, icons.animation_interval_ms, vim.schedule_wrap(function()
		if closed or not vim.api.nvim_buf_is_valid(buf) or not vim.api.nvim_win_is_valid(win) then return end
		for _, item in ipairs(status_icons) do
			local icon = icons.get(item.status).icon
			if icon ~= item.icon then
				item.mark = vim.api.nvim_buf_set_extmark(buf, ns, item.row, item.col, {
					id = item.mark, virt_text = { { icon, icons.highlight(item.status) } }, virt_text_pos = "overlay",
				})
				item.icon = icon
			end
		end
	end))
end

return M
