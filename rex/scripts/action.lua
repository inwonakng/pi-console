local app_root = vim.fs.dirname(vim.fs.dirname(vim.fs.dirname(debug.getinfo(1, "S").source:sub(2))))
vim.opt.runtimepath:prepend(app_root .. "/nvim")
local uv = vim.uv
local json = require("ubipi.utils.json")
local client = require("ubipi.backends.rex-client")
local Registry = require("ubipi.mux.registry")
local executable, launcher, action, block = unpack(arg)
local label = vim.env.UBIPI_TMUX_SESSION
-- The invoking window is on another Rex server; only the ubipi session is here.
local remote = vim.env.UBIPI_REX_REMOTE == "1"
local command = { executable, "--autostart=false" }
if (vim.env.REX_SERVER or "") ~= "" then
	vim.list_extend(command, { "--server", vim.env.REX_SERVER })
end

local function api(method, args)
	local argv = vim.list_extend(vim.list_slice(command), { "api", "call", method, json.encode(args or vim.empty_dict()) })
	local result = vim.system(argv, { text = true }):wait(method == "client.perform" and 1600 or 500)
	if result.code ~= 0 then
		local message = vim.trim(result.stderr or "")
		return nil, message ~= "" and message or (method .. " failed (exit " .. result.code .. ")")
	end
	return json.decode_object(result.stdout), "Invalid JSON response to " .. method
end

local function must(value, err)
	if not value then error(err, 0) end
	return value
end

local function locked(registry, key, run)
	must(registry:check_dirs(true))
	local path = vim.fs.joinpath(registry.path, "lock-" .. vim.fn.sha256(key))
	local deadline = uv.hrtime() + 450 * 1000000
	while true do
		local acquired, err, code = uv.fs_mkdir(path, 448)
		if acquired then break end
		must(code == "EEXIST", err)
		must(uv.hrtime() < deadline, "Another ubipi action is still running; try again")
		-- A killed helper can leave its directory behind. Give live helpers
		-- longer than either caller's timeout before treating it as stale.
		local stat = uv.fs_lstat(path)
		if not (stat and stat.type == "directory" and os.time() - stat.mtime.sec > 10 and uv.fs_rmdir(path)) then
			uv.sleep(15)
		end
	end
	local ok, result = pcall(run)
	local released, err = uv.fs_rmdir(path)
	must(ok, result)
	must(released, err)
	return result
end

local function block_method(session, id, method)
	return api("block.method", { session_id = session, block_id = id, method = method })
end

local function local_directory(path)
	if type(path) ~= "string" then return end
	path = path:gsub("^file://localhost/", "file:///")
	if path:match("^file:///") then path = vim.uri_to_fname(path) end
	if path:sub(1, 1) ~= "/" then return end
	local stat = uv.fs_stat(path)
	if stat and stat.type == "directory" then return path end
end

local function terminal_cwd(source)
	if not source.session_id then return vim.env.HOME end
	local reported = block_method(source.session_id, block, "pwd")
	local cwd = reported and local_directory(reported.pwd)
	if cwd then return cwd end
	local process = block_method(source.session_id, block, "process") or {}
	return local_directory(type(process.foreground) == "table" and process.foreground.cwd)
		or local_directory(type(process.child) == "table" and process.child.cwd)
		or local_directory(process.home) or vim.env.HOME
end

local function layout(cwd, flag, companion, extra)
	return { block = { flavor = "com.superlogical.terminal.shell", options = {
		shell = "none", cwd = cwd, command = vim.list_extend({ launcher, flag }, extra or {}),
		env = { REX_SERVER = vim.env.REX_SERVER, PATH = vim.env.PATH,
			UBIPI_SIDEBAR_COMPANION = companion and "1" or nil },
	} } }
end

local function reserve(registry, session, created, role, fields)
	local id = must(created.block_ids and created.block_ids[1], "Rex did not return the new block ID")
	local ok, err = pcall(function()
		local process = must(block_method(session, id, "process"))
		local pid = must(type(process.child) == "table" and process.child.pid, "The ubipi launcher is not running")
		must(registry:reserve(id, pid, role, fields))
	end)
	if not ok then
		-- Roll back only the block this helper created.
		api("block.close", { session_id = session, block_id = id, keep_last = role == "sidebar" })
		error(err, 0)
	end
	return { session_id = session, window_id = created.window_id, block_id = id }
