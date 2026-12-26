local json = require("pi-integration.utils.json")
local open_registry = require("pi-integration.backends.tmux-registry")
local tabs = require("pi-integration.backends.tmux-tabs")
local input = require("pi-integration.backends.tmux-input")
local sidebar = require("pi-integration.backends.tmux-sidebar")
local M = { pane = vim.env.TMUX_PANE, register_enter = input.register }
local socket = (vim.env.TMUX or ""):match("^(.*),%d+,%d+$")
local tab_option = "@pi_console_tab"
local launch_service = require("pi-integration.mux.launch")
local owner_window, presentation, pending_refresh, retry_refresh

if socket and M.pane and vim.fn.executable("tmux") == 1 then
	M.registry = open_registry(socket)
	M.sidebar_companion = vim.env.PI_CONSOLE_SIDEBAR_COMPANION == "1"
	vim.env.PI_CONSOLE_SIDEBAR_COMPANION = nil
end

function M.available()
	return M.registry ~= nil
end

local function command_result(result, raw)
	if result.code ~= 0 then
		local message = vim.trim(result.stderr or "")
		return nil, message ~= "" and message or ("tmux exited with code " .. tostring(result.code))
	end
	return raw and (result.stdout or "") or vim.trim(result.stdout or "")
end

local function run_sync(argv, raw)
	local ok, process = pcall(vim.system, argv, { text = true })
	if not ok then return nil, tostring(process) end
	return command_result(process:wait(2000), raw)
end

local function command(args, raw)
	return run_sync(vim.list_extend({ "tmux", "-S", socket }, args), raw)
end

local function command_async(args, callback)
	local argv = vim.list_extend({ "tmux", "-S", socket }, args)
	local ok, process = pcall(vim.system, argv, { text = true, timeout = 2000 }, vim.schedule_wrap(function(result)
		callback(command_result(result))
	end))
	if not ok then vim.schedule(function() callback(nil, tostring(process)) end) end
end

local list_args = { "list-panes", "-a", "-F", "#{pane_id}\t#{session_id}\t#{window_id}\t#{pane_dead}" }

local function parse_live_panes(output)
	local live = {}
	for line in output:gmatch("[^\n]+") do
		local pane, session, window = line:match("^(%%%d+)\t(%$%d+)\t(@%d+)\t0$")
		-- Linked windows can appear in several sessions. Use the first placement.
		if pane and not live[pane] then live[pane] = "tmux " .. session .. ":" .. window .. "." .. pane end
	end
	return live
end

function M.live_panes()
	local output, err = command(list_args)
	return output and parse_live_panes(output) or nil, err
end

function M.live_panes_async(callback)
	command_async(list_args, function(output, err)
		callback(output and parse_live_panes(output) or nil, err)
	end)
end

function M.is_focused()
	local output, err = command({ "list-clients", "-F", "#{pane_id}\t#{client_flags}\t#{client_control_mode}" })
	if not output then
		return nil, err
	end
	for line in output:gmatch("[^\n]+") do
		local pane, flags, control = line:match("^(%%%d+)\t(.-)\t([01])$")
		if pane == M.pane and control == "0" and ("," .. flags .. ","):find(",focused,", 1, true) then
			return true
		end
	end
	return false
end

-- Keyboard focus excludes visible inactive splits. Match every ordinary
-- client's window instead, including linked windows in other sessions.
function M.is_visible_async(callback)
	local argv = { "tmux", "-S", socket, "display-message", "-p", "-t", M.pane,
		"pane\t#{window_id}\t#{pane_active}\t#{window_zoomed_flag}",
		";", "list-clients", "-F", "client\t#{window_id}\t#{client_control_mode}\t#{client_flags}" }
	local ok, process = pcall(vim.system, argv, { text = true, timeout = 2000 }, vim.schedule_wrap(function(result)
		local output, err = command_result(result, true)
		if not output then callback(nil, err); return end
		local window, active, zoomed = output:match("pane\t(@%d+)\t([01])\t([01])")
		if not window then callback(nil, "Missing tmux pane visibility"); return end
		if zoomed == "1" and active ~= "1" then callback(false); return end
		for line in output:gmatch("[^\n]+") do
			local viewed, control, flags = line:match("^client\t(@%d+)\t([01])\t(.*)$")
			if viewed == window and control == "0" and not ("," .. flags .. ","):find(",suspended,", 1, true) then
				callback(true); return
			end
		end
		callback(false)
	end))
	if not ok then vim.schedule(function() callback(nil, tostring(process)) end) end
