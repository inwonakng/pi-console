local credentials = {
	token = vim.env.OSC7577_TOKEN,
	pid = tonumber(vim.env.UBIPI_LAUNCHER_PID),
}
vim.env.OSC7577_TOKEN = nil
vim.env.UBIPI_LAUNCHER_PID = nil
return credentials
