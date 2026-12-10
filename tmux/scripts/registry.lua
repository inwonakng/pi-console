-- Shell and Node helpers use the same registry path and live-entry checks.
local root = vim.fs.dirname(vim.fs.dirname(vim.fs.dirname(debug.getinfo(1, "S").source:sub(2))))
vim.opt.runtimepath:prepend(root .. "/nvim")
local action, socket = arg[1], assert(arg[2], "Missing tmux socket")
local registry = assert(require("pi-integration.backends.tmux-registry")(socket))

local function tmux(args)
	local result = vim.system(vim.list_extend({ "tmux", "-S", socket }, args), { text = true }):wait(2000)
	assert(result.code == 0, vim.trim(result.stderr or "tmux command failed"))
	return result.stdout or ""
end

if action == "reserve" then
	local pane, pid, role, cwd = arg[3], tonumber(arg[4]), arg[5], arg[6]
	assert(registry:reserve(pane, pid, role, { cwd = cwd }))
elseif action == "overview" then
	-- Compare whole names inside tmux, so a user's title cannot inject a record.
	local managed = '#{||:#{==:#{window_name},Pi-Overview},#{||:#{==:#{window_name},󰕮 Overview},#{==:#{window_name},󰕮}}}'
	local panes = tmux({ "list-panes", "-s", "-t", "=" .. assert(arg[3]), "-f", "#{!=:#{pane_dead},1}",
		"-F", "#{window_id}\t#{pane_id}\t" .. managed })
	local entries = assert(registry:entries())
	for line in panes:gmatch("[^\n]+") do
		local pane = line:match("^@%d+\t(%%%d+)\t[01]$")
		local entry = entries[pane]
		if entry and entry.role == "overview" then io.write(line, "\n"); break end
	end
elseif action == "restore" then
	local panes = tmux({ "list-panes", "-a", "-f", "#{!=:#{pane_dead},1}",
		"-F", "#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_id}" })
	local entries = assert(registry:entries())
	local states = {}
	for line in panes:gmatch("[^\n]+") do
		local session, window, index, pane = line:match("^(.-)\t(%d+)\t(%d+)\t(%%%d+)$")
		local entry = entries[pane]
		if entry and entry.restore then table.insert(states, { session, window, index, entry.restore }) end
	end
	io.write(vim.json.encode(states), "\n")
else
	error("Unknown registry helper action: " .. tostring(action))
end
