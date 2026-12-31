local M = {}

-- BufWriteCmd must return with 'modified' cleared on success so Neovim can
-- finish :wq. Timing out stops the wait, not the in-flight request.
function M.wait(pending)
	if pending and not vim.wait(5000, function() return not pending() end, 20) then
		vim.notify("Save not confirmed; the text remains unsaved locally.", vim.log.levels.WARN)
	end
end

return M
