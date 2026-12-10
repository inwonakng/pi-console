-- Build restore argv on selection changes, not on every save or heartbeat.
local M = {}
local last_state, last_argv

local function launcher_for(launcher, rex)
	local root = vim.fs.dirname(vim.fs.dirname(launcher))
	local versions = vim.fs.dirname(root)
	if vim.fs.basename(versions) ~= "versions" then return launcher end
	local marker = io.open(vim.fs.joinpath(root, ".pi-console-install"), "r")
	if not marker then return launcher end
	local contents = marker:read("*a")
	marker:close()
	-- Rex trust rules match the install selection path for both channels.
	-- For tmux, only dev frontends follow updates/rollback.
	if rex or ("\n" .. contents .. "\n"):find("\nchannel=dev\n", 1, true) then
		return vim.fs.joinpath(vim.fs.dirname(versions), "current", "bin", "pi-console")
	end
	return launcher
end

function M.argv(config, session_id, cwd, rex)
	local state = { launcher = config.launcher, role = config.role, session_id = session_id,
		cwd = cwd, rex = rex, service_remote = config.service_remote, service_root = config.service_root,
		expected_host = config.expected_host }
	if vim.deep_equal(last_state, state) then return last_argv end
	last_state, last_argv = state, nil
	if type(state.launcher) ~= "string" or state.launcher:sub(1, 1) ~= "/" then return end
	local args = { launcher_for(state.launcher, state.rex) }
	if state.role == "overview" or state.role == "sidebar" then table.insert(args, "--" .. state.role)
	elseif state.role ~= "conversation" then return
	elseif session_id then vim.list_extend(args, { "--resume", session_id }) end
	for _, item in ipairs({ { "service_remote", "--remote" }, { "service_root", "--root" },
		{ "expected_host", "--expected-host" }, { "cwd", "--cwd" } }) do
		local value = state[item[1]]
		if value and value ~= "" then vim.list_extend(args, { item[2], value }) end
	end
	-- These delimiters cannot be represented in resurrect's layout format.
	for _, value in ipairs(args) do
		if type(value) ~= "string" or value:find("[\r\n\t%z]") then return end
	end
	last_argv = args
	return args
end

return M