end

local function registered_block(windows, entries, role, companion)
	local target
	for _, window in ipairs(windows) do
		for _, layer in ipairs(window.layers) do
			for _, candidate in ipairs(layer.blocks) do
				local entry = entries[candidate.block_id]
				if entry and entry.role == role and (not companion or entry.companion == true) then
					must(not target, "Multiple ubipi " .. role .. " blocks found; close the extra one first")
					target = { window_id = window.window_id, block_id = candidate.block_id }
				end
			end
		end
	end
	return target
end

local function ensure_session(registry, source)
	return locked(registry, "session:" .. label, function()
		local session
		local sessions = must(api("session.list"))
		for _, candidate in ipairs(sessions.sessions or {}) do
			if candidate.label == label then
				must(not session, "Multiple Rex sessions named " .. label)
				session = candidate.session_id
			end
		end
		if action == "toggle" and session == source.session_id then return { session_id = session } end
		if session then
			local view = must(api("session.view", { session_id = session }))
			local overview = registered_block(view.windows or {}, must(registry:entries()), "overview")
			if overview then
				overview.session_id = session
				return overview
			end
		end
		local cwd = terminal_cwd(source)
		local window = { window_label = "󰕮 ", layout = layout(cwd, "--overview") }
		if session then
			window.session_id, window.focus = session, false
			return reserve(registry, session, must(api("session.new_window", window)), "overview", { cwd = cwd })
		end
		local created = must(api("session.create", { label = label, initial_windows = { window } }))
		return reserve(registry, created.session_id, created.initial_windows[1], "overview", { cwd = cwd })
	end)
end

local function navigate(source, step)
	if action == "ensure-overview" or vim.env.UBIPI_REX_CLIENT_STEP == "1" then
		io.stdout:write(json.encode(step), "\n")
	elseif step.select then
		must(client.perform(api, source.session_id, "session.select", step.select))
	else
		must(client.perform(api, source.session_id, "client.navigate.back"))
	end
end

local function focus(source, target)
	if target.block_id then
		must(api("session.focus_block", { session_id = target.session_id, block_id = target.block_id }))
	end
	-- Updating the server's active window doesn't select the tab in Rex.app,
	-- so select it there too, even within the same session.
	if source.session_id ~= target.session_id or target.window_id then
		navigate(source, { select = { session_id = target.session_id, window_id = target.window_id } })
	end
end

