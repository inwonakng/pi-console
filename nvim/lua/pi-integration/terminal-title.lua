-- The terminal title names the pane in any terminal or multiplexer. Without one,
-- Rex and similar terminals fall back to the foreground process, such as login.
local M = {}

function M.set(title)
	title = vim.trim(title:gsub("%c", " ")):gsub("%%", "%%%%") -- '%' starts a 'titlestring' item.
	if vim.o.title and vim.o.titlestring == title then return end
	vim.o.titlestring = title
	vim.o.title = true
end

return M
