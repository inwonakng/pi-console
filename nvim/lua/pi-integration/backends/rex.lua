local json = require("pi-integration.utils.json")
local launch_service = require("pi-integration.mux.launch")
local M = { pane = vim.env.REX_BLOCK, sidebar_companion = vim.env.PI_CONSOLE_SIDEBAR_COMPANION == "1" }
local client = require("pi-integration.backends.rex-client")
local server, bin_dir = vim.env.REX_SERVER, vim.env.REX_BIN_DIR
local executable = bin_dir and bin_dir ~= "" and vim.fs.joinpath(bin_dir, "rex")
	or vim.fn.executable("rex") == 1 and "rex"
	or "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"
local credentials = require("pi-integration.mux.rex-credentials")
local icons = require("pi-integration.status-icons")
vim.env.PI_CONSOLE_SIDEBAR_COMPANION = nil

local function command_result(result)
	if result.code ~= 0 then
		local message = vim.trim(result.stderr or "")
		return nil, message ~= "" and message or ("Rex command exited with code " .. result.code)
	end
	return vim.trim(result.stdout or "")
end

local function run(argv, parse, callback, timeout)
	timeout = timeout or 2000
	local function result(output)
		local text, err = command_result(output)
		if not text then return nil, err end
		if not parse then return text end
		local value = json.decode_object(text)
		if not value then return nil, "Invalid JSON response from Rex" end
		return value
	end
	if not callback then
		local ok, process = pcall(vim.system, argv, { text = true })
		if not ok then return nil, tostring(process) end
		return result(process:wait(timeout))
	end
	local ok, err = pcall(vim.system, argv, { text = true, timeout = timeout }, vim.schedule_wrap(function(output)
		callback(result(output))
	end))
	if not ok then vim.schedule(function() callback(nil, tostring(err)) end) end
end

local function rex(args, callback)
	local argv = { executable, "--autostart=false" }
	if server and server ~= "" then vim.list_extend(argv, { "--server", server }) end
	return run(vim.list_extend(argv, args), true, callback)
end

local function api(method, args, callback)
	return rex({ "api", "call", method, json.encode(args or vim.empty_dict()) }, callback)
end

function M.prepare(callback)
	if M.registry or vim.fn.executable(executable) ~= 1 then callback(); return end
	local function finish(instance, err)
		M.registry = instance
		if err then require("pi-integration.logs").add("warn", "Could not prepare Rex registry", tostring(err)) end
		callback()
	end
	api("server.status", nil, function(status, status_err)
		if not status or type(status.host_id) ~= "string" or status.host_id == ""
			or type(status.instance_id) ~= "string" or status.instance_id == "" then
			finish(nil, status_err or "Missing Rex server identity")
			return
		end
		local ok, instance, verifying = pcall(function()
			local registry = require("pi-integration.mux.registry").open("rex", status.host_id, status.instance_id)
			local pending = registry:prune_generations(function(prune)
				api("server.status", nil, function(current, err)
					if not current or current.host_id ~= status.host_id or current.instance_id ~= status.instance_id then
						finish(nil, err or "Rex server generation changed")
						return
					end
					local pruned, prune_err = pcall(prune)
					if pruned then finish(registry) else finish(nil, prune_err) end
				end)
			end)
			return registry, pending
		end)
		if not ok then finish(nil, instance)
		elseif not verifying then finish(instance) end
	end)
end

function M.available() return M.registry ~= nil end

local function resolve_args(panes) return { kinds = { "block" }, queries = panes } end
local function resolved(response)
	if not response or type(response.results) ~= "table" then return nil end
	local targets = {}
	for _, row in ipairs(response.results) do
		local target = row.target
		if row.status == "resolved" and type(target) == "table" and type(target.kind) == "string"
			and target[target.kind .. "_id"] == row.query then
			targets[row.query] = target
		end
	end
	return targets
end

local function pane_ids(records)
	local seen, panes = {}, {}
	for _, entry in ipairs(records) do
		if not seen[entry.pane] then
			seen[entry.pane] = true
			table.insert(panes, entry.pane)
		end
	end
	return panes
end

-- Block targets give the IDs, but their label describes the block (e.g. "shell").
-- Resolve the window and session labels in one more request, not one per block.
local function location_args(targets)
	local seen, queries = {}, {}
	for _, target in pairs(targets) do
		for _, id in ipairs({ target.session_id, target.window_id }) do
			if not seen[id] then
				seen[id] = true
				table.insert(queries, id)
			end
		end
	end
	if #queries > 0 then return { kinds = { "session", "window" }, queries = queries } end
