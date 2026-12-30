local store = require("ubipi.frontend-store")
local M = {}

function M.attach(buf, kind)
	vim.b[buf].ubipi_schema = kind
	vim.bo[buf].expandtab, vim.bo[buf].shiftwidth, vim.bo[buf].softtabstop = true, 2, 2
	local capabilities = vim.lsp.protocol.make_client_capabilities()
	capabilities.textDocument.completion.completionItem.snippetSupport = true
	vim.lsp.start({
		name = "ubipi-settings",
		cmd = { "node", vim.fs.joinpath(vim.g.ubipi_root, "pi/scripts/settings-lsp.mjs"), "--stdio" },
		root_dir = vim.g.ubipi_root,
		capabilities = capabilities,
		get_language_id = function(id) return vim.b[id].ubipi_schema end,
		on_attach = function(client)
			vim.diagnostic.config({ virtual_text = true }, vim.lsp.diagnostic.get_namespace(client.id))
		end,
	}, { bufnr = buf })
end

function M.encode(value)
	return store.yaml("encode", vim.json.encode(value))
end

-- Validate the actual write, even if the language server is still starting.
function M.parse(kind, text)
	local ok, value = pcall(function() return vim.json.decode(store.yaml("settings", text, kind)) end)
	if not ok then return nil, "Not saved: " .. tostring(value) end
	return value
end

function M.tab(name, title, kind, text, write)
	vim.cmd("tabnew")
	local buf = vim.api.nvim_get_current_buf()
	vim.api.nvim_buf_set_name(buf, name)
	vim.bo[buf].buftype, vim.bo[buf].bufhidden, vim.bo[buf].swapfile = "acwrite", "wipe", false
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, vim.split(text:gsub("\n$", ""), "\n", { plain = true }))
	vim.bo[buf].filetype, vim.bo[buf].modified = "yaml", false
	vim.wo.winbar = " " .. title:gsub("%%", "%%%%") .. "  :q close"
	M.attach(buf, kind)
	vim.api.nvim_create_autocmd("BufWriteCmd", { buffer = buf, callback = function(event)
		if event.file ~= name then return vim.notify("Use :w without a filename", vim.log.levels.WARN) end
		local source = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") .. "\n"
		local value, err = M.parse(kind, source)
		if not value then return vim.notify(err, vim.log.levels.WARN) end
		write(buf, value, source)
	end })
	vim.api.nvim_create_autocmd({ "FileWriteCmd", "FileAppendCmd" }, { buffer = buf, callback = function()
		vim.notify("Use :w to save all settings", vim.log.levels.WARN)
	end })
	return buf
end

return M
