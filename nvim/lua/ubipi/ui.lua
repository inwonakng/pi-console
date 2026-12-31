local M = {}

function M.confirm(prompt, action, on_confirm, back, on_cancel)
	local opts = { prompt = prompt, ubipi_select_layout = "compact",
		-- A killed picker skips the select callback.
		ubipi_on_failure = on_cancel and vim.schedule_wrap(on_cancel) }
	vim.ui.select({ action, back or "Cancel" }, opts, function(choice)
		if choice == action then on_confirm()
		elseif on_cancel then on_cancel() end
	end)
end

return M