end

-- For actions that focus a pane after a reply: the client that pressed Enter now.
function M.keep_client()
	local context = input.client()
	return function(fn) return input.with_client(context, fn) end
end

function M.focus(id)
	if not id:match("^%%%d+$") then
		return nil, "Invalid tmux pane ID"
	end
	-- Resolve the window again: the pane may have moved since the last refresh.
	local target, err = command({ "display-message", "-p", "-t", id, "#{session_id}\t#{window_id}\t#{pane_dead}" })
	if not target then
		return nil, "That pane is no longer open: " .. (err or "")
	end
	local session, window, dead = target:match("^(%$%d+)\t(@%d+)\t(%d)$")
	if not session or dead == "1" then
		return nil, "That pane is no longer open"
	end
	local source = command({ "display-message", "-p", "-t", M.pane, "#{session_id}" })
	if source ~= session then
		local context = input.client()
		local clients, client_err = command({ "list-clients", "-F", "#{client_name}\t#{client_pid}\t#{session_id}\t#{pane_id}" })
		if not clients then
			return nil, client_err
		end
		local matches = {}
		for line in clients:gmatch("[^\n]+") do
			local name, pid, client_session, pane = line:match("^(.-)\t(%d+)\t(%$%d+)\t(%%%d+)$")
			if client_session == source and (not context or context.name == name
				and context.pid == tonumber(pid) and context.pane == pane and pane == M.pane) then
				table.insert(matches, name)
			end
		end
		if #matches ~= 1 then
			return nil, context and "The initiating tmux client is no longer viewing this pane"
				or "Cannot identify a unique tmux client to switch between sessions"
		end
		-- A popup must hand navigation back to its outer client when the
		-- destination contains that popup, rather than displaying itself.
		local switched, switch_err = run_sync({
			"bash", vim.g.pi_console_root .. "/tmux/scripts/popup-client.sh", "--switch",
			socket, matches[1], session,
		})
		if not switched then
			return nil, switch_err
		end
	end
	return command({ "select-window", "-t", session .. ":" .. window, ";", "select-pane", "-t", id })
end

-- Remove only sidebar companions when this is the window's sole content pane.
function M.close_sidebar()
	local panes = command({ "list-panes", "-t", M.pane, "-F", "#{pane_id}\t#{pane_dead}" })
	if not panes then return end
	local entries = M.registry:entries() or {}
	local recorded = sidebar.recorded_pane(M.pane, command)
	local sidebars = {}
	for line in panes:gmatch("[^\n]+") do
		local pane, dead = line:match("^(%%%d+)\t([01])$")
		if pane and pane ~= M.pane then
			local entry = dead == "0" and entries[pane]
			if not sidebar.is_companion(pane, recorded, entry) then return end
			table.insert(sidebars, pane)
		end
	end
	if #sidebars > 0 then command({ "set-hook", "-wu", "-t", M.pane, sidebar.hook }) end
	for _, pane in ipairs(sidebars) do command({ "kill-pane", "-t", pane }) end
end

