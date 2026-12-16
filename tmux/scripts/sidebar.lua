-- Invoked by toggle-sidebar.sh in a clean, short-lived Neovim Lua process.
local script_dir = vim.fs.dirname(debug.getinfo(1, "S").source:sub(2))
local layout = dofile(script_dir .. "/sidebar-layout.lua")
local app_root = vim.fs.dirname(vim.fs.dirname(script_dir))
vim.opt.runtimepath:prepend(app_root .. "/nvim")
local open_registry = require("pi-integration.backends.tmux-registry")
local sidebar_hook = require("pi-integration.backends.tmux-sidebar")

local function tmux(args)
	local command = { "tmux" }
	vim.list_extend(command, args)
	local result = vim.system(command, { text = true }):wait()
	assert(result.code == 0, vim.trim(result.stderr or "tmux command failed"))
	return vim.trim(result.stdout or "")
end

local function run(mode, target, companion)
	assert(mode == "toggle" or mode == "ensure" or mode == "reflow", "Invalid sidebar operation")
	assert(target and target:match("^[%%@]%d+$"), "Expected a tmux pane or window ID")
	assert(not companion or mode == "reflow" and companion:match("^%%%d+$"), "Expected a tmux sidebar pane ID")
	local window = tmux({ "display-message", "-p", "-t", target, "#{window_id}" })
	local registry = assert(open_registry(tmux({ "display-message", "-p", "-t", window, "#{socket_path}" })))
	local panes = tmux({ "list-panes", "-t", window, "-F", "#{pane_id}\t#{pane_dead}" })
	local entries = assert(registry:entries())
	local recorded = mode ~= "reflow" and sidebar_hook.recorded_pane(window, tmux)
	local sidebar, companion_present
	for pane, dead in panes:gmatch("(%%%d+)\t([01])") do
		if pane == companion then companion_present = true end
		local entry = dead == "0" and entries[pane]
		if sidebar_hook.is_companion(pane, recorded, entry) then
			assert(not sidebar, "Window contains multiple Pi sidebars; close the extra sidebar first")
			sidebar = pane
		end
	end
	if mode == "ensure" and sidebar then return end
	if mode == "reflow" and not sidebar then
		-- Restart handoff can temporarily leave a live pane unregistered.
		if companion and not companion_present then tmux({ "set-hook", "-wu", "-t", window, sidebar_hook.hook }) end
		return
	end
	local root = layout.parse(tmux({ "display-message", "-p", "-t", window, "#{window_layout}" }))
	if mode == "toggle" and sidebar then
		local content = layout.remove(root, tonumber(sidebar:sub(2)))
		assert(content, "Cannot remove the only pane in a window")
		tmux({ "set-hook", "-wu", "-t", window, sidebar_hook.hook })
		tmux({ "kill-pane", "-t", sidebar })
		tmux({ "select-layout", "-t", window, layout.serialize(content) })
		return
	end
	if mode == "reflow" then
		-- Respect user rearrangements: only pin the width while the sidebar is
		-- still a full-height left sibling of the content tree.
		if tmux({ "display-message", "-p", "-t", window, "#{window_zoomed_flag}" }) == "1"
			or root.kind ~= "{" or root.children[1].id ~= tonumber(sidebar:sub(2)) then
			return
		end
		local content = root.children[2]
		if #root.children > 2 then
			-- tmux flattens a horizontal split of a single content pane into
			-- root siblings. Resize those siblings as one region without
			-- changing the tree or the user's new split arrangement.
			content = {
				w = root.w - root.children[1].w - 1, h = root.h,
				x = root.children[2].x, y = root.y, kind = "{", children = {},
			}
			for i = 2, #root.children do
				table.insert(content.children, root.children[i])
			end
		end
		local min_w = layout.minimum(content)
		local width = math.min(34, math.floor(root.w / 3), root.w - min_w - 1)
		if width < 2 or width == root.children[1].w then
			return
		end
		layout.resize(content, root.w - width - 1, root.h, root.x + width + 1, root.y)
		root.children[1].w = width
		tmux({ "select-layout", "-t", window, layout.serialize(root) })
		return
	end

	local min_w = layout.minimum(root)
	local width = math.min(34, math.floor(root.w / 3), root.w - min_w - 1)
	assert(width >= 20, "Terminal is too narrow for the Pi sidebar (needs 20 columns plus the existing panes)")
	-- Check all subtree minimums before creating a process or modifying panes.
	layout.add(vim.deepcopy(root), 0, width)
	local cwd = tmux({ "display-message", "-p", "-t", target, "#{pane_current_path}" })
	local launch = { "split-window", mode == "toggle" and "-fhb" or "-fhbd", "-l", tostring(width), "-P", "-F", "#{pane_id}\t#{pane_pid}",
		"-e", "PI_CONSOLE_SIDEBAR_COMPANION=1", "-t", target, "-c", cwd, "bash", app_root .. "/bin/pi-console", "--sidebar" }
	local created, pid = tmux(launch):match("^(%%%d+)\t(%d+)$")
	assert(created, "tmux did not return the sidebar pane ID and PID")
	local ok, err = pcall(function()
		assert(registry:reserve(created, tonumber(pid), "sidebar", { companion = true }))
		tmux({ "select-layout", "-t", window, layout.serialize(layout.add(root, tonumber(created:sub(2)), width)) })
		local reflow = "bash " .. vim.fn.shellescape(script_dir .. "/toggle-sidebar.sh") .. " --reflow " .. window .. " " .. created
		tmux({ "set-hook", "-w", "-t", window, sidebar_hook.hook, "run-shell -b " .. vim.fn.shellescape(reflow) })
	end)
	if not ok then
		-- Roll back only the pane we just created; never touch existing processes.
		pcall(tmux, { "kill-pane", "-t", created })
		error(err)
	end
end

local ok, err = pcall(run, arg[1], arg[2], arg[3])
if not ok then
	local message = "Pi sidebar: " .. tostring(err)
	io.stderr:write(message .. "\n")
	pcall(tmux, { "display-message", message })
	os.exit(1)
end
