local M = {}

-- BufWriteCmd must return with 'modified' cleared on success so Neovim can
-- finish :wq. Timing out stops the wait, not the in-flight request.
function M.wait(pending)
	if not pending then return end
	local win, buf = vim.api.nvim_get_current_win(), vim.api.nvim_get_current_buf()
	if not vim.wait(5000, function() return not pending() end, 20) then
		vim.notify("Couldn't confirm that your changes were saved. Keep this buffer open.", vim.log.levels.WARN)
	end
	-- :wq closes the current window, which a reply handled during the wait may have changed.
	if vim.api.nvim_win_is_valid(win) and vim.api.nvim_buf_is_valid(buf) and not vim.bo[buf].modified then
		vim.api.nvim_set_current_win(win)
	end
end

return M
