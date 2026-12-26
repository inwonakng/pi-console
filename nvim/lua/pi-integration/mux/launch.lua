local json = require("pi-integration.utils.json")
local pending = {}

return function(launch_window, launcher, target, session_id, cwd, project_id, options)
	-- Run the launcher directly: Rex on macOS renames a leading bash to -bash,
	-- then no longer recognizes the launcher and refuses to restore the window.
	local args, env = { launcher }, {}
	local draft = options and options.initial_draft_file
	if draft then
		env.PI_CONSOLE_INITIAL_DRAFT_FILE = draft
		-- Clean up even if the launcher exits before Neovim consumes the file.
		args = { "bash", "-c", [[trap 'rm -f -- "$PI_CONSOLE_INITIAL_DRAFT_FILE"' EXIT; bash "$@"]], "bash", launcher }
	elseif not session_id and project_id then
		env.PI_CONSOLE_INITIAL_PROJECT = project_id
	end
	if session_id then vim.list_extend(args, { "--resume", session_id })
	else
		if not cwd or cwd == "" then return nil, "New conversation requires a directory on the selected host" end
		vim.list_extend(args, { "--new", "--cwd", cwd })
	end
	if target.expected_host then vim.list_extend(args, { "--expected-host", target.expected_host }) end
	if target.service_remote then vim.list_extend(args, { "--remote", target.service_remote })
	elseif target.service_root then vim.list_extend(args, { "--root", target.service_root }) end

	-- Keep repeated selections from racing the asynchronous pane reservation.
	local key = session_id and json.encode({ target.service_remote or "", target.service_root or "", session_id })
	if key and pending[key] then
		if draft then return nil, "A window is already opening for this conversation" end
		return true
	end
	if key then pending[key] = true end
	launch_window(args, env, { host_id = target.expected_host, session_id = session_id, cwd = cwd,
		intended_project = not session_id and project_id or nil }, function(pane, err)
		if key then pending[key] = nil end
		if pane then
			if options and options.on_open then options.on_open(pane) end
		else
			if options and options.on_error then options.on_error(err)
			else require("pi-integration.logs").notify(err, vim.log.levels.ERROR) end
		end
	end)
	return true -- The launch was accepted; asynchronous failures are reported above.
end
