local M = {}

-- Both lists navigate selectable project/thread rows; details are display-only.
function M.new(win)
	local starts, items = {}, {}
	local last_row = vim.api.nvim_win_get_cursor(win)[1]
	local navigation = {}

	local function select_row(row)
		last_row = row
		local cursor = vim.api.nvim_win_get_cursor(win)
		if cursor[1] ~= row or cursor[2] ~= 0 then
			vim.api.nvim_win_set_cursor(win, { row, 0 })
		end
	end

	function navigation.snap()
		local row = vim.api.nvim_win_get_cursor(win)[1]
		-- Scrolling through a tall detail block keeps the parent selected.
		if items[row] and items[row].expanded then return select_row(row) end
		local target = starts[1]
		for _, start in ipairs(starts) do
			if start == row then
				target = start
				break
			elseif start < row then
				target = start
			elseif row > last_row then
				target = start
				break
			else
				break
			end
		end
		select_row(target or row)
	end

	function navigation.set_rows(headings, rows)
		starts, items = headings, rows
		local row = vim.api.nvim_win_get_cursor(win)[1]
		if items[row] and items[row].expanded then return select_row(row) end
		local nearest = starts[1]
		for _, start in ipairs(starts) do
			if math.abs(start - row) < math.abs(nearest - row) then
				nearest = start
			end
		end
		select_row(nearest or row)
	end

	function navigation.move(delta)
		local row = vim.api.nvim_win_get_cursor(win)[1]
		local index = 1
		for i, start in ipairs(starts) do
			if start <= row then
				index = i
			end
		end
		local target = starts[math.max(1, math.min(#starts, index + delta))]
		if target then
			select_row(target)
		end
	end

	-- Returns false, leaving the selection alone, when the click is not on an item.
	function navigation.select_clicked(selected)
		local mouse = vim.fn.getmousepos()
		if mouse.winid ~= win or mouse.line == 0 then return false end
		-- Clicks below the last line are reported as the last line.
		local visible = vim.api.nvim_win_text_height(win, { start_row = vim.fn.line("w0", win) - 1 }).all
		if mouse.winrow > visible then return false end
		local cursor = vim.api.nvim_win_get_cursor(win)
		vim.api.nvim_win_set_cursor(win, { mouse.line, 0 })
		if not selected() then
			vim.api.nvim_win_set_cursor(win, cursor)
			return false
		end
		-- An item's detail lines belong to the closest start above them.
		local target = mouse.line
		for _, start in ipairs(starts) do
			if start <= mouse.line then target = start end
		end
		select_row(target)
		return true
	end

	return navigation
end

return M
