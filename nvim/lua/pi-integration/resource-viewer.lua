local floats = require("pi-integration.floats")
local buffer_utils = require("pi-integration.utils.buffer")
local markdown_render = require("pi-integration.markdown-render")

local M = {}

-- Paged read-only view of a session resource.
function M.open(ctx, query, title, filetype, page, anchor)
	local path = page.path
	local text = page.text
	local state = ctx.state
	floats.close_window(state.resource_win)
	state.resource_win = nil
	state.resource_buf = nil
	local buf = buffer_utils.create_scratch({
		filetype = filetype or "markdown",
		lines = vim.split(text, "\n", { plain = true }),
	})

	ctx.resources.qualify(buf, title, query.kind == "file" and path or nil)
	local markdown = vim.bo[buf].filetype == "markdown"
	if markdown then markdown_render.prepare_buffer(buf, { latex = true }) end
	local width = math.min(math.max(72, math.floor(vim.o.columns * 0.82)), vim.o.columns - 4)
	if markdown then width = math.min(width, 100) end
	local height = math.min(math.max(16, math.floor(vim.o.lines * 0.75)), vim.o.lines - 4)
	local row = math.max(1, math.floor((vim.o.lines - height) / 2))
	local col = math.max(0, math.floor((vim.o.columns - width) / 2))
	local win = vim.api.nvim_open_win(buf, true, {
		relative = "editor",
		width = width,
		height = height,
		row = row,
		col = col,
		style = "minimal",
		border = "rounded",
		title = " " .. (ctx.resources and ("[" .. ctx.resources.label .. "] ") or "") .. title .. " [bytes " .. page.offset .. ".." .. (page.offset + #page.text) .. "/" .. page.size .. "] ",
		title_pos = "left",
	})
	vim.api.nvim_set_option_value("wrap", true, { win = win })
	vim.api.nvim_set_option_value("linebreak", true, { win = win })
	vim.api.nvim_set_option_value("breakindent", true, { win = win })
	if markdown then markdown_render.render(buf, win, { latex = true }) end
	vim.api.nvim_set_option_value("number", false, { win = win })
	vim.api.nvim_set_option_value("relativenumber", false, { win = win })
	state.resource_buf = buf
	state.resource_win = win
	local close_win = function()
		if buffer_utils.window_matches(win, buf) then
			floats.close_window(win)
		end
		if state.resource_win == win then
			state.resource_win = nil
		end
		if state.resource_buf == buf then
			state.resource_buf = nil
		end
	end
	floats.close_on_win_leave(buf, close_win, { win = win, parent = ctx.window.parent, on_dismiss = function()
		if state.resource_win == win then state.resource_win, state.resource_buf = nil, nil end
		if not ctx.resources.current() then return end
		ctx.resources.select()
		if ctx.on_dismiss then ctx.on_dismiss() end
	end })
	if ctx.resources then
		local function navigate(offset)
			ctx.resources.open(vim.tbl_extend("force", query, { offset = offset, version = page.version }), title, filetype, nil, ctx.on_dismiss)
		end
		vim.keymap.set("n", "n", function()
			if page.nextOffset and page.nextOffset ~= vim.NIL then navigate(page.nextOffset) else ctx.ui.notify("End of document") end
		end, { buffer = buf, desc = "Next document chunk" })
		vim.keymap.set("n", "p", function() navigate(0) end, { buffer = buf, desc = "First document chunk" })
		vim.keymap.set("n", "r", function()
			local fresh = vim.tbl_extend("force", query, { offset = 0 }); fresh.version = nil
			ctx.resources.open(fresh, title, filetype, nil, ctx.on_dismiss)
		end, { buffer = buf, desc = "Reload document" })
		vim.keymap.set("n", "<CR>", function() require("pi-integration.utils.markdown-links").follow(nil, ctx.resources) end, { buffer = buf, desc = "Follow link" })
		if anchor then pcall(require("pi-integration.utils.markdown-links").jump_to_heading, anchor) end
	end
	local dismiss = function()
		if ctx.resources then ctx.resources.select() end
		floats.dismiss_window(win)
		if state.resource_win == win then state.resource_win, state.resource_buf = nil, nil end
	end
	vim.keymap.set("n", "q", dismiss, { buffer = buf, silent = true, desc = "Close resource" })
	vim.keymap.set("n", "<Esc>", dismiss, { buffer = buf, silent = true, desc = "Close resource" })
	vim.keymap.set("n", "y", function()
		vim.fn.setreg("+", text)
		ctx.ui.notify("Yanked resource")
	end, { buffer = buf, silent = true, desc = "Yank resource" })
end

return M
