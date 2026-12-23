local floats = require("pi-integration.floats")
local buffer_utils = require("pi-integration.utils.buffer")

local M = {}

function M.open_float(ctx, item)
	local summary = type(item) == "table" and item.summary or nil
	if type(summary) ~= "string" or summary == "" then
		ctx.ui.notify("Compaction summary unavailable", vim.log.levels.WARN)
		return true
	end

	local buf = buffer_utils.create_scratch({
		name = "pi://compaction/" .. tostring(item.start_line or "summary"),
		filetype = "markdown",
		lines = vim.split(summary, "\n", { plain = true }),
	})

	if ctx.resources then ctx.resources.qualify(buf, "compaction-summary") end

	local win = floats.open_reader(buf, " Compaction Summary ")

	local close_summary_win = function()
		floats.close_window(win)
	end
	floats.close_on_win_leave(buf, close_summary_win, { win = win, parent = ctx.window.parent })
	vim.keymap.set("n", "q", close_summary_win, { buffer = buf, silent = true, desc = "Close compaction summary" })
	vim.keymap.set("n", "<Esc>", close_summary_win, { buffer = buf, silent = true, desc = "Close compaction summary" })
	vim.keymap.set("n", "y", function()
		vim.fn.setreg("+", summary)
		ctx.ui.notify("Yanked compaction summary")
	end, { buffer = buf, silent = true, desc = "Yank compaction summary" })

	return true
end

return M
