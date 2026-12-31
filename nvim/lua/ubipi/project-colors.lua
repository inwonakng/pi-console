-- The hub stores project colors; this module only turns them into highlights.
local M = {}

local defined = {}
vim.api.nvim_create_autocmd("ColorScheme", {
	group = vim.api.nvim_create_augroup("UbipiProjectColors", { clear = true }),
	callback = function() defined = {} end,
})

-- Threads without a project, and malformed projects, are gray.
function M.highlight(color, title)
	if type(color) ~= "string" or not color:match("^#%x%x%x%x%x%x$") then return title and "UbipiNoProjectTitle" or "UbipiNoProject" end
	color = color:lower()
	local hl = (title and "UbipiProjectTitle_" or "UbipiProject_") .. color:sub(2)
	if not defined[hl] then
		vim.api.nvim_set_hl(0, hl, { fg = color, bold = title or nil })
		defined[hl] = true
	end
	return hl
end

-- A side bar in column 0, which the overview and sidebar leave blank.
function M.stripe(buf, ns, row, color)
	vim.api.nvim_buf_set_extmark(buf, ns, row, 0, { virt_text = { { "▎", M.highlight(color) } }, virt_text_pos = "overlay" })
end

return M
