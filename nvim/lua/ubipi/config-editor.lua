local store = require("ubipi.frontend-store")
local editor_save = require("ubipi.editor-save")
local project_colors = require("ubipi.project-colors")
local M = {}

local actions = {} -- by buffer

-- What <leader>ca does on a field, or nil. Returns a label and run(apply).
local function field_action(field, action)
	if not field then return end
	if field.choices then
		return "pick a value", function(apply)
			vim.ui.select(field.choices, { prompt = field.description or "Choose a value", format_item = tostring }, function(choice)
				if choice ~= nil then apply({ path = field.path, value = choice }) end
			end)
		end
	elseif field.color then
		return "pick a color", function(apply)
			project_colors.pick(field.color, function(color) apply({ path = field.path, value = color }) end)
		end
	elseif action then return action(field) end
end

-- Virtual lines do not wrap by themselves.
local function wrap(text, width, indent, highlight)
	width = math.max(20, width - #indent)
	local lines, line = {}, ""
	local function push() table.insert(lines, { { indent .. line, highlight } }) end
	for word in text:gmatch("%S+") do
		if line ~= "" and vim.fn.strdisplaywidth(line .. " " .. word) > width then push(); line = "" end
		line = line == "" and word or line .. " " .. word
		while vim.fn.strdisplaywidth(line) > width do
			local rest, count = line, vim.fn.strchars(line)
			repeat count = count - 1; line = vim.fn.strcharpart(rest, 0, count) until vim.fn.strdisplaywidth(line) <= width
			push()
			line = vim.fn.strcharpart(rest, count)
		end
	end
	if line ~= "" then push() end
	return lines
end

local hints = vim.api.nvim_create_namespace("ubipi.settings.hints")
local errors = vim.api.nvim_create_namespace("ubipi.settings.errors")
local error_highlights = { "DiagnosticVirtualTextError", "DiagnosticVirtualTextWarn", "DiagnosticVirtualTextInfo", "DiagnosticVirtualTextHint" }

-- Columns left after the text and any swatch or label behind it.
local function free_columns(buf, row, line, width)
	local free = width - vim.fn.strdisplaywidth(line) - 1
	for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(buf, -1, { row, 0 }, { row, -1 }, { details = true, type = "virt_text" })) do
		if mark[4].virt_text_pos == "eol" then
			for _, chunk in ipairs(mark[4].virt_text) do free = free - vim.fn.strdisplaywidth(chunk[1]) end
			free = free - 1
		end
	end
	return free
end

