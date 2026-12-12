local source = debug.getinfo(1, "S").source:gsub("^@", "")
local root = assert(source:match("^(/.*)/rex/pi%-console%.lua$"), "Load pi-console.lua by absolute path")
local launcher = root .. "/bin/pi-console"

local flags = {
	["--resume"] = { "drop", values = 1 }, ["--new"] = "drop",
	["--expected-host"] = { "keep", values = 1 }, ["--remote"] = { "keep", values = 1 },
	["--root"] = { "keep", values = 1 }, ["--cwd"] = { "keep", values = 1 },
	["--rex-host"] = { "keep", values = 1 },
}
rex.set("resume.trust.pi-console-resume", { command = { launcher, "--resume", rex.match.uuid }, flags = flags })
rex.set("resume.trust.pi-console-overview", { command = { launcher, "--overview" }, flags = flags })
rex.set("resume.trust.pi-console-sidebar", { command = { launcher, "--sidebar" }, flags = flags })
rex.set("resume.trust.pi-console-unstarted", { command = { launcher }, flags = flags })

local function file_path(value)
	if type(value) ~= "string" then return end
	local path = (value:match("^file://[^/]*(/.*)$") or value):gsub("%%(%x%x)", function(hex)
		return string.char(tonumber(hex, 16))
	end)
	if path:sub(1, 1) == "/" then return path end
	return nil
end

-- With ctx.server set, rex.call goes to the server that holds the window.
local function remote_terminal(ctx)
	local status, err = rex.call("server.status")
	if not status then error(err, 0) end
	local function method(name)
		return rex.call("block.method", { session_id = ctx.session_id, block_id = ctx.block_id, method = name })
	end
	local reported = method("pwd")
	local cwd = file_path(reported and reported.pwd)
	if not cwd then
		local process = method("process") or {}
		cwd = file_path(type(process.foreground) == "table" and process.foreground.cwd)
			or file_path(type(process.child) == "table" and process.child.cwd) or file_path(process.home)
	end
	if not cwd then error("Could not find the remote terminal's directory", 0) end
	return status.host_id, cwd
end

local function run(ctx, subcommand)
	if not ctx.block_id then error("Pi Console needs a focused Rex block", 0) end
	local env = { PI_CONSOLE_REX_CLIENT_STEP = "1", TMUX = false }
	if ctx.server then
		if subcommand == "sidebar" then error("The Pi Console sidebar needs a window on this machine's Rex server", 0) end
		-- rex.exec runs here, so the helper reaches this machine's Rex server by default.
		env.PI_CONSOLE_REX_REMOTE = "1"
		if subcommand == "new" then env.PI_CONSOLE_REX_SOURCE_HOST, env.PI_CONSOLE_REX_SOURCE_CWD = remote_terminal(ctx) end
	else
		-- rex.exec does not export the address of the server running the action.
		local status, err = rex.call("server.status")
		if not status then error(err, 0) end
		for _, listener in ipairs(status.listeners or {}) do
			if listener.transport == "unix" then
				env.REX_SERVER = listener.endpoint
				if listener.primary then break end
			end
		end
		if not env.REX_SERVER then error("Pi Console needs a local Rex Unix socket", 0) end
	end
	local result, exec_err = rex.exec({ "/bin/bash", launcher, "rex", subcommand, ctx.block_id }, {
		env = env,
		timeout = 3,
	})
	if not result then error(exec_err, 0) end
	if not result.ok then
		local message = (result.stderr or ""):gsub("%s+$", "")
		error(message ~= "" and message or "Pi Console helper failed (exit " .. tostring(result.code) .. ")", 0)
	end
	if result.stdout == "" then return end
	local step, step_err = rex.json.decode(result.stdout)
	if not step then error(step_err, 0) end
	-- Let the invoking app finish the config action before it handles navigation.
	if step.select then rex.client.queue("session.select", step.select)
	elseif step.back then rex.client.queue("client.navigate.back") end
end

local function bind(key, subcommand, title)
	local name = "pi_console_" .. subcommand
	rex.action{ name = name, title = title, run = function(ctx) run(ctx, subcommand) end }
	rex.bind("leader/" .. key, name)
end

bind("g", "toggle", "Switch to Pi Console Agents or Go Back")
bind("shift+g", "new", "New Pi Console Conversation")
bind("o", "overview", "Open Pi Console Overview")
bind("ctrl+o", "sidebar", "Toggle Pi Console Sidebar")
