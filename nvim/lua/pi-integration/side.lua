-- Paired side-conversation splits. Ownership and submissions stay in the frontend.
local floats = require("pi-integration.floats")
local buffer = require("pi-integration.utils.buffer")
local markdown = require("pi-integration.markdown-render")
local messages = require("pi-integration.messages")
local transcript = require("pi-integration.transcript")
local M = {}
local render_state, render_cache = { show_nested_tools = false }, {}
local function render_context()
	return { state = render_state, buffer = buffer,
		ui = { notify = function(...) require("pi-integration.logs").notify(...) end },
		notices = { empty_session = "Send a message to begin." },
		transcript = { metadata_lines = function() return {} end } }
end
local transcript_win, input_win, return_win, layout_state
local transcript_view, input_view, displayed_buf, displayed_input_buf, picker_height
local input_height = 5
local help_state = {}
local window_group = vim.api.nvim_create_augroup("PiSideWindows", { clear = true })
local winhl = table.concat({
	"Normal:PiSideNormal", "NormalNC:PiSideNormal", "EndOfBuffer:PiSideNormal", "SignColumn:PiSideNormal",
	"Folded:PiSideNormal", "WinBar:PiSideTitle", "WinBarNC:PiSideTitle",
}, ",")

local function valid(win) return win and vim.api.nvim_win_is_valid(win) end

local function in_current_tab(win)
	return valid(win) and vim.api.nvim_win_get_tabpage(win) == vim.api.nvim_get_current_tabpage()
end

function M.input_window() return valid(input_win) and input_win or nil end
function M.transcript_window() return valid(transcript_win) and transcript_win or nil end
function M.contains_window(win) return win ~= nil and (win == transcript_win or win == input_win) end

function M.focus()
	if not valid(transcript_win) or not valid(input_win) then return false end
	vim.api.nvim_set_current_win(input_win)
	return true
end

local function has_other_split()
	for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
		if not M.contains_window(win) and vim.api.nvim_win_get_config(win).relative == "" then return true end
	end
	return false
end

function M.set_title(title)
	if not valid(transcript_win) then return end
	local label = type(title) == "string" and title ~= "" and title:gsub("[%c]", " "):gsub("%%", "%%%%") or "Chat"
	vim.wo[transcript_win].winbar = " Side · " .. label .. " · <leader>? keys"
end

function M.adjust_input_height(amount)
	if not valid(transcript_win) or not valid(input_win) or amount == 0 then return end
	-- Resize the boundary between the two side panes, never the footer or main input.
	local min_height = math.max(1, vim.o.winminheight)
	local transcript_min = min_height + (vim.wo[transcript_win].winbar ~= "" and 1 or 0)
	local input_min = min_height + (vim.wo[input_win].winbar ~= "" and 1 or 0)
	amount = math.min(amount, math.max(0, vim.api.nvim_win_get_height(transcript_win) - transcript_min))
	amount = math.max(amount, -math.max(0, vim.api.nvim_win_get_height(input_win) - input_min))
	vim.api.nvim_win_call(transcript_win, function() vim.fn.win_move_statusline(transcript_win, -amount) end)
end

function M.resize_input(height)
	if not valid(input_win) then return end
	local current = vim.api.nvim_win_get_height(input_win)
	if height then
		picker_height = picker_height or current
		M.adjust_input_height(math.max(height, picker_height) - current)
	elseif picker_height then
		M.adjust_input_height(picker_height - current)
		picker_height = nil
	end
end

local function picker_owns_input()
	return require("pi-integration.pending-picker").owns_window(input_win)
end

local function close_pair(closing_win)
	local focus_return = M.contains_window(vim.api.nvim_get_current_win()) and in_current_tab(return_win)
	local windows = { input_win, transcript_win }
	local last_tab = #vim.api.nvim_list_tabpages() == 1 and not has_other_split()
	vim.api.nvim_clear_autocmds({ group = window_group, event = "WinClosed" })
	input_win, transcript_win, picker_height, layout_state = nil, nil, nil, nil
	local function close_windows()
		if last_tab and (valid(windows[1]) or valid(windows[2])) then
			-- The dedicated side tab can become the last tab after :tabonly.
			vim.cmd("topleft new")
			vim.wo.winhl = ""
		end
		for index = 1, 2 do
			local win = windows[index]
			floats.close_descendants(win)
			if win ~= closing_win and valid(win) then vim.api.nvim_win_close(win, true) end
		end
	end
	if closing_win then
		-- Let :q or :tabclose finish before closing the other pane.
		vim.schedule(close_windows)
	else
		close_windows()
		if focus_return then vim.api.nvim_set_current_win(return_win) end
	end
end

function M.hide(force, closing_win)
	if not force and picker_owns_input() then return false end
	if valid(input_win) and vim.api.nvim_win_get_buf(input_win) == displayed_input_buf then
		input_view = vim.api.nvim_win_call(input_win, vim.fn.winsaveview)
	end
	if valid(transcript_win) then
		transcript_view = vim.api.nvim_win_call(transcript_win, vim.fn.winsaveview)
	end
	close_pair(closing_win)
	return true
