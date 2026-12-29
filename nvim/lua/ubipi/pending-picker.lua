local M = {}

-- One live RPC dialog is open at a time, until answered or revoked. Inline
-- dialogs own the input pane; float dialogs (picker.float) own no pane.
local active
local input_sequence = 0

function M.owns_buffer(buf)
	return active ~= nil and buf ~= nil and (active.buf == buf or active.input_buf == buf or active.question_buf == buf)
end

function M.owns_window(win)
	return active ~= nil and win ~= nil and (active.win == win or active.question_win == win)
end

function M.focus(ctx)
	local win = active and (active.float and active.buf and vim.fn.bufwinid(active.buf) or active.win)
	if win and active.ctx.state == ctx.state and vim.api.nvim_win_is_valid(win) then
		vim.api.nvim_set_current_win(win)
		return true
	end
	return false
end

local function refresh(picker)
	picker.ctx.transcript.refresh_ui()
end

local function stacked_with_transcript(win, transcript)
	return transcript and vim.api.nvim_win_is_valid(transcript)
		and vim.api.nvim_win_get_position(win)[2] == vim.api.nvim_win_get_position(transcript)[2]
		and vim.api.nvim_win_get_width(win) == vim.api.nvim_win_get_width(transcript)
end

local function question_transcript(picker)
	local transcript = picker.ctx.state.transcript_win
	if picker.restore_height and stacked_with_transcript(picker.win, transcript)
		and vim.api.nvim_win_call(picker.win, function() return vim.fn.win_getid(vim.fn.winnr("k")) end) == transcript then
		return transcript
	end
end

local function resize_question_pane(picker, transcript, height)
	local delta = height - vim.api.nvim_win_get_height(picker.win)
	if delta == 0 then return end
	-- Move just the transcript/input boundary, leaving the footer and other splits alone.
	vim.api.nvim_win_call(transcript, function() vim.fn.win_move_statusline(transcript, -delta) end)
end

local function with_question_split(picker, fn)
	local direction, splitbelow = vim.o.eadirection, vim.o.splitbelow
	local answer = vim.api.nvim_win_is_valid(picker.win) and vim.wo[picker.win]
	local fixed = answer and answer.winfixheight
	-- Keep equalalways from redistributing heights, and give the question's rows
	-- back to the answer below it rather than to the window above it.
	vim.o.eadirection, vim.o.splitbelow = "hor", false
	if answer then answer.winfixheight = false end
	local ok, result = pcall(fn)
	if answer and vim.api.nvim_win_is_valid(picker.win) then answer.winfixheight = fixed end
	vim.o.eadirection, vim.o.splitbelow = direction, splitbelow
	if not ok then error(result, 0) end
	return result
end

local function restore_input(picker)
	if picker.restored then return end
	picker.restored = true
	if not vim.api.nvim_win_is_valid(picker.win) or not vim.api.nvim_buf_is_valid(picker.input_buf) then return end
	vim.api.nvim_win_set_buf(picker.win, picker.input_buf)
	vim.wo[picker.win].winbar = picker.winbar
	vim.wo[picker.win].statuscolumn = picker.statuscolumn
	vim.wo[picker.win].statusline = picker.statusline
	if picker.side then
		picker.side.resize_input(nil)
	else
		local transcript = picker.ctx.state.transcript_win
		if picker.input then
			local above = question_transcript(picker)
			if above then resize_question_pane(picker, above, picker.height) end
		elseif picker.restore_height and stacked_with_transcript(picker.win, transcript) then
			local available = vim.api.nvim_win_get_height(picker.win) + vim.api.nvim_win_get_height(transcript)
			vim.api.nvim_win_set_height(picker.win, math.min(picker.height, math.max(1, available - vim.o.winminheight)))
		end
		picker.ctx.state.input_win = picker.win
	end
	vim.api.nvim_win_call(picker.win, function() vim.fn.winrestview(picker.view) end)
