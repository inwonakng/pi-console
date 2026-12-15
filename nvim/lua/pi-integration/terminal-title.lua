-- The terminal title names the pane in any terminal or multiplexer. Without one,
-- Rex and similar terminals fall back to the foreground process, such as login.
local M = {}

function M.set(title)
	vim.o.titlestring = "pi-console - " .. vim.trim(title:gsub("%c", " ")):gsub("%%", "%%%%") -- '%' starts a 'titlestring' item.
	vim.o.title = true
end

return M