end

local function live_locations(targets, response)
	local labels = resolved(response) or {}
	local function label(id)
		local name = labels[id] and labels[id].label
		return name and name ~= "" and name or id
	end
	local live = {}
	for id, target in pairs(targets) do
		if target.window_id then
			live[id] = "Rex " .. label(target.session_id) .. ":" .. label(target.window_id)
		end
	end
	return live
end

function M.live_panes(records)
	local panes = pane_ids(records)
	if #panes == 0 then return {} end
	local response, err = api("target.resolve", resolve_args(panes))
	local targets = resolved(response)
	if not targets then return nil, err or "Missing Rex block list" end
	local args = location_args(targets)
	return live_locations(targets, args and api("target.resolve", args))
end

function M.live_panes_async(callback, records)
	local panes = pane_ids(records)
	if #panes == 0 then callback({}); return end
	api("target.resolve", resolve_args(panes), function(response, err)
		local targets = resolved(response)
		if not targets then callback(nil, err or "Missing Rex block list"); return end
		local args = location_args(targets)
		if not args then callback({}); return end
		api("target.resolve", args, function(labels) callback(live_locations(targets, labels)) end)
	end)
end

local function target_for(response, id)
	local targets = resolved(response)
	return targets and targets[id]
end

local function focus_block(source, session, window, block, callback)
	-- Updating the server's active window doesn't select the tab in Rex.app.
	client.perform(api, source, "session.select", { session_id = session, window_id = window }, function(_, select_err)
		-- Still focus on the server when the app isn't connected or declines the action.
		api("session.focus_block", { session_id = session, block_id = block }, function(_, focus_err)
			callback(select_err or focus_err)
		end)
	end)
end

function M.focus(id)
	if type(id) ~= "string" or not id:match("^block:[%x%-]+$") then return nil, "Invalid Rex block ID" end
	local function warn(err)
		require("pi-integration.logs").notify("Could not focus Rex pane: " .. err, vim.log.levels.WARN)
	end
	local panes = id == M.pane and { id } or { M.pane, id }
	api("target.resolve", resolve_args(panes), function(response, err)
		if not response then warn(err); return end
		local targets = resolved(response) or {}
		local target, source = targets[id], targets[M.pane]
		if not target or not target.window_id then warn("That Rex block is no longer in a window"); return end
		if not source then warn("Could not locate this frontend in Rex"); return end
		focus_block(source.session_id, target.session_id, target.window_id, id, function(focus_err)
			if focus_err then warn(focus_err) end
		end)
	end)
	return true -- The focus request was accepted; asynchronous failures are reported above.
end

local function blocks(window)
	local ids = {}
	for _, layer in ipairs(window.layers or {}) do
		for _, block in ipairs(layer.blocks or {}) do table.insert(ids, block.block_id) end
	end
	return ids
end

local function own_window(view)
	for _, window in ipairs(view.windows or {}) do
		for _, layer in ipairs(window.layers or {}) do
			for _, block in ipairs(layer.blocks or {}) do
				if block.block_id == M.pane then return window, layer end
			end
		end
	end
end

local function window_visible(view, window, layer)
	if view.active_window_id ~= window.window_id or layer.state == "minimized" then return false end
	local zoomed, tiled = window.zoomed_block_id, window.tiled_zoomed_block_id
	-- A floating zoom is drawn over everything; the tiled zoom is behind the floating layers.
	if type(zoomed) == "string" and zoomed ~= tiled then return zoomed == M.pane end
	return layer.kind ~= "tiled" or type(tiled) ~= "string" or tiled == M.pane
end

local session_id
local function view_async(callback)
	local function view(session)
		api("session.view", { session_id = session }, function(result, err)
			if result and own_window(result) then callback(result); return end
			-- A window can move to another session. Resolve again next time.
			if session_id == session then session_id = nil end
			callback(nil, err or "Could not locate this frontend's Rex window")
		end)
	end
	if session_id then view(session_id); return end
	api("target.resolve", resolve_args({ M.pane }), function(response, err)
		local target = target_for(response, M.pane)
		if not target then callback(nil, err or "Could not locate this frontend in Rex"); return end
		session_id = target.session_id
		view(session_id)
	end)
end