end

-- Close the open fzf picker, or only the one using `buf`.
function M.close_fzf(buf)
	local win = require("fzf-lua").win.__SELF()
	if not win or buf and win.fzf_bufnr ~= buf then return end
	-- The terminating fzf job must not close/refocus this pane a second time.
	win:set_autoclose(false)
	win:close()
end

local function close(picker)
	local focused = vim.api.nvim_get_current_win()
	if not picker.input and picker.buf then M.close_fzf(picker.buf) end
	if picker.question_win and vim.api.nvim_win_is_valid(picker.question_win) then
		with_question_split(picker, function() vim.api.nvim_win_close(picker.question_win, true) end)
	end
	if picker.question_buf and vim.api.nvim_buf_is_valid(picker.question_buf) then
		vim.api.nvim_buf_delete(picker.question_buf, { force = true })
	end
	if not picker.float then restore_input(picker) end
	if picker.input and picker.buf and vim.api.nvim_buf_is_valid(picker.buf) then
		vim.api.nvim_buf_delete(picker.buf, { force = true })
	end
	if vim.api.nvim_win_is_valid(focused) then vim.api.nvim_set_current_win(focused) end
end

local function finish(picker, choice, respond, explicit_cancel)
	if active ~= picker then return end
	active = nil
	if picker.request.expires and picker.request.expires <= vim.uv.now() then respond = false end
	-- Release ownership before closing: delayed callbacks must not answer a
	-- revoked request or close the next dialog.
	close(picker)
	local state = picker.ctx.state
	state.pending_ui_requests[picker.id] = nil
	if state.active_ui_request_id == picker.id then state.active_ui_request_id = nil end
	if respond then
		if explicit_cancel and picker.request.on_cancel then
			picker.request.on_cancel()
		elseif choice ~= nil then
			picker.on_choice(choice)
		end
	end
	refresh(picker)
end

function M.can_open(request_id)
	if active and active.request.expires and active.request.expires <= vim.uv.now() then
		finish(active, nil, false)
	end
	if not active or request_id == active.id then return true end
	active.ctx.ui.notify("Resolve the pending ubipi action first.", vim.log.levels.WARN)
	return false
end

-- Dispose only the frontend; the owner retains the pending interaction.
function M.clear(ctx)
	if active and active.ctx.state == ctx.state then finish(active, nil, false) end
end

local function open_pane(ctx, id, on_choice)
	local layout = require("ubipi.layout")
	local state = ctx.state
	local request = state.pending_ui_requests[id]
	local side = request.side and require("ubipi.side") or nil
	local win = side and side.input_window() or state.input_win
	if not side and (not win or not vim.api.nvim_win_is_valid(win) or vim.api.nvim_win_get_buf(win) ~= state.input_buf) then
		layout.open(ctx)
		win = state.input_win
	end
	local picker = {
		ctx = ctx, id = id, request = request, on_choice = on_choice, side = side,
		win = win, input_buf = vim.api.nvim_win_get_buf(win), height = vim.api.nvim_win_get_height(win),
		restore_height = not side and stacked_with_transcript(win, state.transcript_win),
		winbar = vim.wo[win].winbar, statuscolumn = vim.wo[win].statuscolumn, statusline = vim.wo[win].statusline,
		view = vim.api.nvim_win_call(win, vim.fn.winsaveview),
	}
	active = picker
	vim.api.nvim_set_current_win(win)
	if picker.request.expires then
		vim.defer_fn(function()
			finish(picker, nil, false)
		end, math.max(0, picker.request.expires - vim.uv.now()))
	end
	return picker
end

