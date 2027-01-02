-- guicursor is global: hide it only while a list owns normal-mode focus.
local M = {}
local buffers = {}
local saved
local group

local function should_hide()
	local mode = vim.api.nvim_get_mode().mode
	return buffers[vim.api.nvim_get_current_buf()] ~= nil and (mode == "n" or mode == "no")
end

local function update()
	local win = vim.api.nvim_get_current_win()
	if should_hide() then
		if not saved then saved = vim.o.guicursor end
		local normal = vim.api.nvim_get_hl(0, { name = "Normal", link = false })
		local line = vim.wo[win].cursorline and vim.api.nvim_get_hl(0, { name = buffers[vim.api.nvim_get_current_buf()], link = false }) or {}
		local bg = line.bg or normal.bg or "#080808"
		vim.api.nvim_set_hl(0, "UbipiListCursor", { fg = bg, bg = bg, blend = 100, reverse = false })
		vim.o.guicursor = "n-o:block-blinkon0-UbipiListCursor"
	elseif saved then
		vim.o.guicursor = saved
		saved = nil
	end
end

function M.attach(buf, highlight)
	if buffers[buf] then update(); return end
	buffers[buf] = highlight or "CursorLine"
	if not group then
		group = vim.api.nvim_create_augroup("UbipiListCursor", { clear = true })
		vim.api.nvim_create_autocmd({ "BufEnter", "WinEnter", "ModeChanged", "ColorScheme" }, { group = group, callback = update })
		-- Closing a window inside another autocommand, or with events ignored,
		-- changes focus without WinEnter or BufEnter. Catch up once Neovim is idle.
		vim.api.nvim_create_autocmd("SafeState", {
			group = group,
			callback = function()
				if should_hide() ~= (saved ~= nil) then update() end
			end,
		})
		vim.api.nvim_create_autocmd("CmdlineEnter", {
			group = group,
			callback = function()
				if saved then vim.o.guicursor = saved; saved = nil end
			end,
		})
		vim.api.nvim_create_autocmd("CmdlineLeave", { group = group, callback = function() vim.schedule(update) end })
	end
	vim.api.nvim_create_autocmd("BufWipeout", {
		group = group, buffer = buf, once = true,
		callback = function() buffers[buf] = nil; update() end,
	})
	update()
end

return M