end

vim.api.nvim_create_autocmd("QuitPre", { group = window_group, callback = function()
	if M.contains_window(vim.api.nvim_get_current_win()) and picker_owns_input() then
		error("Resolve the pending Pi action first.")
	end
end })

local function edge_config(direction)
	if direction == "H" or direction == "L" then
		local width = math.min(math.max(60, math.floor(vim.o.columns * 0.4)), vim.o.columns - 2)
		return { split = direction == "H" and "left" or "right", win = -1, width = width }
	end
	local height = math.max(input_height + 3, math.floor(vim.o.lines * 0.4)) + 1
	local bar = layout_state and layout_state[direction == "K" and "header_win" or "status_win"]
	local split = direction == "K" and "above" or "below"
	if in_current_tab(bar) then
		return { split = direction == "K" and "below" or "above", win = bar, height = height }
	end
	return { split = split, win = -1, height = height }
end

local function main_input_height()
	local win = layout_state and layout_state.input_win
	return in_current_tab(win) and vim.api.nvim_win_get_height(win)
end

local function restore_bars()
	if layout_state then require("pi-integration.statusline").restore_bars(layout_state) end
end

local function move_to_tab()
	local anchor
	if not has_other_split() then
		-- Neovim cannot move the last split out of a tab.
		anchor = vim.api.nvim_open_win(displayed_buf, false, { split = "above", win = transcript_win })
	end
	-- Borrow a split of the existing buffer instead of creating an empty buffer.
	vim.cmd("tab split")
	local target = vim.api.nvim_get_current_win()
	vim.api.nvim_win_set_config(transcript_win, { split = "above", win = target })
	vim.api.nvim_win_set_config(input_win, { split = "below", win = transcript_win })
	vim.api.nvim_win_close(target, true)
	if anchor then vim.api.nvim_win_close(anchor, true) end
	return_win = nil
end

local function size_pair(config, main_height)
	-- Reapply dimensions after the bars and both panes are in place.
	vim.api.nvim_win_set_height(input_win, input_height)
	if config and config.width then
		vim.api.nvim_win_set_width(transcript_win, config.width)
	elseif config and config.height then
		vim.api.nvim_win_set_height(transcript_win, config.height - input_height - 1)
	end
	if not main_height then return end
	local win = layout_state.input_win
	local offset = vim.api.nvim_win_get_height(win) - main_height
	if offset == 0 then return end
	local above = vim.api.nvim_win_call(win, function() return vim.fn.win_getid(vim.fn.winnr("k")) end)
	if above == layout_state.transcript_win then
		-- Restore the main input from its transcript, not from the side chat below it.
		vim.fn.win_move_statusline(above, offset)
	else
		vim.api.nvim_win_set_height(win, main_height)
	end
end

function M.move(direction)
	local focused = vim.api.nvim_get_current_win()
	if not M.contains_window(focused) or not valid(transcript_win) or not valid(input_win) or picker_owns_input() then return end
	local top = vim.api.nvim_win_call(transcript_win, vim.fn.winsaveview)
	local bottom = vim.api.nvim_win_call(input_win, vim.fn.winsaveview)
	local config, main_height
	if direction == "T" then
		move_to_tab()
	elseif has_other_split() then
		main_height = main_input_height()
		config = edge_config(direction)
		vim.api.nvim_win_set_config(transcript_win, config)
		vim.api.nvim_win_set_config(input_win, { split = "below", win = transcript_win, height = input_height })
		restore_bars()
	end
	size_pair(config, main_height)
	vim.api.nvim_set_current_win(focused)
	vim.api.nvim_win_call(transcript_win, function() vim.fn.winrestview(top) end)
	vim.api.nvim_win_call(input_win, function() vim.fn.winrestview(bottom) end)
end

local function open_pair(transcript_buf, input_buf)
	local main_height = main_input_height()
	local config = edge_config(vim.o.columns >= 110 and "L" or "J")
	config.style = "minimal"
	transcript_win = vim.api.nvim_open_win(transcript_buf, false, config)
	restore_bars()
	M.set_title()
	local available = vim.api.nvim_win_get_height(transcript_win)
	local height = math.max(1, math.min(input_height, available - math.max(1, vim.o.winminheight) - 1))
	input_win = vim.api.nvim_open_win(input_buf, true, { split = "below", win = transcript_win, height = height, style = "minimal" })
	vim.wo[input_win].winbar = ""
	vim.wo[input_win].winfixheight = true
	size_pair(config, main_height)
end