function M.select(ctx, id, items, opts, on_choice)
	if not M.can_open(id) then on_choice(nil); return end
	local picker = open_pane(ctx, id, on_choice)
	opts.ubipi_request_id = id
	opts.ubipi_on_failure = function() finish(picker, nil, true, true) end
	opts.ubipi_input_win = picker.win
	opts.ubipi_transcript_win = picker.side and picker.side.transcript_window() or ctx.state.transcript_win
	opts.ubipi_resize_input = picker.side and picker.side.resize_input or nil
	opts.on_create = function(event)
		picker.buf = event.bufnr
		local win = require("fzf-lua").win.__SELF()
		-- The user may rearrange splits while answering; do not replay fzf's old layout.
		win.on_closes.winrest = nil
		-- Keep the pane separator instead of fzf-lua's split-provider label.
		win.update_statusline = function()
			vim.wo[picker.win].statusline = picker.statusline
		end
		vim.wo[picker.win].statuscolumn = ""
		local last_escape
		vim.keymap.set("t", "<Esc>", function()
			local now = vim.uv.now()
			if last_escape and now - last_escape <= vim.o.timeoutlen then
				finish(picker, nil, true, true)
			end
			last_escape = now
		end, { buffer = picker.buf, nowait = true, desc = "Cancel pending ubipi action" })
		for _, direction in ipairs({ "h", "j", "k", "l" }) do
			vim.keymap.set("t", "<C-" .. direction .. ">", "<C-\\><C-n><C-w>" .. direction,
				{ buffer = picker.buf, desc = "Navigate windows" })
		end
		-- fzf-lua re-enters this window while closing; a queued startinsert
		-- would then apply to whichever window close() refocuses.
		vim.api.nvim_create_autocmd("BufEnter", { buffer = picker.buf, callback = function()
			if active == picker then vim.cmd("startinsert") end
		end })
	end
	opts.on_close = function() restore_input(picker) end
	local ok, err = pcall(vim.ui.select, items, opts, function(choice)
		finish(picker, choice, true, choice == nil)
	end)
	if not ok or (active == picker and not picker.buf) then
		ctx.logs.add("error", "ubipi picker failed", ok and "fzf-lua did not open a picker" or tostring(err))
		finish(picker, nil, true, true)
	end
	refresh(picker)
end

-- Confirmations for user-started commands do not block the thread, so
-- they use a regular float instead of taking over the input pane.
function M.float_select(ctx, id, items, opts, on_choice)
	if not M.can_open(id) then on_choice(nil); return end
	local picker = { ctx = ctx, id = id, request = ctx.state.pending_ui_requests[id], on_choice = on_choice, float = true }
	active = picker
	opts.ubipi_request_id = id
	-- fzf-lua skips the callback when its process is killed; cancel instead.
	opts.ubipi_on_failure = function() finish(picker, nil, true, true) end
	opts.on_create = function(event) picker.buf = event.bufnr end
	local ok, err = pcall(vim.ui.select, items, opts, function(choice)
		finish(picker, choice, true, choice == nil)
	end)
	if not ok or (active == picker and not picker.buf) then
		ctx.logs.add("error", "ubipi picker failed", ok and "fzf-lua did not open a picker" or tostring(err))
		finish(picker, nil, true, true)
	end
	refresh(picker)
end

local function on_quit(buf, callback)
	vim.api.nvim_create_autocmd("CmdlineLeave", { buffer = buf, callback = function()
		if vim.v.event.abort or vim.fn.getcmdtype() ~= ":" then return end
		local cmd = vim.trim(vim.fn.getcmdline())
		if cmd ~= "q" and cmd ~= "q!" and cmd ~= "quit" and cmd ~= "quit!" then return end
		vim.cmd("let v:event.abort = v:true")
		vim.schedule(callback)
	end })
end

