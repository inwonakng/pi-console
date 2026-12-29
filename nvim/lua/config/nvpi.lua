local app_root = assert(vim.g.nvpi_root, "nvpi root was not initialized")
local role = vim.env.NVPI_SIDEBAR == "1" and "sidebar"
	or vim.env.NVPI_OVERVIEW == "1" and "overview" or "conversation"
local restart_file = vim.env.NVPI_RESTART_FILE
vim.env.NVPI_OVERVIEW = nil
vim.env.NVPI_SIDEBAR = nil
vim.env.NVPI_RESTART_FILE = nil
local restore
local restore_file = restart_file and (restart_file .. ".restore")
if restore_file and vim.fn.filereadable(restore_file) == 1 then
	restore = vim.json.decode(table.concat(vim.fn.readfile(restore_file), "\n"))
	assert(vim.fn.delete(restore_file) == 0, "Could not consume frontend restart state")
	vim.api.nvim_set_current_dir(restore.cwd)
end
vim.g.nvpi_overview = role ~= "conversation"
local integration = require("nvpi")
integration.setup({ role = role,
	launcher = vim.fs.joinpath(app_root, "bin", "nvpi"), restart_file = restart_file })
-- Build the layout after VimEnter finishes restoring the startup window.
vim.api.nvim_create_autocmd("VimEnter", { once = true, callback = vim.schedule_wrap(function()
	require("nvpi.mux").prepare(function() integration.open(restore) end)
end) })
