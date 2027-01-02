local M = {}

function M.at_cursor(root)
	-- Markdown code fences can themselves contain an injected Markdown parser.
	-- Look from the end of the line: list or quote indentation before a fence is
	-- outside the block.
	local row, col = vim.fn.line("."), math.max(vim.fn.col("$") - 2, 0)
	local node = root:named_descendant_for_range(row - 1, col, row - 1, col)
	while node do
		if node:type() == "fenced_code_block" or node:type() == "indented_code_block" then
			return node
		end
		node = node:parent()
	end
end

-- Return keys for an expression mapping. <Esc> cancels the pending operator:
-- an empty motion would still let `c` enter insert mode.
function M.select(inner)
	local block = M.at_cursor(vim.treesitter.get_parser(0, "markdown"):parse()[1]:root())
	if not block or block:type() ~= "fenced_code_block" then
		return "<Esc>"
	end
	local closing
	for child in block:iter_children() do
		if child:type() == "fenced_code_block_delimiter" and child:start() ~= block:start() then
			closing = child
		end
	end
	if not closing then
		return "<Esc>"
	end
	local first, last = block:start() + 1, closing:start() + 1
	if inner then
		first, last = first + 1, last - 1
	end
	if first > last then
		return "<Esc>"
	end
	-- Open folds at both ends so V selects only the block's lines.
	local leave_visual = vim.fn.mode() ~= "n" and "<Esc>" or ""
	return leave_visual .. ("<Cmd>keepjumps normal! %dGzvV%dGzv<CR>"):format(first, last)
end

return M
