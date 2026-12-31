local build_info = require("ubipi.build-info")

vim.api.nvim_create_user_command("UbipiVersion", function()
	local build = build_info.snapshot()
	vim.api.nvim_echo({ { "Startup build: " .. build_info.detail_text(build)
		.. "\nInstallation: " .. (build.app_root ~= "" and build.app_root or "unknown") } }, true, {})
end, { desc = "Show the running ubipi startup build and installation path" })

local function set_clipboard(text)
	vim.fn.setreg("+", text)
	print(text)
end

local function file_path(relative)
	do
		local buf = vim.api.nvim_get_current_buf()
		local resource = require("ubipi.service-resources").for_buffer(buf)
		local review_path = vim.b[buf].ubipi_review_path
		if resource or review_path or vim.b[buf].ubipi_review_host or vim.api.nvim_buf_get_name(buf):match("^ubipi://") then
			local path = resource and resource.path or review_path
			if type(path) ~= "string" or path == "" then
				require("ubipi.logs").notify("This buffer has no source path to copy.", vim.log.levels.WARN, { title = "ubipi" })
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

vim.api.nvim_create_user_command("UbipiLogs", function()
	if vim.g.ubipi_overview then require("ubipi.logs").show()
	else require("ubipi").show_logs() end
end, { desc = "Show ubipi client log" })

if vim.g.ubipi_overview then
	return
end

vim.api.nvim_create_user_command("UbipiCommand", function()
	require("ubipi").pick_command()
end, { desc = "Run a Pi extension command, or insert a template/skill" })

vim.api.nvim_create_user_command("UbipiCd", function(opts)
	require("ubipi").change_cwd(opts.args ~= "" and opts.args or nil)
end, { nargs = "?", desc = "Start a new thread in a directory on the selected host" })

vim.api.nvim_create_user_command("UbipiRestartThread", function()
	require("ubipi").restart()
end, { desc = "Restart thread process" })

vim.api.nvim_create_user_command("UbipiRestart", function()
	require("ubipi").restart_frontend()
end, { desc = "Restart frontend" })

vim.api.nvim_create_user_command("UbipiSide", function()
	require("ubipi").toggle_side()
end, { desc = "Toggle the side chat" })

vim.api.nvim_create_user_command("UbipiSides", function()
	require("ubipi").pick_side()
end, { desc = "Pick or delete a side chat" })

vim.api.nvim_create_user_command("UbipiSideNew", function()
	require("ubipi").new_side()
end, { desc = "Start a new side chat with fresh main context" })

vim.api.nvim_create_user_command("UbipiSideAbort", function()
	require("ubipi").abort_side()
end, { desc = "Abort only the side chat" })