local function window_width(session, layer, zoomed)
	local leaves = {}
	local function collect(node)
		if node.block_id then
			leaves[#leaves + 1] = node
			return 1
		end
		local split = node.split
		local before, after = collect(split.before), collect(split.after)
		return split.direction == "horizontal" and before + after + 1 or math.max(before, after)
	end
	local minimum = collect(layer.layout)
	-- A wide leaf loses fewer cells to rounding. Its layout rect is normalized
	-- to the whole window, so a half-width leaf estimates twice its own size.
	table.sort(leaves, function(a, b) return a.rect[3] > b.rect[3] end)
	for _, leaf in ipairs(leaves) do
		if not zoomed or leaf.block_id == zoomed then
			local size = block_method(session, leaf.block_id, "size")
			if size and size.columns and size.columns > 0 then
				local columns = math.floor(size.columns / (zoomed and 1 or leaf.rect[3]) + 0.5)
				return columns, minimum, leaf.block_id, type(size.owner) == "string" and size.owner
			end
		end
	end
end

local function fit_sidebar(source, sidebar, sibling, owner, requested_ratio, width, max_ratio)
	if not owner then return end
	local session = source.session_id
	-- Rex.app can report the new pane's size late. Ignore the initial PTY
	-- width until the same renderer that measured the sibling reports in.
	local deadline = uv.hrtime() + 800 * 1000000
	local measured
	repeat
		local size = block_method(session, sidebar, "size")
		if not size then return end
		measured = vim.iter(size.desired or {}):find(function(desired)
			return desired.client_id == owner and desired.columns > 0
		end)
		if measured then break end
		uv.sleep(50)
	until uv.hrtime() >= deadline
	if not measured then return end

	-- Only correct a split that Rex rebalanced on open.
	local view = must(api("session.view", { session_id = session }))
	local window = vim.iter(view.windows):find(function(w) return w.window_id == source.window_id end)
	local layer = window and vim.iter(window.layers):find(function(l) return l.kind == "tiled" end)
	local split = layer and layer.layout and layer.layout.split
	if not split or split.before.block_id ~= sidebar or math.abs(split.ratio - requested_ratio) <= 1e-3 then return end
	must(api("session.resize_pane", {
		session_id = session, direction = "horizontal", ratio = math.min(max_ratio, split.ratio * width / measured.columns),
		before_block_id = sidebar, after_block_id = sibling,
	}))
end

local function update_sidebar(registry, source)
	locked(registry, "sidebar:" .. source.window_id, function()
		local session = source.session_id
		local view = must(api("session.view", { session_id = session }))
		local window = must(vim.iter(view.windows):find(function(w) return w.window_id == source.window_id end),
			"The invoking Rex window is no longer in this session")
		local sidebar = registered_block({ window }, must(registry:entries()), "sidebar", true)
		if sidebar then
			if action == "ensure-sidebar" then return end
			must(api("block.close", { session_id = session, block_id = sidebar.block_id, keep_last = true }))
			return
		end
		local layer = must(vim.iter(window.layers):find(function(l) return l.kind == "tiled" end),
			"This Rex window has no tiled panes")
		local root = must(layer.layout, "This Rex window has no tiled layout")
		local zoomed = window.tiled_zoomed_block_id
		local columns, minimum, sibling, owner = window_width(session, layer, type(zoomed) == "string" and zoomed)
		must(columns, "Could not measure the Rex window width")
		local max_width = math.min(math.floor(columns / 3), columns - minimum - 1)
		local width = math.min(34, max_width)
		must(width >= 20, "Terminal is too narrow for the ubipi sidebar (needs 20 columns plus the existing panes)")
		local ratio = width / columns
		local cwd = terminal_cwd(source)
		local created = must(api("session.new_split", {
			session_id = session, anchor_id = root.block_id or root.split.split_id,
			direction = "horizontal", side = "before", ratio = ratio, focus = action == "sidebar",
			layout = layout(cwd, "--sidebar", true),
		}))
		local target = reserve(registry, session, created, "sidebar", { companion = true })
		fit_sidebar(source, target.block_id, sibling, owner, ratio, width, max_width / columns)
	end)
end

local function run()
	local source = {}
	-- A desktop shortcut has no source block. Return the overview target for its own window.
	if action ~= "ensure-overview" then
		must(block and block:match("^block:[%x%-]+$"), "Expected a Rex block ID (or REX_BLOCK)")
	end
	if not remote and action ~= "ensure-overview" then
		local response = must(api("target.resolve", { kinds = { "block" }, queries = { block } }))
		local row = response.results[1]
		source = row and row.status == "resolved" and row.target
		must(source and source.block_id == block and source.window_id, "The invoking Rex block is no longer in a window")
	end
	local status = must(api("server.status"))
	local registry = Registry.open("rex", status.host_id, status.instance_id)
	if action == "sidebar" or action == "ensure-sidebar" then update_sidebar(registry, source); return end

	local target = ensure_session(registry, source)
	if target.session_id == source.session_id and (action == "toggle" or action == "overview" and target.block_id == block) then
		navigate(source, { back = true })
		return
	end
	if action == "new" then
		local session, cwd = target.session_id, terminal_cwd(source)
		local extra, owner_cwd = nil, cwd
		if remote then
			owner_cwd = must(vim.env.UBIPI_REX_SOURCE_CWD, "Missing the remote terminal's directory")
			extra = { "--rex-host", must(vim.env.UBIPI_REX_SOURCE_HOST, "Missing the remote Rex host"), "--cwd", owner_cwd }
		end
		-- Leave Rex's default label so the frontend can manage it, starting with New Thread.
		local created = must(api("session.new_window", { session_id = session, focus = false, layout = layout(cwd, "--new", nil, extra) }))
		target = reserve(registry, session, created, "thread", { cwd = owner_cwd })
	elseif action == "toggle" then
		-- Keep the ubipi session's last selection.
		target = { session_id = target.session_id }
	end
	focus(source, target)
end

local ok, err = pcall(run)
if not ok then
	io.stderr:write("ubipi Rex: " .. tostring(err) .. "\n")
	os.exit(1)
end
