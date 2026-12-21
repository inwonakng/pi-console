local markdown_render = require("pi-integration.markdown-render")
local buffer = require("pi-integration.utils.buffer")

local M = {}

function M.create_buffer(_, name, filetype, modifiable)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.api.nvim_buf_set_name(buf, name)
	vim.api.nvim_set_option_value("buftype", "nofile", { buf = buf })
	vim.api.nvim_set_option_value("bufhidden", "hide", { buf = buf })
	vim.api.nvim_set_option_value("swapfile", false, { buf = buf })
	vim.api.nvim_set_option_value("filetype", filetype, { buf = buf })
	vim.api.nvim_set_option_value("modifiable", modifiable, { buf = buf })
	return buf
end

function M.set_buffer_lines(ctx, buf, lines, modifiable)
	ctx.buffer.set_modifiable(buf, true)
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
	ctx.buffer.set_modifiable(buf, modifiable)
end

local function apply_window_padding(win)
	vim.api.nvim_set_option_value("winbar", "", { win = win })
	vim.api.nvim_set_option_value("statuscolumn", "", { win = win })
	vim.api.nvim_set_option_value("winhl", "", { win = win })
	vim.api.nvim_set_option_value("signcolumn", "yes:1", { win = win })
	vim.api.nvim_set_option_value("scrolloff", 1, { win = win })
	vim.api.nvim_set_option_value("sidescrolloff", 2, { win = win })
end

local function input_sidebar_highlight(mode)
	if mode == "full" then
		return "PiInputSidebarFull"
	elseif mode == "edit" then
		return "PiInputSidebarEdit"
	elseif mode == "ask" then
		return "PiInputSidebarAsk"
	elseif mode == "readonly" then
		return "PiInputSidebarReadonly"
	end
	return "PiInputSidebarUnknown"
end

function M.update_input_sidebar(ctx)
	local state = ctx.state
	if require("pi-integration.pending-picker").owns_window(state.input_win) then return end
	state.input_win = buffer.find_window(state.input_buf, state.input_win)
	if not state.input_win then
		return
	end
	local highlight = state.session_id and input_sidebar_highlight(state.access_mode) or "PiInputSidebarUnknown"
	for _, win in ipairs(vim.api.nvim_list_wins()) do
		if buffer.window_matches(win, state.input_buf) then
			vim.api.nvim_set_option_value("fillchars", "stl: ,stlnc: ,eob:▌,vert: ", { win = win })
			vim.api.nvim_set_option_value("statuscolumn", "%#" .. highlight .. "#▌%#SignColumn# ", { win = win })
			vim.api.nvim_set_option_value("winhl", "EndOfBuffer:" .. highlight, { win = win })
		end
	end
end

function M.apply_input_window_options(ctx, win)
	apply_window_padding(win)
	-- Keep the native statusline row above the footer, but blend it into the input.
	vim.api.nvim_set_option_value("statusline", "%#Normal#%=", { win = win })
	vim.api.nvim_set_option_value("winfixheight", true, { win = win })
	M.update_input_sidebar(ctx)
end

function M.apply_transcript_window_options(_, win)
	apply_window_padding(win)
	-- No vertical rule beside the side chat; its background already marks the edge.
	vim.api.nvim_set_option_value("fillchars", "stl:─,stlnc:─,vert: ", { win = win })
	vim.api.nvim_set_option_value("statusline", "%#PiPaneBorder#%=", { win = win })
	vim.api.nvim_set_option_value("winfixheight", false, { win = win })
	vim.api.nvim_set_option_value("scrolloff", 4, { win = win })
end

function M.ensure_transcript_buffer(ctx)
	local state = ctx.state
	if ctx.buffer.valid(state.transcript_buf) then
		return false
	end

	state.transcript_buf = M.create_buffer(ctx, "pi://transcript", "markdown", false)
	markdown_render.prepare_buffer(state.transcript_buf, { latex = true })
	return true
end

