local credentials = {
	token = vim.env.OSC7577_TOKEN,
	pid = tonumber(vim.env.NVPI_LAUNCHER_PID),
}
vim.env.OSC7577_TOKEN = nil
vim.env.NVPI_LAUNCHER_PID = nil
return credentials
