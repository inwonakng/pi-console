local build_info = require("nvpi.build-info")

vim.api.nvim_create_user_command("NvpiVersion", function()
	local build = build_info.snapshot()
	vim.api.nvim_echo({ { "Startup build: " .. build_info.detail_text(build)
		.. "\nInstallation: " .. (build.app_root ~= "" and build.app_root or "unknown") } }, true, {})
end, { desc = "Show the running nvpi startup build and installation path" })

local function set_clipboard(text)
	vim.fn.setreg("+", text)
	print(text)
end

local function file_path(relative)
	do
		local buf = vim.api.nvim_get_current_buf()
		local resource = require("nvpi.service-resources").for_buffer(buf)
		local review_path = vim.b[buf].nvpi_review_path
		if resource or review_path or vim.b[buf].nvpi_review_host or vim.api.nvim_buf_get_name(buf):match("^nvpi://") then
			local path = resource and resource.path or review_path
			if type(path) ~= "string" or path == "" then
				require("nvpi.logs").notify("This buffer has no source path to copy.", vim.log.levels.WARN, { title = "nvpi" })
				return nil
			end
			return path
		end
	end
	local path = vim.fn.expand("%:p")
	if relative then path = vim.fn.fnamemodify(path, ":." .. vim.fn.getcwd() .. ":~:.") end
	return path
end

vim.api.nvim_create_user_command("YankFilePath", function()
	local path = file_path(false)
	if path then set_clipboard(path) end
end, {})

vim.api.nvim_create_user_command("PackUpdate", function()
	vim.pack.update()
end, {})

vim.api.nvim_create_user_command("YankRelativeFilePath", function()
	local path = file_path(true)
	if path then set_clipboard(path) end
end, {})

local function yank_location(opts)
	local path = file_path(not opts.absolute)
	if not path then return end

	local location = path .. ":" .. opts.line1
	if opts.line2 ~= opts.line1 then
		location = location .. "-" .. opts.line2
	end
	set_clipboard(location)
end

vim.api.nvim_create_user_command("YankThisLocation", function(opts)
	yank_location({
		absolute = false,
		line1 = opts.line1,
		line2 = opts.line2,
	})
end, { range = true })

vim.api.nvim_create_user_command("YankThisAbsoluteLocation", function(opts)
	yank_location({
		absolute = true,
		line1 = opts.line1,
		line2 = opts.line2,
	})
end, { range = true })

vim.api.nvim_create_user_command("NvpiLogs", function()
	if vim.g.nvpi_overview then require("nvpi.logs").show()
	else require("nvpi").show_logs() end
end, { desc = "Show nvpi client log" })

if vim.g.nvpi_overview then
	return
end

vim.api.nvim_create_user_command("NvpiCommand", function()
	require("nvpi").pick_command()
end, { desc = "Pick a Pi slash command/template/skill" })

vim.api.nvim_create_user_command("NvpiCd", function(opts)
	require("nvpi").change_cwd(opts.args ~= "" and opts.args or nil)
end, { nargs = "?", desc = "Start a new conversation in a directory on the selected host" })

vim.api.nvim_create_user_command("NvpiRestartThread", function()
	require("nvpi").restart()
end, { desc = "Restart conversation worker" })

vim.api.nvim_create_user_command("NvpiRestart", function()
	require("nvpi").restart_console()
end, { desc = "Restart frontend" })

vim.api.nvim_create_user_command("NvpiSide", function()
	require("nvpi").toggle_side()
end, { desc = "Toggle the side conversation" })

vim.api.nvim_create_user_command("NvpiSides", function()
	require("nvpi").pick_side()
end, { desc = "Pick or delete a side chat" })

vim.api.nvim_create_user_command("NvpiSideNew", function()
	require("nvpi").new_side()
end, { desc = "Start a new side conversation with fresh main context" })

vim.api.nvim_create_user_command("NvpiSideAbort", function()
	require("nvpi").abort_side()
end, { desc = "Abort only the side conversation" })