local function launch_window(args, env, entry, callback)
	if next(env) then
		local command_args = { "env" }
		for key, value in pairs(env) do table.insert(command_args, key .. "=" .. value) end
		args = vim.list_extend(command_args, args)
	end
	local shell_command = table.concat(vim.tbl_map(vim.fn.shellescape, args), " ")
	-- This is a local frontend; an owner's cwd is never a local tmux path.
	local cwd = vim.fn.getcwd()
	command_async({ "display-message", "-p", "-t", M.pane, "#{session_id}" }, function(session, session_err)
		if not session then callback(nil, session_err); return end
		local name = "New Session"
		command_async({ "new-window", "-d", "-P", "-F", "#{pane_id}\t#{pane_pid}", "-t", session .. ":", "-n", name, "-c", cwd, shell_command }, function(target, err)
			if not target then callback(nil, err); return end
			local pane, pid = target:match("^(%%%d+)\t(%d+)$")
			if not pane then callback(nil, "Could not identify the new conversation pane"); return end
			-- Reserve before focusing; readers prefer a published editor over a launcher.
			entry.cwd = cwd
			local reserved, reserve_err = M.registry:reserve(pane, tonumber(pid), "conversation", entry)
			if not reserved then
				require("pi-integration.logs").notify("Window opened, but could not reserve the pane: " .. tostring(reserve_err), vim.log.levels.WARN)
			end
			command_async({
				"set-option", "-wqo", "-t", pane, tab_option, json.encode({ pane = pane, name = name }),
				";", "select-window", "-t", pane, ";", "select-pane", "-t", pane,
			}, function(ok, select_err) callback(ok and pane, select_err) end)
		end)
	end)
end

function M.launch_service(...)
	return launch_service(launch_window, ...)
end

function M.start_overview()
	local marked, err = command({
		"set-option", "-wF", "-t", M.pane, "window-status-style", "#{window-status-style},fg=#42D9F3",
		";", "set-option", "-wF", "-t", M.pane, "window-status-current-style", "#{window-status-current-style},fg=#42D9F3",
	})
	if not marked then return nil, err end
	return true
end

local function refresh_window(run, reconcile)
	if reconcile then
		local installed, err = tabs.install_hooks(run)
		if not installed then return nil, err end
	end
	local window, err = run({ "display-message", "-p", "-t", M.pane, "#{window_id}" })
	if not window then return nil, err end
	local moved = owner_window ~= window
	if owner_window and moved then tabs.refresh(owner_window, run, M.registry) end
	owner_window = window
	if reconcile or moved then return tabs.refresh(window, run, M.registry) end
	return true
end

function M.refresh_presentation(reconcile)
	-- A single worker sees the newest registry data, not a queue of snapshots.
	if presentation then
		pending_refresh = reconcile or pending_refresh or false
		return
	end
	reconcile = reconcile or retry_refresh
	local update = {}
	presentation = update
	update.thread = coroutine.create(function()
		local refreshed = refresh_window(function(args, raw)
			-- Shutdown drains the worker before restoring window formats.
			if presentation ~= update then return command(args, raw) end
			return command_result(coroutine.yield(args), raw)
		end, reconcile)
		retry_refresh = not refreshed
	end)
	local function advance(...)
		if presentation ~= update then return end
		local ok, args = coroutine.resume(update.thread, ...)
		if not ok or coroutine.status(update.thread) == "dead" then
			presentation = nil
			if not ok then error(args) end
			local pending = pending_refresh
			pending_refresh = nil
			if pending ~= nil then M.refresh_presentation(pending) end
			return
		end
		local argv = vim.list_extend({ "tmux", "-S", socket }, args)
		local started, process = pcall(vim.system, argv, { text = true, timeout = 2000 }, vim.schedule_wrap(function(result)
			advance(result)
		end))
		if not started then
			presentation = nil
			error(process)
		end
		update.process = process
	end
	advance()
end

function M.clear_presentation()
	local update = presentation
	presentation, pending_refresh = nil, nil
	if update and update.process then
		local ok, err = coroutine.resume(update.thread, update.process:wait(2000))
		if not ok then require("pi-integration.logs").notify(tostring(err), vim.log.levels.ERROR) end
	end
	if owner_window then tabs.refresh(owner_window, command, M.registry) end
	owner_window, retry_refresh = nil, nil
end

local function launcher_action(launcher, action, callback, pane)
	vim.system({ "bash", launcher, "tmux", action, pane or M.pane }, { text = true }, vim.schedule_wrap(function(result)
		callback(command_result(result))
	end))
end

function M.open_overview(launcher, callback) launcher_action(launcher, "overview", callback) end
function M.toggle_sidebar(launcher, callback) launcher_action(launcher, "sidebar", callback) end
function M.ensure_sidebar(launcher, pane, callback) launcher_action(launcher, "ensure-sidebar", callback, pane) end

return M