function M.ensure_input_buffer(ctx)
	local state = ctx.state
	if ctx.buffer.valid(state.input_buf) then
		return false
	end

	state.input_buf = M.create_buffer(ctx, "pi://input", "markdown", true)
	markdown_render.prepare_buffer(state.input_buf)
	return true
end

-- Main-pane actions must not replace a side chat's buffers.
local function leave_side_window(preferred, buf)
	local side = require("pi-integration.side")
	if not side.contains_window(vim.api.nvim_get_current_win()) then return end
	local main = buffer.find_window(buf, preferred)
	if main then vim.api.nvim_set_current_win(main); return end
	for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
		local config = vim.api.nvim_win_get_config(win)
		if config.focusable and config.relative == "" and not side.contains_window(win) then
			vim.api.nvim_set_current_win(win)
			return
		end
	end
end

function M.show_transcript(ctx)
	local state = ctx.state
	if require("pi-integration.pending-picker").owns_window(vim.api.nvim_get_current_win())
		and state.transcript_win and vim.api.nvim_win_is_valid(state.transcript_win) then
		vim.api.nvim_set_current_win(state.transcript_win)
		return false
	end
	leave_side_window(state.transcript_win, state.transcript_buf)
	local recreated = M.ensure_transcript_buffer(ctx)
	local win = vim.api.nvim_get_current_win()

	vim.api.nvim_win_set_buf(win, state.transcript_buf)
	state.transcript_win = win
	if state.input_win == win then
		state.input_win = nil
	end
	M.apply_transcript_window_options(ctx, win)
	ctx.session.setup_keymaps()
	ctx.transcript.refresh_ui()
	return recreated
end

function M.show_input(ctx)
	if require("pi-integration.pending-picker").focus(ctx) then return false end
	local state = ctx.state
	leave_side_window(state.input_win, state.input_buf)
	local recreated = M.ensure_input_buffer(ctx)
	local win = vim.api.nvim_get_current_win()

	vim.api.nvim_win_set_buf(win, state.input_buf)
	state.input_win = win
	if state.transcript_win == win then
		state.transcript_win = nil
	end
	M.apply_input_window_options(ctx, win)
	ctx.session.setup_keymaps()
	return recreated
end

function M.open(ctx)
	local state = ctx.state
	if state.parent_session_id then return M.show_transcript(ctx) end
	if buffer.window_matches(state.transcript_win, state.transcript_buf)
		and (buffer.window_matches(state.input_win, state.input_buf)
			or require("pi-integration.pending-picker").owns_window(state.input_win))
		and vim.api.nvim_win_get_tabpage(state.transcript_win) == vim.api.nvim_get_current_tabpage()
		and vim.api.nvim_win_get_tabpage(state.input_win) == vim.api.nvim_get_current_tabpage() then
		return false
	end

	leave_side_window()
	M.ensure_transcript_buffer(ctx)
	M.ensure_input_buffer(ctx)

	vim.api.nvim_win_set_buf(0, state.transcript_buf)
	state.transcript_win = vim.api.nvim_get_current_win()
	M.apply_transcript_window_options(ctx, state.transcript_win)
	vim.cmd("botright 6split")
	vim.api.nvim_win_set_buf(0, state.input_buf)
	state.input_win = vim.api.nvim_get_current_win()
	M.apply_input_window_options(ctx, state.input_win)

	ctx.transcript.refresh_ui()
	ctx.session.setup_keymaps()
	return true
end

function M.reset(ctx)
	local state = ctx.state
	local picker = require("pi-integration.pending-picker")
	local main
	for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
		if picker.owns_window(win) then
			ctx.ui.notify("Resolve the pending Pi action before resetting the layout.", vim.log.levels.WARN)
			return
		end
		if buffer.window_matches(win, state.transcript_buf) then
			main = win
		elseif not main and buffer.window_matches(win, state.input_buf) then
			main = win
		end
	end
	if main then
		vim.api.nvim_set_current_win(main)
	else
		M.ensure_transcript_buffer(ctx)
		vim.cmd("topleft sbuffer " .. state.transcript_buf)
	end
	vim.cmd("only")
	M.open(ctx)
end

return M