function M.open(transcript_buf, input_buf, resources, state)
	if displayed_buf == transcript_buf and M.focus() then return true end
	if (valid(transcript_win) or valid(input_win)) and not M.hide() then return false end
	return_win = vim.api.nvim_get_current_win()
	if displayed_buf ~= transcript_buf then
		input_view, transcript_view = nil, nil
		render_state, render_cache = { show_nested_tools = false }, {}
	end
	displayed_buf, displayed_input_buf, layout_state = transcript_buf, input_buf, state
	local ok, err = pcall(open_pair, transcript_buf, input_buf)
	if not ok then
		close_pair()
		require("pi-integration.logs").notify("Could not open side chat: " .. tostring(err), vim.log.levels.WARN)
		return false
	end
	render_state.transcript_buf, render_state.transcript_win = transcript_buf, transcript_win
	vim.keymap.set("n", "<CR>", function()
		transcript.open_item_under_cursor(render_context(), resources)
	end, { buffer = transcript_buf, desc = "Toggle preview or activity, follow link, or open output" })
	for _, win in ipairs({ transcript_win, input_win }) do
		vim.wo[win].wrap, vim.wo[win].linebreak, vim.wo[win].conceallevel = true, true, 2
		vim.wo[win].winhl = winhl
		vim.wo[win].fillchars = win == transcript_win and "stl:─,stlnc:─,eob: " or "stl: ,stlnc: ,eob: "
		vim.wo[win].statusline = win == transcript_win and "%#PiSideBorder#%=" or "%#PiSideNormal#%="
		vim.api.nvim_create_autocmd("WinClosed", {
			group = window_group, pattern = tostring(win), once = true,
			callback = function() M.hide(true, win) end,
		})
	end
	for _, buf in ipairs({ transcript_buf, input_buf }) do
		vim.keymap.set("n", "<leader>?", function()
			require("pi-integration.help").toggle_window(help_state, {
				name = "pi://side-help", title = "Side conversation keys", parent = vim.api.nvim_get_current_win(),
				lines = {
					"# Side conversation keys", "",
					"- `<C-CR>` or `<C-s>` sends from the input (normal or insert mode).",
					"- `<C-h/j/k/l>` or `<C-w>h/j/k/l` moves between windows normally.",
					"- `<leader>w{H,J,K,L}` moves both panes to an edge; `<leader>wT` moves them to a new tab.",
					"- `<leader>wr` enters resize mode; `h/l` resize width, `j/k` resize height.",
					"- `<CR>` in the transcript toggles `html source` or an activity, follows a link, or opens output.",
					"- `q` / `<leader>ps` / `:q` hides both windows, preserving the draft and conversation.",
					"- `<leader>s` / `:PiSides` picks a side chat; Ctrl-x in the picker deletes it.",
					"- `<leader>pn` / `:PiSideNew` starts a new side chat, keeping this chat (normal mode).",
					"- Switching or creating a chat asks before aborting a running side chat.",
					"- `:PiSideAbort` stops only side work.",
					"- Pending questions/approvals use the side input pane and stay visible until answered or cancelled (Ctrl-q).",
					"- `q` / `<Esc>` closes this help; `<Esc>` keeps native behavior in the side windows.",
				},
			})
		end, { buffer = buf, desc = "Side conversation help" })
		for _, direction in ipairs({ "H", "J", "K", "L", "T" }) do
			vim.keymap.set("n", "<leader>w" .. direction, function() M.move(direction) end,
				{ buffer = buf, desc = "Move side conversation" })
		end
		vim.keymap.set("n", "<leader><tab><cr>", function() M.move("T") end,
			{ buffer = buf, desc = "Move side conversation to a new tab" })
		vim.keymap.set("n", "<leader>ps", M.hide, { buffer = buf, desc = "Hide side conversation" })
		vim.keymap.set("n", "q", M.hide, { buffer = buf, silent = true, desc = "Hide side conversation" })
	end
	if input_view then vim.api.nvim_win_call(input_win, function() vim.fn.winrestview(input_view) end) end
	if transcript_view then vim.api.nvim_win_call(transcript_win, function() vim.fn.winrestview(transcript_view) end) end
	transcript.render(render_context())
	markdown.render(input_buf, input_win)
	return true
end

function M.render(buf, visible, tools, conversation_id)
	if render_state.conversation_id ~= conversation_id then
		render_state = { show_nested_tools = false, transcript_win = transcript_win, conversation_id = conversation_id }
		render_cache = {}
	end
	render_state.transcript_buf = buf
	local ctx = render_context()
	local lines, items = messages.collect_message_lines(ctx, visible, tools, render_cache)
	lines = messages.split_transcript_lines(lines, render_state)
	transcript.apply_collected_transcript_items(ctx, items)
	local preserve = vim.api.nvim_get_current_win() == transcript_win
		or vim.deep_equal(vim.api.nvim_buf_get_lines(buf, 0, -1, false), lines)
	local view = valid(transcript_win) and vim.api.nvim_win_call(transcript_win, vim.fn.winsaveview)
	buffer.update_lines(buf, lines)
	if valid(transcript_win) then
		vim.api.nvim_win_call(transcript_win, function()
			if preserve and view then vim.fn.winrestview(view)
			else
				vim.api.nvim_win_set_cursor(transcript_win, { math.max(1, #lines), 0 })
				vim.cmd("normal! zb")
			end
		end)
		transcript.render(ctx)
	end
end

return M