local function session_attached(result, session)
	-- Rex.app attaches to every session, and client.inspect does not expose the
	-- selected one. Attachment is necessary but not proof this session is shown.
	for _, app in ipairs(client.apps(result)) do
		if client.attached(app, session) then return true end
	end
	return false
end

-- A visibility check can spawn both session.view and client.list. FocusGained checks immediately.
M.visibility_interval_ms = 5000

function M.is_visible_async(callback)
	view_async(function(view, err)
		if not view then callback(nil, err); return end
		local window, layer = own_window(view)
		if not window_visible(view, window, layer) then callback(false); return end
		api("client.list", nil, function(clients, client_err)
			if not clients then callback(nil, client_err); return end
			if session_attached(clients, view.session_id) then callback(nil) else callback(false) end
		end)
	end)
end

local function sidebars_in(window)
	local entries = M.registry:entries() or {}
	local companions = {}
	for _, id in ipairs(blocks(window)) do
		if id ~= M.pane then
			local entry = entries[id]
			if not entry or entry.role ~= "sidebar" or entry.companion ~= true then return end
			table.insert(companions, id)
		end
	end
	return companions
end

function M.close_sidebar()
	-- This runs on exit: Neovim cannot wait for async Lua callbacks once it quits.
	local response = api("target.resolve", resolve_args({ M.pane }))
	local target = target_for(response, M.pane)
	local view = target and api("session.view", { session_id = target.session_id })
	local window = view and own_window(view)
	for _, id in ipairs(window and sidebars_in(window) or {}) do
		api("block.close", { session_id = view.session_id, block_id = id, keep_last = true })
	end
end

local function launch_window(args, env, entry, callback)
	env.PATH = vim.env.PATH
	if server and server ~= "" then env.REX_SERVER = server end
	api("target.resolve", resolve_args({ M.pane }), function(response, err)
		local source = target_for(response, M.pane)
		if not source then callback(nil, err or "Could not locate this frontend in Rex"); return end
		-- An owner's cwd may be remote; the Rex terminal starts locally.
		api("session.new_window", { session_id = source.session_id, focus = true, layout = { block = {
			flavor = "com.superlogical.terminal.shell",
			options = { shell = "none", cwd = vim.fn.getcwd(), command = args, env = env },
		} } }, function(result, open_err)
			local id = result and result.block_ids and result.block_ids[1]
			if not id then callback(nil, open_err or "Could not identify new Rex block"); return end
			api("block.method", { session_id = source.session_id, block_id = id, method = "process" }, function(process, process_err)
				local pid = process and type(process.child) == "table" and process.child.pid
				local reserved, reserve_err
				if pid then
					reserved, reserve_err = M.registry:reserve(id, pid, "conversation", entry)
				end
				if not reserved then
					require("pi-integration.logs").notify("Window opened, but could not reserve the block: "
						.. (reserve_err or process_err or "launcher not running"), vim.log.levels.WARN)
				end
				focus_block(source.session_id, source.session_id, result.window_id, id, function(focus_err)
					if focus_err then
						require("pi-integration.logs").notify("Window opened, but could not focus it in Rex: "
							.. focus_err, vim.log.levels.WARN)
					end
					callback(id)
				end)
			end)
		end)
	end)
end

function M.launch_service(...)
	return launch_service(launch_window, ...)
end

local function osc(code, body)
	local sequence = "\27]" .. code .. ";" .. body .. "\27\\"
	if vim.api.nvim_ui_send then vim.api.nvim_ui_send(sequence)
	else io.stderr:write(sequence):flush() end
end

local last_restore
function M.publish_restore(argv)
	if not credentials.token or credentials.token == "" or not credentials.pid or vim.deep_equal(last_restore, argv) then return end
	local body = "pid=" .. credentials.pid .. ":time=" .. os.time()
	if argv then body = body .. ":argv=" .. table.concat(vim.tbl_map(vim.base64.encode, argv), ",")
	else body = body .. ":clear=1" end
	osc("7577", body .. ":mac=" .. vim.fn.sha256(body .. ":" .. credentials.token))
	last_restore = argv
end

function M.clear_restore()
	-- SIGTERM/SIGHUP means the terminal or machine is going down, which is when
	-- Rex needs the record. Only forget it when the user quits.
	if vim.v.dying == 0 then M.publish_restore(nil) end
end

