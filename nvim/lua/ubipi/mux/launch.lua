local json = require("ubipi.utils.json")
local pending = {}

return function(launch_window, launcher, target, thread_id, cwd, project_id, options)
	-- Run the launcher directly: Rex on macOS renames a leading bash to -bash,
	-- then no longer recognizes the launcher and refuses to restore the window.
	local args, env = { launcher }, {}
	local draft = options and options.initial_draft_file
	if draft then
		env.UBIPI_INITIAL_DRAFT_FILE = draft
		-- Clean up even if the launcher exits before Neovim consumes the file.
		args = { "bash", "-c", [[trap 'rm -f -- "$UBIPI_INITIAL_DRAFT_FILE"' EXIT; bash "$@"]], "bash", launcher }
	elseif not thread_id then
		env.UBIPI_INITIAL_PROJECT = project_id
		-- Copied from another thread; pending in the new window until its first message.
		local model = options and options.model
		if model then
			env.UBIPI_INITIAL_SETTINGS = json.encode({
				["model.set"] = { provider = model.provider, modelId = model.id },
				["thinking.set"] = options.thinking_level and { level = options.thinking_level } or nil,
			})
		end
	end
	if thread_id then vim.list_extend(args, { "--resume", thread_id })
	else
		if not cwd or cwd == "" then return nil, "New thread requires a directory on the selected host" end
		vim.list_extend(args, { "--new", "--cwd", cwd })
	end
	if target.expected_host then vim.list_extend(args, { "--expected-host", target.expected_host }) end
	if target.service_remote then vim.list_extend(args, { "--remote", target.service_remote })
	elseif target.service_root then vim.list_extend(args, { "--root", target.service_root }) end

	-- Keep repeated selections from racing the asynchronous pane reservation.
	local key = thread_id and json.encode({ target.service_remote or "", target.service_root or "", thread_id })
	if key and pending[key] then
		if draft then return nil, "A window is already opening for this thread" end
		return true
	end
	if key then pending[key] = true end
	launch_window(args, env, { host_id = target.expected_host, thread_id = thread_id, cwd = cwd,
		intended_project = not thread_id and project_id or nil }, function(pane, err)
		if key then pending[key] = nil end
		if pane then
			if options and options.on_open then options.on_open(pane) end
		else
			if options and options.on_error then options.on_error(err)
			else require("ubipi.logs").notify(err, vim.log.levels.ERROR) end
		end
	end)
	return true -- The launch was accepted; asynchronous failures are reported above.
end
