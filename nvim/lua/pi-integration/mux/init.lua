-- Select once per Neovim. tmux takes priority inside nested multiplexers.
local backend, is_rex
if (vim.env.TMUX or "") ~= "" then
	local tmux = require("pi-integration.backends.tmux")
	if tmux.available() then backend = tmux end
elseif (vim.env.REX_BLOCK or "") ~= "" then
	backend, is_rex = require("pi-integration.backends.rex"), true
end

local function unavailable()
	return nil, "Opening a conversation window requires a supported terminal multiplexer"
end
local function unavailable_action(_, callback)
	callback(nil, "No supported terminal multiplexer is available")
end

local fallback = {
	available = function() return false end,
	launch_service = unavailable,
	open_overview = unavailable_action,
	toggle_sidebar = unavailable_action,
}
local restore = require("pi-integration.mux.restore")
local M = setmetatable({}, { __index = function(_, key)
	if backend and backend.available() then return backend[key] end
	return fallback[key]
end })

function M.restore_argv(config, session_id, cwd)
	return restore.argv(config, session_id, cwd, is_rex)
end

function M.prepare(callback)
	if backend and backend.prepare then backend.prepare(callback)
	else callback() end
end

function M.register_enter(...)
	if backend and backend.available() and backend.register_enter then backend.register_enter(...) end
end

local function current_registry() return backend and backend.registry end
local pid = vim.uv.os_getpid()
local last_snapshot
local last_publication, last_reconcile = -math.huge, -math.huge

function M.publish(snapshot, heartbeat_only)
	local registry = current_registry()
	if not registry then return end
	if backend.publish_restore then backend.publish_restore(snapshot.restore) end
	local now = vim.uv.hrtime() / 1000000
	local changed = not vim.deep_equal(snapshot, last_snapshot)
	if not changed and not heartbeat_only and now - last_publication < 5000 then
		registry:consume_reservations(backend.pane)
		return true
	end
	local written, err = registry:write(backend.pane, pid, snapshot)
	if not written then return nil, err end
	last_snapshot, last_publication = snapshot, now
	if snapshot.role ~= "sidebar" then
		-- Reconcile external theme changes independently of liveness.
		local reconcile = changed or now - last_reconcile >= 30000
		if reconcile then last_reconcile = now end
		backend.refresh_presentation(reconcile, snapshot)
	end
	return true
end

function M.set_overview_busy(busy)
	return M.publish(vim.tbl_extend("force", last_snapshot or {}, { role = "overview", overview_busy = busy }))
end

function M.clear(restarting_frontend)
	local registry = current_registry()
	if not registry then return end
	registry:clear(backend.pane, pid)
	backend.clear_presentation()
	if backend.clear_restore and not restarting_frontend then backend.clear_restore() end
	last_snapshot = nil
	last_publication, last_reconcile = -math.huge, -math.huge
end

local function instances(registry, records, live)
	local entries = {}
	for pane, entry in pairs(registry:entries(records, live)) do
		if entry.role == "conversation" and type(entry.title) == "string" and type(entry.status) == "string"
			and (type(entry.cwd) == "string" or entry.cwd == nil and
				(entry.reservation == true or entry.frontend_attachment == true and entry.session_id == nil)) then
			entry.id, entry.location = pane, live[pane]
			table.insert(entries, entry)
		end
	end
	-- Preserve numeric order for decimal pane IDs such as tmux's %2 and %10.
	table.sort(entries, function(a, b)
		if #a.id ~= #b.id then return #a.id < #b.id end
		return a.id < b.id
	end)
	return entries
end

function M.list()
	local registry = current_registry()
	if not registry then return {} end
	local records, scan_err = registry:snapshot()
	if not records then return nil, scan_err end
	local live, err = backend.live_panes(records)
	return live and instances(registry, records, live) or nil, err
end

function M.list_async(callback)
	local registry = current_registry()
	if not registry then callback({}); return end
	local records, scan_err = registry:snapshot()
	if not records then callback(nil, scan_err); return end
	backend.live_panes_async(function(live, err)
		callback(live and instances(registry, records, live) or nil, err)
	end, records)
end

function M.resume_frontend(entry)
	-- The selection flow has already checked liveness, and focus checks it again.
	-- Recheck just this block's publication before sending the RPC.
	local registry = current_registry()
	if not registry then return nil, "Frontend changed; select the session again" end
	local records, err = registry:snapshot(entry.id)
	if not records then return nil, err end
	local target = registry:entries(records)[entry.id]
	if not target or target.pid ~= entry.pid or target.host_id ~= entry.host_id or target.session_id ~= entry.session_id then
		return nil, "Frontend changed; select the session again"
	end
	if type(target.server) ~= "string" or target.server == "" then return nil, "Frontend is busy; try again", "busy" end
	local connected, channel = pcall(vim.fn.sockconnect, "pipe", target.server, { rpc = true })
	if not connected or channel == 0 then return nil, "Could not connect to the frontend" end
	local ok, result = pcall(vim.fn.rpcrequest, channel, "nvim_exec_lua", [[
		local resume = require('pi-integration.service-frontend').resume_selected
		if not resume then return { false, 'Restart this frontend to resume it from the overview' } end
		local started, err, code = resume(...)
		return { started == true, err, code }
	]], { target.pid, target.host_id, target.session_id })
	vim.fn.chanclose(channel)
	if not ok then return nil, "Could not resume this frontend from the overview" end
	if result[1] ~= true then return nil, result[2], result[3] end
	return true
end

function M.close_frontend(entry)
	local instances, err = M.list()
	if not instances then return nil, err end
	local target
	for _, instance in ipairs(instances) do
		if instance.id == entry.frontend_pane and instance.pid == entry.pid then target = instance; break end
	end
	if not target then return nil, "That frontend is no longer open" end
	if not target.frontend_attachment or target.session_id then return nil, "Frontend changed; select the action again" end
	if type(target.server) ~= "string" or target.server == "" then return nil, "Frontend is still starting or does not support closing; try again after restarting it" end
	local connected, channel = pcall(vim.fn.sockconnect, "pipe", target.server, { rpc = true })
	if not connected or channel == 0 then return nil, "Could not connect to the frontend" end
	local ok, result = pcall(vim.fn.rpcrequest, channel, "nvim_exec_lua",
		"return { require('pi-integration.service-frontend').close_unstarted(...) }", { target.pid })
	vim.fn.chanclose(channel)
	if not ok then return nil, tostring(result) end
	return result[1], result[2]
end

return M