local states = {
	Working = "working", Busy = "working", Starting = "working", Connecting = "working", Reconnecting = "working",
	Loading = "working", Compacting = "working", Retrying = "working", Stopping = "working",
	checking = "working", attaching = "working", restoring = "working",
	Waiting = "blocked", Done = "done",
	Idle = "idle", Unstarted = "idle", Unattached = "idle", unattached = "idle",
	Stopped = "idle", archived = "idle", deleted = "idle",
	Error = "error", Disconnected = "error", Unresponsive = "error", unavailable = "error",
}
local last_status, pending_title, labeling
local last_requested_title, last_label_check
local managed_window, managed_label, attempted_label

local function label_title(label)
	local icon, title = label:match("^(%S+) (.+)$")
	if icon and icons.is_static_icon(icon) then return title end
end

local function record_label(id, label)
	if M.registry:write_window_label(id, label) then managed_label = label end
end

local function reconcile_label()
	if labeling or not pending_title then return end
	local request = {}
	labeling = request
	local function finish()
		if labeling ~= request then return end
		labeling = nil
		reconcile_label()
	end
	view_async(function(view)
		if labeling ~= request then return end
		local title = pending_title -- Read the latest title after resolving the window.
		pending_title = nil
		local window = view and own_window(view)
		if not window or not window.label or not sidebars_in(window) then finish(); return end
		local id = window.window_id
		if managed_window ~= id then
			managed_window, attempted_label = id, nil
			managed_label = M.registry:window_label(id) or ("Window " .. id:sub(-8))
		end
		if window.label ~= managed_label then
			-- Rex can apply a label even if the reply times out. After a restart,
			-- recognize an icon-only change without taking over a custom title.
			local actual = label_title(window.label)
			local same_title = actual and (actual == label_title(managed_label) or actual == label_title(title))
			if window.label ~= attempted_label and not same_title then finish(); return end
			record_label(id, window.label)
		end
		if window.label == title then finish(); return end
		attempted_label = title
		api("session.set_window_label", { session_id = view.session_id, window_id = id, label = title }, function(changed)
			if labeling ~= request then return end
			if changed then record_label(id, title) end
			finish()
		end)
	end)
end

-- The Rex overview launcher labels the window at creation.
function M.start_overview() return true end

-- OSC 7501 refuses control characters, including C1 controls, in base64 text.
local function report_text(value)
	if type(value) ~= "string" then return end
	value = vim.trim(value:gsub("\194[\128-\159]", " "):gsub("%c", " "):gsub("%s+", " "))
	if value == "" then return end
	return vim.base64.encode(vim.fn.strcharpart(value, 0, 200))
end

function M.refresh_presentation(_, snapshot)
	local state = snapshot.role == "overview" and (snapshot.overview_busy and "working" or "idle")
		or states[snapshot.status] or "idle"
	local status = "state=" .. state .. (state == "blocked" and ":kind=" .. (snapshot.waiting_kind or "question") or "")
	local message = snapshot.role == "conversation" and report_text(snapshot.status_message)
	if message then status = status .. ":msg=" .. message end
	if status ~= last_status then
		osc("7501", status .. ":app=pi-console")
		last_status = status
	end
	if snapshot.role ~= "conversation" then return end
	local title = vim.trim((snapshot.slug or snapshot.title or ""):gsub("%c", " "))
	if title == "" then title = "New Session" end
	-- Rex labels cannot animate, so the glyph is static; Rex draws its own working dots.
	title = icons.static_icon(icons.tab_status(snapshot.status, snapshot.waiting_kind)) .. " " .. vim.fn.strcharpart(title, 0, 128)
	-- Heartbeats recheck ownership even with the same label, without polling on every publish.
	local now = vim.uv.hrtime() / 1000000
	if title == last_requested_title and now - last_label_check < 5000 then return end
	last_requested_title, last_label_check = title, now
	pending_title = title
	reconcile_label()
end

function M.clear_presentation()
	if last_status then osc("7501", "state=clear:app=pi-console") end
	last_status, pending_title, labeling = nil, nil, nil
	last_requested_title, last_label_check = nil, nil
end

local function launcher_action(launcher, action, callback, pane)
	-- Match the helper's 3s budget in rex/pi-console.lua.
	run({ "bash", launcher, "rex", action, pane or M.pane }, false, callback, 3000)
end
function M.open_overview(launcher, callback) launcher_action(launcher, "overview", callback) end
function M.toggle_sidebar(launcher, callback) launcher_action(launcher, "sidebar", callback) end
function M.ensure_sidebar(launcher, pane, callback) launcher_action(launcher, "ensure-sidebar", callback, pane) end

return M