local function open_question(picker, title)
	local preview = require("ubipi.preview-text")
	local rows = math.min(10, preview.rows(title, vim.api.nvim_win_get_width(picker.win)))
	local answer_min = math.max(1, vim.o.winminheight) + 1 -- Include the answer winbar.
	local wanted = rows + 1 + math.max(4, answer_min) -- The question statusline is the divider.
	local available = vim.api.nvim_win_get_height(picker.win)
	local transcript = picker.side and picker.side.transcript_window() or question_transcript(picker)
	if transcript then
		local total = available + vim.api.nvim_win_get_height(transcript)
		local height = math.min(math.floor(total * 0.5), wanted)
		if height > available then
			if picker.side then picker.side.resize_input(height)
			else resize_question_pane(picker, transcript, height) end
			available = vim.api.nvim_win_get_height(picker.win)
		end
	end
	local height = math.min(rows, available - 1 - answer_min)
	if height < math.max(1, vim.o.winminheight) then return end

	picker.question_buf = preview.create_buffer(title, nil, 0, nil, title)
	picker.question_win = with_question_split(picker, function()
		return vim.api.nvim_open_win(picker.question_buf, false, {
			split = "above", win = picker.win, height = height, style = "minimal",
		})
	end)
	local opts = vim.wo[picker.question_win]
	opts.winfixheight = true
	opts.wrap, opts.linebreak, opts.breakindent, opts.smoothscroll = true, true, true, true
	opts.number, opts.relativenumber, opts.signcolumn = false, false, "no"
	opts.foldenable, opts.foldcolumn = false, "0"
	opts.winbar, opts.statuscolumn = "", ""
	opts.winhl = "Normal:UbipiInlinePickerPreview,NormalNC:UbipiInlinePickerPreview,EndOfBuffer:UbipiInlinePickerPreview"
	opts.fillchars = "stl:─,stlnc:─,eob: ,vert: "
	opts.statusline = "%#UbipiPaneBorder#%="
	local function focus_answer()
		if active == picker then M.focus(picker.ctx) end
	end
	vim.keymap.set("n", "q", focus_answer, { buffer = picker.question_buf, desc = "Focus ubipi answer" })
	-- Like q, :q in the preview returns to the answer without cancelling it.
	on_quit(picker.question_buf, focus_answer)
end

function M.input(ctx, event, on_input)
	if not M.can_open(event.id) then on_input(nil); return end
	local picker = open_pane(ctx, event.id, on_input)
	picker.input = true
	local ok, err = pcall(function()
		input_sequence = input_sequence + 1
		picker.buf = require("ubipi.layout").create_buffer(ctx, "ubipi://answer/" .. input_sequence, "markdown", true)
		vim.api.nvim_buf_set_lines(picker.buf, 0, -1, false, vim.split(event.prefill or "", "\n", { plain = true }))
		vim.bo[picker.buf].modified = false
		vim.api.nvim_win_set_buf(picker.win, picker.buf)
		local placeholder = (event.placeholder or ""):gsub("[\r\n]+", " "):gsub("%%", "%%%%")
		vim.wo[picker.win].winbar = " " .. (placeholder ~= "" and placeholder .. " · " or "") .. "Ctrl+Enter submit · :q cancel"
		if type(event.title) == "string" and event.title ~= "" then open_question(picker, event.title) end
		vim.keymap.set({ "n", "i" }, "<C-CR>", function()
			local text = table.concat(vim.api.nvim_buf_get_lines(picker.buf, 0, -1, false), "\n")
			vim.cmd("stopinsert")
			finish(picker, text, true)
		end, { buffer = picker.buf, desc = "Submit ubipi answer" })
		-- Keep the split and restore its input buffer instead of quitting it.
		on_quit(picker.buf, function() finish(picker, nil, true, true) end)
		vim.api.nvim_create_autocmd({ "BufHidden", "BufWipeout" }, { buffer = picker.buf, once = true,
			callback = function() vim.schedule(function() finish(picker, nil, true, true) end) end })
		vim.cmd("startinsert")
	end)
	if not ok then
		ctx.logs.add("error", "ubipi input failed", tostring(err))
		finish(picker, nil, true, true)
	end
	refresh(picker)
	return picker.buf
end

return M
