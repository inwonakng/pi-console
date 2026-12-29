local M = {}

function M.rows(text, width)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, vim.split(text, "\n", { plain = true }))
	local win = vim.api.nvim_open_win(buf, false, {
		relative = "editor",
		row = 0,
		col = 0,
		width = width,
		height = 1,
		style = "minimal",
		hide = true,
		noautocmd = true,
	})
	vim.wo[win].wrap = true
	vim.wo[win].linebreak = true
	vim.wo[win].breakindent = true
	local rows = vim.api.nvim_win_text_height(win, { start_row = 0, end_row = -1 }).all
	vim.api.nvim_win_close(win, true)
	return rows
end

local preview_ns = vim.api.nvim_create_namespace("UbipiSelectPreview")
vim.api.nvim_set_hl(0, "UbipiSelectTitle", { bold = true, default = true })

local function highlight_approval_preview(buf, header, padding, filetype)
	for i, field in ipairs(header) do
		local row = padding + i - 1
		local key, value = field[1] .. ":", field[2]
		vim.api.nvim_buf_set_extmark(buf, preview_ns, row, 0, {
			end_col = #key,
			hl_group = "UbipiApprovalKey",
		})
		vim.api.nvim_buf_set_extmark(buf, preview_ns, row, #key + 1, {
			end_col = #key + 1 + #value,
			hl_group = "UbipiApprovalValue",
		})
	end
	-- Keep syntax highlighting out of the plain-text header.
	vim.api.nvim_buf_call(buf, function()
		vim.cmd("syntax clear")
		vim.b[buf].current_syntax = nil
		if
			type(filetype) == "string"
			and filetype ~= "text"
			and filetype:match("^[%w_]+$")
			and #vim.fn.globpath(vim.o.runtimepath, "syntax/" .. filetype .. ".vim", false, true) > 0
		then
			vim.cmd("syntax include @UbipiApprovalBody syntax/" .. filetype .. ".vim")
			local start = padding + #header + 2
			vim.cmd(
				"syntax region UbipiApprovalBody start=/\\%" .. start .. "l/ end=/\\%$/ contains=@UbipiApprovalBody keepend"
			)
			vim.cmd("syntax sync fromstart")
		end
		vim.b[buf].current_syntax = "ubipi_approval"
	end)
end

function M.set_text(buf, text, padding, header, filetype, title, highlight)
	local lines = {}
	for _ = 1, padding do
		lines[#lines + 1] = ""
	end
	vim.list_extend(lines, vim.split(text, "\n", { plain = true }))
	vim.bo[buf].modifiable = true
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
	vim.bo[buf].modifiable = false
	vim.api.nvim_buf_clear_namespace(buf, preview_ns, 0, -1)
	local title_lines = title and vim.split(title, "\n", { plain = true }) or {}
	if header then
		highlight_approval_preview(buf, header, padding + (title and #title_lines + 1 or 0), filetype)
	end
	for i, line in ipairs(title_lines) do
		vim.api.nvim_buf_set_extmark(buf, preview_ns, padding + i - 1, 0, {
			end_col = #line,
			hl_group = "UbipiSelectTitle",
		})
	end
	if highlight then
		highlight(buf)
	end
end

function M.create_buffer(text, filetype, padding, header, title, highlight)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].buftype = "nofile"
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].swapfile = false
	vim.bo[buf].filetype = header and "text" or filetype or "text"
	M.set_text(buf, text, padding, header, filetype, title, highlight)
	return buf
end

return M