-- Errors are shown at the end of their line. On the current line they go above the field in full,
-- as does a hint that does not fit beside it.
local function show_hints(buf)
	vim.api.nvim_buf_clear_namespace(buf, hints, 0, -1)
	local win = vim.api.nvim_get_current_win()
	local row = vim.api.nvim_win_get_buf(win) == buf and vim.api.nvim_win_get_cursor(win)[1] - 1
	local line, above, width, indent = "", {}, 0, ""
	if row then
		line = vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1]
		width, indent = vim.api.nvim_win_get_width(win) - vim.fn.getwininfo(win)[1].textoff, line:match("^ *")
	end
	for _, item in ipairs(vim.b[buf].ubipi_errors or {}) do
		local at = vim.api.nvim_buf_get_extmark_by_id(buf, errors, item.mark, {})[1]
		if at and at == row then vim.list_extend(above, wrap(item.message, width, indent, item.highlight))
		elseif at then vim.api.nvim_buf_set_extmark(buf, hints, at, 0, { virt_text = { { "■ " .. item.message, item.highlight } } }) end
	end
	if not row then return end
	local field = (vim.b[buf].ubipi_fields or {})[tostring(row)]
	if field then
		local hint = (field.required and "Required. " or "") .. (field.description or "")
		if field.default ~= nil and not hint:find("Defaults to") then hint = hint .. " Default: " .. vim.inspect(field.default) end
		local label = field_action(field, actions[buf])
		if label then hint = "<leader>ca " .. label .. (hint ~= "" and " · " .. hint or "") end
		hint = vim.trim((hint:gsub("%s+", " ")))
		if vim.fn.strdisplaywidth(hint) <= free_columns(buf, row, line, width) then
			vim.api.nvim_buf_set_extmark(buf, hints, row, 0, { virt_text = { { hint, "Comment" } } })
		else vim.list_extend(above, wrap(hint, width, indent, "Comment")) end
	end
	if #above == 0 then return end
	vim.api.nvim_buf_set_extmark(buf, hints, row, 0, { virt_lines = above, virt_lines_above = true })
	-- Neovim does not scroll for virtual lines, neither above the first visible line nor when they push the field out.
	local view, height = vim.fn.winsaveview(), vim.fn.getwininfo(win)[1].height
	local top = view.topline
	while top <= row and vim.api.nvim_win_text_height(win, { start_row = top - 1, end_row = row }).all > height do top = top + 1 end
	if top == row + 1 then vim.fn.winrestview({ topline = top, topfill = #above })
	elseif top ~= view.topline then vim.fn.winrestview({ topline = top, topfill = 0 }) end
end

-- A diagnostic handler, so that Neovim holds back changes while inserting. The marks follow edits.
vim.diagnostic.handlers["ubipi/settings"] = {
	show = function(_, buf, diagnostics)
		vim.api.nvim_buf_clear_namespace(buf, errors, 0, -1)
		local last = vim.api.nvim_buf_line_count(buf) - 1
		vim.b[buf].ubipi_errors = vim.tbl_map(function(diagnostic)
			return { message = diagnostic.message:gsub("%s+", " "), highlight = error_highlights[diagnostic.severity],
				mark = vim.api.nvim_buf_set_extmark(buf, errors, math.min(diagnostic.lnum, last), 0, {}) }
		end, diagnostics)
		show_hints(buf)
	end,
	hide = function(_, buf)
		if not vim.api.nvim_buf_is_loaded(buf) then return end
		vim.api.nvim_buf_clear_namespace(buf, errors, 0, -1)
		vim.b[buf].ubipi_errors = {}
		show_hints(buf)
	end,
}

local swatches = vim.api.nvim_create_namespace("ubipi.settings.swatches")
local function show_swatches(buf, fields)
	vim.api.nvim_buf_clear_namespace(buf, swatches, 0, -1)
	for _, field in ipairs(fields) do
		if project_colors.valid(field.color) then
			-- The low priority keeps it before the hint and diagnostics.
			vim.api.nvim_buf_set_extmark(buf, swatches, field.line, 0, { priority = 1,
				virt_text = { { "██", project_colors.highlight(field.color) } } })
		end
	end
end

local function receive_fields(_, result)
	local buf = vim.uri_to_bufnr(result.uri)
	if not vim.api.nvim_buf_is_loaded(buf) or vim.lsp.util.buf_versions[buf] ~= result.version then return end
	local fields = vim.empty_dict()
	-- In tools: [read, bash] the key comes first, then its items.
	for _, field in ipairs(result.fields) do fields[tostring(field.line)] = fields[tostring(field.line)] or field end
	vim.b[buf].ubipi_fields = fields
	vim.b[buf].ubipi_fields_tick = vim.api.nvim_buf_get_changedtick(buf)
	show_swatches(buf, result.fields)
	show_hints(buf)
end

local function attach(buf, kind, action)
	vim.b[buf].ubipi_schema = kind
	-- A colon inserted by completion must not trigger a second reindent.
	vim.bo[buf].indentkeys = ""
	vim.bo[buf].expandtab, vim.bo[buf].shiftwidth, vim.bo[buf].softtabstop = true, 2, 2
	local capabilities = vim.lsp.protocol.make_client_capabilities()
	capabilities.textDocument.completion.completionItem.snippetSupport = true
	vim.lsp.start({
		name = "ubipi-settings",
		handlers = { ["ubipi/fields"] = receive_fields },
		cmd = { "node", vim.fs.joinpath(vim.g.ubipi_root, "pi/scripts/settings-lsp.mjs"), "--stdio" },
		root_dir = vim.g.ubipi_root,
		capabilities = capabilities,
		get_language_id = function(id) return vim.b[id].ubipi_schema end,
		on_attach = function(client)
			vim.diagnostic.config({ virtual_text = false, ["ubipi/settings"] = true }, vim.lsp.diagnostic.get_namespace(client.id))
		end,
	}, { bufnr = buf })
	actions[buf] = action
	vim.api.nvim_create_autocmd("BufWipeout", { buffer = buf, callback = function() actions[buf] = nil end })
	vim.api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI", "BufEnter", "WinResized" }, { buffer = buf, callback = function() show_hints(buf) end })
	vim.keymap.set("n", "<leader>ca", function()
		local tick = vim.api.nvim_buf_get_changedtick(buf)
		if vim.b[buf].ubipi_fields_tick ~= tick then return vim.notify("Waiting for settings validation") end
		local field = vim.b[buf].ubipi_fields[tostring(vim.api.nvim_win_get_cursor(0)[1] - 1)]
		local function apply(change)
			if not vim.api.nvim_buf_is_valid(buf) then return end
			if vim.api.nvim_buf_get_changedtick(buf) ~= tick then return vim.notify("Settings changed. Run the action again.") end
			change.text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") .. "\n"
			local ok, result = pcall(store.yaml, "field", vim.json.encode(change))
			if ok then M.replace(buf, result) else vim.notify(result, vim.log.levels.WARN) end
		end
		local _, run = field_action(field, action)
		if run then run(apply) else vim.notify("No action for this field") end
	end, { buffer = buf, desc = "Settings field action" })
end

function M.encode(value, kind)
	return store.yaml("encode", vim.json.encode(value), kind)
end

-- Change only the lines that differ, so the cursor and extmarks stay in place.
function M.replace(buf, text)
	local old = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") .. "\n"
	local lines = vim.split(text, "\n", { plain = true })
	local hunks = vim.text.diff(old, text, { result_type = "indices" })
	for index = #hunks, 1, -1 do
		local start, count, new_start, new_count = unpack(hunks[index])
		if count > 0 then start = start - 1 end
		vim.api.nvim_buf_set_lines(buf, start, start + count, false, vim.list_slice(lines, new_start, new_start + new_count - 1))
	end
end

-- Invalid YAML stays as it is; its diagnostics show why.
local function format(buf)
	local client = vim.lsp.get_clients({ bufnr = buf, name = "ubipi-settings" })[1]
	if not client then return end
	local response = client:request_sync("textDocument/formatting", {
		textDocument = vim.lsp.util.make_text_document_params(buf), options = { tabSize = 2, insertSpaces = true },
	}, 2000, buf)
	local edit = response and response.result and response.result[1]
	if edit then M.replace(buf, edit.newText) end
end

-- Validate the actual write, even if the language server is still starting.
local function parse(kind, text)
	local ok, value = pcall(function() return vim.json.decode(store.yaml("settings", text, kind)) end)
	if not ok then return nil, "Not saved: " .. tostring(value) end
	return value
end

function M.focus(key)
	for _, buf in ipairs(vim.api.nvim_list_bufs()) do
		if vim.b[buf].ubipi_editor == key then
			local win = vim.fn.win_findbuf(buf)[1]
			if win then vim.api.nvim_set_current_win(win) else vim.cmd("tab sbuffer " .. buf) end
			return buf
		end
	end
end

local function file_callbacks(path)
	local original
	local function load()
		original = store.read_config_text(path)
		return original or ""
	end
	local function save(buf, _, source)
		local ok, err = store.save_config_text(path, original, source)
		if not ok then return vim.notify("Not saved: " .. err, vim.log.levels.WARN) end
		original = source
		vim.bo[buf].modified = false
	end
	return load, save
end

-- Use path for local YAML. Service editors provide a stable name, load() -> text
-- and save(buf, validated value, source), optionally returning a pending predicate.
-- Only the service may clear 'modified' on success. A key can outlive a display name.
function M.open(opts)
	local name = opts.path or opts.name
	local key = opts.key or name
	local existing = M.focus(key)
	if existing then return existing end
	local load, save = opts.load, opts.save
	if opts.path then load, save = file_callbacks(opts.path) end
	local text = load()
	vim.cmd("tabnew")
	local buf = vim.api.nvim_get_current_buf()
	vim.api.nvim_buf_set_name(buf, name)
	vim.b[buf].ubipi_editor = key
	vim.bo[buf].buftype, vim.bo[buf].bufhidden, vim.bo[buf].swapfile = "acwrite", "wipe", false
	local function show(source)
		local lines = vim.split(source:gsub("\n$", ""), "\n", { plain = true })
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
		vim.bo[buf].modified = false
	end
	-- Loading is not an edit, so undo must not empty the buffer.
	local undolevels = vim.bo[buf].undolevels
	vim.bo[buf].undolevels = -1
	show(text)
	vim.bo[buf].undolevels = undolevels
	vim.bo[buf].filetype = opts.filetype or "yaml"
	vim.wo.winbar = " " .. opts.title:gsub("%%", "%%%%") .. "  " .. (opts.hint or ":w save")
		.. (opts.schema and "  <leader>cf format" or "") .. "  :q close"
	-- The tab inherits the overview's jumplist; <C-o> would show a dead second copy here.
	vim.wo[0][0].winfixbuf = true
	if opts.schema then
		attach(buf, opts.schema, opts.action)
		vim.keymap.set("n", "<leader>cf", function() format(buf) end, { buffer = buf, desc = "Format" })
	end
	vim.api.nvim_create_autocmd("BufWriteCmd", { buffer = buf, callback = function(event)
		if event.file ~= name then
			if opts.copy then return opts.copy(event.file) end
			return vim.notify("Use :w without a filename", vim.log.levels.WARN)
		end
		if opts.schema then format(buf) end
		local source = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") .. "\n"
		local value, err
		if opts.schema then
			value, err = parse(opts.schema, source)
			if not value then return vim.notify(err, vim.log.levels.WARN) end
		end
		editor_save.wait(save(buf, value, source))
	end })
	vim.api.nvim_create_autocmd({ "FileWriteCmd", "FileAppendCmd" }, { buffer = buf, callback = function()
		vim.notify("Use :w to save all settings", vim.log.levels.WARN)
	end })
	if opts.path or opts.reload then
		vim.api.nvim_create_autocmd("BufReadCmd", { buffer = buf, callback = function() show(load()) end })
	end
	return buf
end

return M
