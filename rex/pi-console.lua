local source = debug.getinfo(1, "S").source:gsub("^@", "")
local root = assert(source:match("^(/.*)/rex/pi%-console%.lua$"), "Load pi-console.lua by absolute path")
local launcher = root .. "/bin/pi-console"

local flags = {
	["--resume"] = { "drop", values = 1 }, ["--new"] = "drop",
	["--expected-host"] = { "keep", values = 1 }, ["--remote"] = { "keep", values = 1 },
	["--root"] = { "keep", values = 1 }, ["--cwd"] = { "keep", values = 1 },
}
rex.set("resume.trust.pi-console-resume", { command = { launcher, "--resume", rex.match.uuid }, flags = flags })
rex.set("resume.trust.pi-console-overview", { command = { launcher, "--overview" }, flags = flags })
rex.set("resume.trust.pi-console-sidebar", { command = { launcher, "--sidebar" }, flags = flags })
rex.set("resume.trust.pi-console-unstarted", { command = { launcher }, flags = flags })

local function run(ctx, subcommand)
	if not ctx.block_id then error("Pi Console needs a focused Rex block", 0) end
	if ctx.server then error("Pi Console supports local Rex servers only", 0) end
	-- rex.exec does not export the address of the server running the action.
	local status, err = rex.call("server.status")
	if not status then error(err, 0) end
	local endpoint
	for _, listener in ipairs(status.listeners or {}) do
		if listener.transport == "unix" then
			endpoint = listener.endpoint
			if listener.primary then break end
		end
	end
	if not endpoint then error("Pi Console needs a local Rex Unix socket", 0) end
	local result, exec_err = rex.exec({ "/bin/bash", launcher, "rex", subcommand, ctx.block_id }, {
		env = { REX_SERVER = endpoint, REX_CLIENT = os.getenv("REX_CLIENT") or ctx.client_id or false, TMUX = false },
		timeout = 3,
	})
	if not result then error(exec_err, 0) end
	if not result.ok then
		local message = (result.stderr or ""):gsub("%s+$", "")
		error(message ~= "" and message or "Pi Console helper failed (exit " .. tostring(result.code) .. ")", 0)
	end
end

local function bind(key, subcommand, title)
	local name = "pi_console_" .. subcommand
	rex.action{ name = name, title = title, run = function(ctx) run(ctx, subcommand) end }
	rex.bind("leader/" .. key, name)
end

bind("g", "toggle", "Switch to Pi Console Agents or Go Back")
bind("shift+g", "new", "New Pi Console Conversation")
bind("o", "overview", "Open Pi Console Overview")
bind("shift+o", "sidebar", "Toggle Pi Console Sidebar")
