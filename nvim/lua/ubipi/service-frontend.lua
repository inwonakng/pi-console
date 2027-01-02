-- Attachments own UI/drafts only. Typed lifecycle requests execute on the owner.
local M = { config = { access_modes = { "readonly", "ask", "edit", "auto", "full" },
	integration_modes = { "ask", "allowed", "allowed-push" }, review_modes = { "off", "auto", "required" } } }
local tree = require("ubipi.tree")
local layout = require("ubipi.layout")
local transcript = require("ubipi.transcript")
local statusline = require("ubipi.statusline")
local buffer = require("ubipi.utils.buffer")
local state = require("ubipi.state").new()
local resources = require("ubipi.service-resources")
local pending_picker = require("ubipi.pending-picker")
local feedback_ui = require("ubipi.service-feedback")
local logs = require("ubipi.logs")
local snapshots = require("ubipi.service-snapshot")
local side_view = require("ubipi.side")
local mux = require("ubipi.mux")
local feedback = {}
state.show_nested_tools = false
local thread_id, attachment, snapshot, hello, grant, job
local authority
local thread_status, thread_error, selection_intent
local control_loss_generation = 0
local callbacks, unresolved, offers, drafts = {}, {}, {}, {}
local outcomes = {}
local kill_pending
local pending_new_thread, sync_new_thread
local pending_host, pending_host_select, after_host_settled
local generation, counter, refresh_scheduled, refreshing, dirty = 0, 0, false, false, false
local refresh_timer, refresh_due, refresh_urgent, refresh_ticket
local refresh_callbacks = {}
local last_refresh = -math.huge
local visibility_timer, visibility_pending
local transcript_cache, rendered_transcript, rendered_metadata = {}, nil, nil
local rendered_side, rendered_side_buf, rendered_side_feedback
local initial_scroll_pending = false
state.frontend_visible = true -- Unknown visibility must not suppress the UI.
local selection = 0
local approval_win, approval_request, heartbeat
local approval_context, pending_context
local pending_seen, pending_replies = {}, {}
local ctx, sync_pending
local recovery_id, backup_scheduled, restarting_frontend, restart_confirming, frontend_leaving
local render, refresh, connect, attach, acquire_control, tree_ctx, advance_start, host_options, backup
local side_buf, side_input_buf, side_context, side_id
local queue_editor
local side_draft_saved, side_draft_pending, side_after_draft, restored_side_draft, side_prompt_pending
local save_side_draft, side_save_scheduled
local side_actions = { drafts = {} }
local resume_check
local stats_timer
local workspace_stats = { due = 0 }
local owner_states, pending_settings = {}, {}
local selected_cwd, starting, auto_control_selection, startup_options, startup_status
local startup_options_context, startup_options_pending
local frontend_focused = false
local viewed_response
local action_connection, close_bridge
local reconnect_enabled, reconnect_ticket, reconnect_attempts = false, nil, 0
-- Set when a disconnect released an unused new window; the reconnect opens a
-- fresh one instead of reattaching to the discarded thread.
local reopen_window = false
local load_metrics
local function status_data(key)
	local raw = snapshot and snapshot.conversation.statuses[key]
	local ok, value = pcall(vim.json.decode, raw or "")
	return ok and value or nil
end
local function dialog_description(value)
	local ok, data = pcall(vim.json.decode, value or "")
	if not ok or type(data) ~= "table" then return end
	if data.kind == "ubipi_service_dialog" or data.kind == "ubipi_side_dialog" then
		local description = dialog_description(data.title) or { title = data.title }
		description.sideChatId = data.sideChatId or description.sideChatId
		return description
	end
	if data.kind == "ubipi_input" or data.kind == "ubipi_confirmation" or data.kind == "ubipi_compact_select"
		or data.kind == "ubipi_approval_preview" then return data end
end
local function publish_attachment(heartbeat_only)
	if frontend_leaving then return end
	local muxed = mux.available()
	local restore
	if muxed then
		-- The server discards an unused window's thread once this frontend exits,
		-- so restore opens a fresh window in the same directory instead.
		local unused_window = ctx.ui.window_id and not ctx.ui.window_submission
		restore = mux.restore_argv(M.config, not unused_window and thread_id or nil, selected_cwd)
	end
	if M.config.role ~= "thread" then
		require("ubipi.terminal-title").set(M.config.role)
		if muxed then
			mux.publish({ role = M.config.role, restore = restore,
				companion = M.config.role == "sidebar" and mux.sidebar_companion or nil })
		end
		return
	end
	local pi_state = snapshot and snapshot.piState or {}
	local name = pi_state.sessionName ~= "" and pi_state.sessionName or "New Thread"
	local label = status_data("ubipi-thread-label")
	local slug = type(label) == "table" and label.sessionFile == pi_state.sessionFile and label.title == pi_state.sessionName
		and type(label.slug) == "string" and label.slug ~= "" and label.slug or name
	-- Every project's coordinator has the same name, and a tab shows nothing else.
	if state.project and state.project.role == "coordinator" and state.project.name then
		name = "Coordinator · " .. state.project.name
		slug = name
	end
	local identity = M.config.expected_host or "unknown"
	local status = "Loading"
	if action_connection and action_connection.status then status = action_connection.status
	elseif not job then status = state.finding_rex_host and "Connecting" or "Disconnected"
	elseif not hello then status = "Connecting"
	elseif not thread_id then status = starting and "Starting" or "Unstarted"
	elseif not attachment then status = thread_status or "Unattached"
	elseif snapshot then
		status = snapshot.phase == "stopped" and "Stopped" or snapshot.status
	end
	local local_activity = require("ubipi.local-activity")
	status = local_activity.display_status(status)
	-- Tab-only: the thread status stays main-chat activity, which the footer and
	-- abort rely on, but a generating side chat should not look idle in the tab.
	local side_working = state.side_activity_label and (status == "Idle" or status == "Done")
	if side_working then status = "Working" end
	-- One line for terminals that show what a tab is doing or waiting for.
	local waiting_kind, status_message
	if status == "Waiting" and snapshot then
		for _, item in ipairs(snapshot.interactions.pending) do
			if not item.submitted then
				local description = dialog_description(item.request.title)
				waiting_kind = description and description.kind == "ubipi_approval_preview" and "permission" or "question"
				local data = description or { title = item.request.title }
				status_message = data.prompt or data.reviewQuestion or data.request or data.summary or data.title
				if waiting_kind == "permission" and type(data.tool) == "string" and type(status_message) == "string" then
					status_message = data.tool .. ": " .. status_message
				end
				break
			end
		end
	elseif status == "Loading" then status_message = local_activity.current()
	else
		status_message = side_working and "Side chat: " .. state.side_activity_label
			or ({ Busy = state.busy_label, Compacting = "compacting context", Retrying = "retrying",
			Error = state.status_error })[status]
	end
	if type(status_message) == "string" then status_message = status_message:gsub("^%l", string.upper)
	else status_message = nil end
	if status == "Stopped" then name, slug = "Stopped thread", "Stopped thread" end
	require("ubipi.terminal-title").set(slug)
	if not muxed then return end
	-- The host knows a model chosen here only once the first message is sent.
	local pending_model = (pending_settings["model.set"] or pending_settings["thinking.set"]) and state.model_id
		and { model = { provider = state.provider, id = state.model_id }, thinking_level = state.thinking_level } or nil
	mux.publish({ role = "thread", restore = restore, pending_model = pending_model, frontend_attachment = true, host_id = identity, thread_id = thread_id,
		server = vim.v.servername ~= "" and vim.v.servername or vim.fn.serverstart(),
		cwd = not thread_id and selected_cwd or state.thread_cwd or selected_cwd,
		title = name, slug = slug, intended_project = not thread_id and state.new_thread_project or nil,
		status = status, waiting_kind = waiting_kind, status_message = status_message, last_focused_at = state.last_focused_at,
		service_epoch = snapshot and snapshot.serviceEpoch, runtime_revision = snapshot and snapshot.runtimeRevision }, heartbeat_only)
end
local function owner_key() return M.config.expected_host or M.config.service_remote or M.config.service_root or "local" end
local function owner_label(identity, remote, root)
	local host = identity and require("ubipi.service-hosts").find(identity)
	return host and host.alias or remote or root or "Local host"
end
local function current_owner_label()
	return owner_label(M.config.expected_host, M.config.service_remote, M.config.service_root)
end

local function log(text, level)
	logs.add(level, text, nil, { host = owner_key(), host_label = current_owner_label(), thread = thread_id })
end
local function notify(text, level)
	logs.notify(text, level, { host = owner_key(), host_label = current_owner_label(), thread = thread_id })
end
local function cancel_new_thread(message)
	if not pending_new_thread then return end
	pending_new_thread.timer:stop()
	pending_new_thread.timer:close()
	pending_new_thread = nil
	if message then notify(message, vim.log.levels.WARN) end
end
local function valid(buf) return buf and vim.api.nvim_buf_is_valid(buf) end
local function text(buf)
	return valid(buf) and table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") or ""
end
local function uid()
	counter = counter + 1
	return vim.fn.sha256(tostring(vim.uv.hrtime()) .. ":" .. vim.fn.getpid() .. ":" .. counter)
end
local scratch_sequence = 0
local function scratch_name(kind)
	scratch_sequence = scratch_sequence + 1
	return "ubipi://" .. kind .. "/" .. scratch_sequence
end
local function preview(value)
	return (tostring(value or ""):gsub("%s+", " ")):sub(1, 100)
end
local function fields(lines, data, names)
	if type(data) ~= "table" then return end
	for _, field in ipairs(names) do
		local value = data[field[1]]
		if value ~= nil and value ~= vim.NIL then
			table.insert(lines, "## " .. field[2])
			vim.list_extend(lines, vim.split(tostring(value), "\n", { plain = true }))
			table.insert(lines, "")
		end
	end
end
local function operation_summary(envelope, receipt)
	local lines = { "# Action details", "" }
	fields(lines, envelope, { { "operation", "Operation" } })
	fields(lines, envelope and envelope.payload, {
		{ "text", "Submitted text" }, { "title", "Thread name" },
		{ "cwd", "Directory" }, { "path", "Path" }, { "instructions", "Instructions" },
		{ "mode", "Mode" }, { "provider", "Provider" }, { "modelId", "Model" },
		{ "level", "Thinking level" },
	})
	local payload = envelope and envelope.payload
	fields(lines, payload and payload.answer, { { "value", "Answer" }, { "confirmed", "Confirmed" } })
	for _, path in ipairs(payload and payload.ignoredFiles or {}) do table.insert(lines, "Included ignored path: " .. path) end
	fields(lines, receipt, { { "operation", "Operation" }, { "status", "Outcome" }, { "message", "Status unavailable" } })
	fields(lines, receipt and receipt.error, { { "code", "Error" }, { "message", "Details" } })
	local result = receipt and receipt.result
	fields(lines, result, {
		{ "title", "Thread name" }, { "status", "Result" }, { "disposition", "Disposition" },
		{ "delivery", "Delivery" }, { "mode", "Mode" }, { "enabled", "Enabled" },
		{ "changed", "Changed" }, { "lifecycle", "Workspace status" }, { "integration", "Integration" },
		{ "cancelled", "Cancelled" }, { "idle", "Idle" },
		{ "resourcePath", "File" }, { "submittedText", "Submitted text" },
		{ "queueItemText", "Queue text" }, { "editorText", "Recovered editor text" },
	})
	if result and result.threadId then table.insert(lines, "Thread available; select it in :UbipiThreads.") end
	if result and result.resourceId then table.insert(lines, "File version saved.") end
	for _, kind in ipairs({ "steering", "followUp" }) do
		for _, value in ipairs(result and result.cleared and result.cleared[kind] or {}) do
			fields(lines, { text = value }, { { "text", "Cleared " .. kind .. " text" } })
		end
	end
	fields(lines, result and result.reviewRecovery, {
		{ "path", "Restore recovery path" }, { "existed", "Previously existed" },
		{ "mode", "Original file mode" }, { "encoding", "Recovery encoding" }, { "content", "Original file contents" },
	})
	if receipt and receipt.recoveryAvailable then table.insert(lines, "Full recovery text is available through the original operation lookup.") end
	if not receipt then table.insert(lines, "Outcome unknown.") end
	return table.concat(lines, "\n")
end
local function queue_summary(item)
	local lines = { "# Accepted queue item", "" }
	fields(lines, item, { { "status", "Status" }, { "revision", "Revision" }, { "text", "Text" } })
	fields(lines, item.error, { { "message", "Error" } })
	return table.concat(lines, "\n")
end
local function unavailable(name)
	notify(name .. " is unavailable on this service path. No local/RPC fallback was executed.", vim.log.levels.WARN)
end
local function fail_start(message)
	if not starting then return end
	if starting.entry then
		starting.entry.status, starting.entry.error = "Not sent", message
	end
	starting, startup_status = nil, nil
	notify(message)
	if render then render() end
end
local function close_approval()
	approval_request, approval_context = nil, nil
	if ctx then pending_picker.clear(ctx) end
	if approval_win and vim.api.nvim_win_is_valid(approval_win) then vim.api.nvim_win_close(approval_win, true) end
	approval_win = nil
end
local function current_controller()
	if authority then return authority.controller end
	return snapshot and snapshot.controller
end
local function current_revision() return authority and authority.revision or snapshot and snapshot.runtimeRevision end
local function observe_authority(value, full)
	local owner_view = snapshots.observe(authority and authority.owner_view, value, full and value or value.owner)
	local queue_view = snapshots.observe(authority and authority.queue_view, value, value.acceptedQueue)
	if authority and value.serviceEpoch == authority.epoch and value.sequence < authority.sequence then
		authority.owner_view, authority.queue_view = owner_view, queue_view
		return false
	end
	local owner = full and value or value.owner
	local controller = current_controller()
	if owner then controller = owner.controller end
	if authority and (authority.controller and authority.controller.grantId) ~= (controller and controller.grantId) then offers = {} end
	if not authority or authority.epoch ~= value.serviceEpoch or authority.revision ~= value.runtimeRevision then
		resources.invalidate()
		if authority then tree.close(tree_ctx) end
	end
	authority = { epoch = value.serviceEpoch, sequence = value.sequence, revision = value.runtimeRevision, controller = controller,
		owner_view = owner_view, queue_view = queue_view }
	return true
end
local function control_current()
	local controller = current_controller()
	return job and attachment and grant and controller
		and controller.attachmentId == attachment and controller.grantId == grant.grantId
end
local function can_kill_thread()
	local owner = authority and authority.owner_view and authority.owner_view.data or snapshot
	return control_current() and owner and not owner.parentThreadId and not owner.provisional and owner.phase ~= "stopped" and owner.phase ~= "failed"
		and owner.phase ~= "stopping" and hello and vim.tbl_contains(hello.capabilities or {}, "thread.kill")
end
local function stamp()
	return { generation = generation, attachment = attachment, token = grant and grant.token, epoch = snapshot and snapshot.serviceEpoch,
		controller = current_controller() and current_controller().grantId, revision = current_revision(), thread = thread_id, selection = selection }
end
local function same_selection(s)
	return s.generation == generation and s.selection == selection and s.attachment == attachment and s.thread == thread_id
end
-- Unlike same_selection, attaching or reconnecting the same thread is not a change.
function M.selection_check()
	local switches = state.switches
	return function() return state.switches == switches end
end
local function same_context(s)
	return snapshot and same_selection(s) and s.revision == current_revision()
end
local function current(s)
	return control_current() and same_context(s) and s.token == grant.token
end
local function outcome_current(outcome, receipt)
	-- Delete completion only triggers a fresh read, never a mutation or editor effect.
	if outcome.history_refresh then return same_selection(outcome.captured) end
	if outcome.lifecycle or outcome.transition then
		local s = outcome.captured
		return same_selection(s) and (outcome.lifecycle or control_current() and s.token == grant.token
			and receipt.result and receipt.result.contextRevision == current_revision())
	end
	return current(outcome.captured)
end
local function object_payload(payload)
	if not payload or next(payload) == nil then return vim.empty_dict() end
	return payload
end
local record_command
local function request(method, payload, callback, background)
	if not job then notify("Disconnected. Use :UbipiReconnect.", vim.log.levels.WARN); return end
	local id = uid()
	local done = callback or function() end
	callbacks[id] = { callback = function(ok, result)
		if ok then snapshots.load(result, request, done) else done(false, result) end
	end, quiet = method == "heartbeat" or method == "response.viewed", method = method,
		-- Detaching drops unfinished history pages, so a late page read is expected to go stale.
		background = background or method == "snapshot.history"
			or (method == "resource.read" and payload and payload.kind == "workspaceStats"),
		operation = payload and payload.operation, started = vim.uv.hrtime() / 1e6 }
	local ok, sent = pcall(vim.fn.chansend, job, vim.json.encode({ id = id, method = method, payload = object_payload(payload) }) .. "\n")
	if not ok or sent == 0 then
		-- A failed pipe write can still have partially delivered a mutation.
		close_bridge()
		return
	end
	if method == "command" or method == "host.command" or method == "window.open" or method == "window.submit" then action_connection.monitor() end
	return id
end
local function acknowledge_viewed_response()
	if M.config.role ~= "thread" or not frontend_focused or not state.frontend_visible or not control_current()
		or not snapshot or snapshot.runtimeRevision ~= current_revision() or snapshot.status ~= "Done"
		or not snapshot.conversation.hydrated or not rendered_transcript or not transcript.is_at_bottom(ctx) then return end
	if vim.api.nvim_win_get_tabpage(state.transcript_win) ~= vim.api.nvim_get_current_tabpage() then return end
	local captured, completion = stamp(), snapshot.completionSeq
	local key = vim.json.encode({ captured.generation, captured.selection, captured.attachment, captured.epoch,
		captured.revision, captured.token, completion })
	if viewed_response == key then return end
	viewed_response = key
	request("response.viewed", { serviceEpoch = captured.epoch, runtimeRevision = captured.revision,
		completionSeq = completion, controlToken = captured.token }, function(ok)
		if not ok then
			if viewed_response == key then viewed_response = nil end
		elseif current(captured) then refresh(true) end
	end)
end
local action_names = {
	["prompt.submit"] = "Send message",
	["followUp.submit"] = "Send follow-up",
	["side.prompt"] = "Send side message", ["model.set"] = "Change model",
	["thinking.set"] = "Change thinking level", ["turn.abort"] = "Stop generation",
	["workspace.refresh"] = "Refresh checkout", ["resource.read"] = "Read resource", ["thread.read"] = "Read thread data",
	["snapshot"] = "Refresh thread", ["command.status"] = "Check action status", ["heartbeat"] = "Renew control",
	["thread.restart"] = "Restart thread process", ["thread.kill"] = "Stop thread",
	["host.create"] = "Create thread", ["host.resume"] = "Resume thread", ["host.recover"] = "Recover thread",
	["history.navigate"] = "Navigate history", ["workspace.enter"] = "Enter workspace",
	["workspace.integrate"] = "Integrate workspace", ["workspace.discard"] = "Discard workspace",
}
local function action_name(operation)
	return action_names[operation] or operation:gsub("%.", " ")
end
local function failure_reason(error)
	if error and error.code == "stale_runtime" then
		return "This request is out of date after a thread restart, workspace switch, or thread history change. Check the result before retrying."
	end
	return error and error.message or "The server did not confirm the outcome."
end
record_command = function(receipt, envelope, live)
	local id = receipt.id or envelope and envelope.id
	local epoch = receipt.serviceEpoch or envelope and envelope.serviceEpoch
	local host_action = envelope and envelope.operation:match("^host%.")
	local target = host_action and (envelope.payload.threadId or "host") or receipt.threadId or envelope and envelope.threadId or thread_id
	if not id or not epoch then return end
	local host = owner_key()
	local key = table.concat({ host, target or "", epoch, id }, "/")
	local previous = logs.get(key)
	envelope = envelope or unresolved[id] or previous and previous.envelope
	if previous and previous.envelope == envelope and vim.deep_equal(previous.receipt, receipt) then return end
	local operation = receipt.operation or envelope and envelope.operation
	if not operation then return end
	local status = receipt.status or "unknown"
	local held = state.history_send
	if held and held.id == id and status ~= "accepted" and status ~= "sending" then
		if status == "completed" and receipt.result and receipt.result.contextRevision then
			held.revision = receipt.result.contextRevision
		else
			state.history_send = nil
			notify("Message was not sent; draft kept in the input.")
		end
	end
	if state.history_operation and state.history_operation.id == id
		and status ~= "accepted" and status ~= "sending" then
		state.history_operation = nil
		statusline.update(ctx)
	end
	local label = action_name(operation)
	local failed = status == "failed" or status == "uncertain" or status == "unknown"
	local message = label .. ": " .. status
	if failed then
		local uncertain = status ~= "failed" or receipt.error and receipt.error.code == "stale_runtime"
		local code = receipt.error and receipt.error.code
		if status == "uncertain" and (code == "delivery_uncertain" or operation == "history.delete" and code == "operation_uncertain") then
			message = failure_reason(receipt.error)
		elseif uncertain then
			message = ("Couldn't confirm that \"%s\" finished. "):format(label)
				.. (receipt.error and ("Reason: " .. failure_reason(receipt.error)) or "Check thread before trying again.")
		else
			message = "Action " .. label .. " not completed. Reason: " .. failure_reason(receipt.error)
		end
		if operation == "side.draft" or operation:match("^workspace%.review%.") then message = message .. " Local draft retained." end
	end
	local old_status = previous and previous.status
	if previous and (old_status == "completed" or old_status == "failed" or old_status == "uncertain") then
		if status == "accepted" or status == "sending" or status == "unknown" then return end
		if status == old_status and receipt.recoveryAvailable and previous.receipt and not previous.receipt.recoveryAvailable then receipt = previous.receipt end
	end
	local entry = logs.add(failed and "warn" or "info", message, operation_summary(envelope, receipt), {
		key = key, thread = target, host = host, host_label = current_owner_label(),
		inspect = function()
			if not job or not hello or owner_key() ~= host or not host_action and thread_id ~= target then
				logs.detail(operation_summary(envelope, receipt) .. "\n\nReconnect to the original host/thread to refresh this outcome.")
				return
			end
			local origin = vim.api.nvim_get_current_win()
			request(host_action and "host.status" or "command.status", { serviceEpoch = epoch, commandId = id }, function(ok, result)
				if not vim.api.nvim_win_is_valid(origin) or vim.api.nvim_get_current_win() ~= origin then return end
				logs.detail(operation_summary(envelope, ok and result or receipt) .. (not ok and ("\n\nStatus lookup failed: " .. tostring(result.message)) or ""))
			end)
		end,
	})
	entry.envelope, entry.receipt, entry.status = envelope, receipt, status
	if status == "completed" or status == "failed" or status == "uncertain" then unresolved[id] = nil end
	if (live or operation == "thread.handoff" and outcomes[id]) and failed and status ~= old_status then
		if message:find("\n", 1, true) then logs.display_full(message, "error") else logs.display(message, "warn") end
	end
end
local function record_queue(item)
	local key = table.concat({ owner_key(), thread_id, "queue", item.id }, "/")
	local entry = logs.get(key)
	if item.error or entry then
		local message = "Send message: " .. item.status
		if item.error then message = "Message delivery failed or interrupted. Reason: " .. failure_reason(item.error) end
		local _, changed = logs.add(item.error and "warn" or "info", message, queue_summary(item),
			{ key = key, thread = thread_id, host = owner_key(), host_label = current_owner_label() })
		if changed and item.error then logs.display(message, "warn") end
	end
end
local function resource_options()
	return { request = request, stamp = stamp, current = function(s) return job and attachment and same_context(s) end, notify = notify, state = state,
		label = current_owner_label(),
		key = table.concat({ tostring(hello and hello.hostId or owner_key()),
			tostring(snapshot and snapshot.serviceEpoch), tostring(thread_id), tostring(current_revision()),
			tostring(snapshot and snapshot.interactions.runtime and snapshot.interactions.runtime.cwd) }, "/") }
end
local open_workspace_review, open_owner_file
local function owner_resources()
	local resource = resources.new(resource_options())
	resource.review = function(id, pinned) open_workspace_review(id, pinned) end
	resource.edit = function(query, title, filetype, anchor) open_owner_file(resource, query, title, filetype, anchor) end
	return resource
end
function M.complete_files(prefix, callback)
	if thread_id then
		if not job or not snapshot or not attachment then callback({ entries = {} }); return end
		return resources.complete(resource_options(), prefix, callback)
	end
	if not job or not hello or not selected_cwd then callback({ entries = {} }); return end
	if not vim.tbl_contains(hello.capabilities or {}, "host.complete") then
		callback({ entries = {}, error = "Host file completion is unavailable." }); return
	end
	local epoch, cwd, connection = hello.serviceEpoch, selected_cwd, job
	local options = resource_options()
	options.key = table.concat({ "host", hello.hostId, epoch, cwd }, "/")
	options.current = function(captured)
		return job == connection and hello and not thread_id and not attachment and same_selection(captured)
			and hello.serviceEpoch == epoch and selected_cwd == cwd
	end
	options.request = function(_, query, done)
		return request("host.complete", { serviceEpoch = epoch, cwd = cwd, prefix = query.prefix, offset = query.offset }, function(ok, result)
			done(ok, ok and { data = result } or result)
		end)
	end
	return resources.complete(options, prefix, callback)
end
local function command(operation, payload, callback, captured, terminal, submission)
	if not snapshot or not attachment then notify("Attach to a live thread first."); return end
	if not hello or not vim.tbl_contains(hello.capabilities or {}, operation) then unavailable(operation); return end
	if captured and not current(captured) then notify("This dialog is out of date. Your text is still in the draft.", vim.log.levels.WARN); return end
	if not operation:match("^control%.") and not control_current() then notify("Viewer: use :UbipiControl first.", vim.log.levels.WARN); return end
	if operation == "prompt.submit" and ctx.ui.prompt_blocked() then return end
	local input_buf = submission and submission.input_buf
	local input_tick = valid(input_buf) and vim.api.nvim_buf_get_changedtick(input_buf)
	local sent_selection = stamp()
	local envelope = { version = 1, id = uid(), threadId = thread_id, serviceEpoch = snapshot.serviceEpoch,
		runtimeRevision = current_revision(), operation = operation, payload = object_payload(payload) }
	if operation ~= "control.acquire" and operation ~= "control.takeover" then envelope.controlToken = grant and grant.token end
	unresolved[envelope.id] = envelope -- Diagnostic identity only, never replayed.
	record_command({ id = envelope.id, status = "sending" }, envelope)
	-- Local record for mutation gating and held sends; the server reports Busy.
	if operation:match("^history%.") or operation == "thread.handoff" then
		state.history_operation = { id = envelope.id, handoff = operation == "thread.handoff" }
		statusline.update(ctx)
	end
	if terminal then outcomes[envelope.id] = { callback = terminal, captured = captured or stamp(), lifecycle = operation == "thread.kill", transition = operation == "history.navigate", history_refresh = operation == "history.delete" or operation == "history.prune" } end
	if feedback_ui.tracks(operation) then
		local entry = submission and submission.entry
		local side = operation == "side.prompt" and status_data("ubipi-side")
		entry = entry or feedback_ui.add(feedback, envelope.id, operation, envelope.payload, thread_id,
			snapshot.serviceEpoch, current_revision(), side and { conversation = side } or snapshot)
		if side then entry.sideChatId = side.id end
		entry.id, entry.threadId, entry.serviceEpoch, entry.runtimeRevision = envelope.id, thread_id, snapshot.serviceEpoch, current_revision()
		entry.status, entry.sent = "Sending", true
		if valid(input_buf) and operation ~= "side.prompt" and operation ~= "prompt.submit" then
			layout.set_buffer_lines(ctx, input_buf, { "" }, true)
			vim.bo[input_buf].modified = false
		end
		render()
		if operation == "prompt.submit" then transcript.scroll_to_bottom_unless_focused(ctx) end
		vim.cmd("redraw")
		if not backup() then
			entry.status, entry.error, entry.sent = "Not sent", "Local recovery could not be saved. No command was sent.", false
			record_command({ id = envelope.id, status = "failed", error = { message = entry.error } }, envelope, true)
			unresolved[envelope.id], outcomes[envelope.id] = nil, nil
			render()
			return
		end
	end
	request("command", envelope, function(ok, result)
		record_command(ok and result or { id = envelope.id, status = result.delivery == "not_sent" and "failed" or "unknown", error = result }, envelope, true)
		feedback_ui.receipt(feedback, envelope.id, ok, result)
		-- Keep rejected text in place, and never clear edits made while awaiting admission.
		if operation == "prompt.submit" and ok and (result.status == "accepted" or result.status == "completed")
			and same_selection(sent_selection) and valid(input_buf)
			and vim.api.nvim_buf_get_changedtick(input_buf) == input_tick and text(input_buf) == payload.text then
			layout.set_buffer_lines(ctx, input_buf, { "" }, true)
			vim.bo[input_buf].modified = false
		end
		-- Keep pending IDs for status recovery, never for blocking a new send.
		if result.delivery == "not_sent" then unresolved[envelope.id] = nil end
		if callback and same_selection(sent_selection) then callback(ok, result) end
		if not ok and result.delivery == "not_sent" then outcomes[envelope.id] = nil end
		if ok and result.status ~= "accepted" and outcomes[envelope.id] then
			local outcome = outcomes[envelope.id]; outcomes[envelope.id] = nil
			if outcome_current(outcome, result) then outcome.callback(result) end
		end
		if operation == "prompt.submit" then backup() end
		render()
		refresh()
	end)
	return envelope.id
end
local function draft_buffer(name, contents, on_save, on_hide, target_win, wait_for_save)
	local buf = layout.create_buffer(nil, name, "markdown", true)
	-- Unlike nofile, acwrite tracks unsaved edits for restart confirmation.
	vim.bo[buf].buftype = "acwrite"
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, vim.split(contents or "", "\n", { plain = true }))
	vim.bo[buf].modified = false
	drafts[buf] = name
	local function save()
		if not on_save then notify("Recovered inspect-only draft: copy/review it explicitly before submitting."); return end
		action_connection.run(function() if valid(buf) then on_save(buf) end end)
	end
	vim.api.nvim_create_autocmd("BufWriteCmd", { buffer = buf, callback = function()
		-- These editors are pinned to their original thread context. A write must
		-- not be queued for a future connection after the command has returned.
		if wait_for_save then require("ubipi.editor-save").wait(on_save(buf)) else save() end
	end })
	if on_save then
		for _, key in ipairs({ "<C-CR>", "<C-s>" }) do
			vim.keymap.set({ "n", "i" }, key, function()
				vim.cmd("stopinsert")
				save()
			end, { buffer = buf, desc = "Submit editor text" })
		end
	end
	if on_hide then
		local hidden = false
		vim.api.nvim_create_autocmd({ "BufHidden", "BufUnload", "BufWipeout" }, { buffer = buf, callback = function()
			if hidden then return end
			hidden = true
			on_hide()
		end })
	end
	if target_win then vim.api.nvim_set_current_win(target_win) else vim.cmd("botright split") end
	vim.api.nvim_win_set_buf(0, buf)
	return buf
end
local function recovered_draft(draft)
	local buf = draft_buffer(scratch_name("recovered"), draft.text)
	if draft.endofline ~= nil then vim.bo[buf].endofline, vim.bo[buf].fixendofline = draft.endofline, false end
	vim.b[buf].ubipi_review_command_id, vim.b[buf].ubipi_review_command_epoch = draft.review_command_id, draft.review_command_epoch
	vim.b[buf].ubipi_review_host, vim.b[buf].ubipi_review_thread = draft.review_host, draft.review_thread
	if draft.review_command_id and draft.review_command_epoch then
		vim.keymap.set("n", "gS", function()
			if not draft.review_host or not draft.review_thread or thread_id ~= draft.review_thread or not hello
				or hello.hostId ~= draft.review_host then
				notify("Attach to the original review thread on " .. owner_label(draft.review_host) .. " before status lookup."); return
			end
			request("command.status", { serviceEpoch = draft.review_command_epoch, commandId = draft.review_command_id }, function(ok, result)
				if ok then draft_buffer(scratch_name("review-save-receipt"), operation_summary(nil, result)) else notify(result.message or "Save status unavailable.") end
			end)
		end, { buffer = buf, desc = "Inspect recovered original review save" })
	end
	return buf
end
local function local_snapshot()
	local saved_drafts = {}
	for buf, name in pairs(drafts) do if valid(buf) then table.insert(saved_drafts, { name = name, text = text(buf), endofline = vim.bo[buf].endofline, review_command_id = vim.b[buf].ubipi_review_command_id, review_command_epoch = vim.b[buf].ubipi_review_command_epoch,
			review_host = vim.b[buf].ubipi_review_host, review_thread = vim.b[buf].ubipi_review_thread }) end end
	return { cwd = vim.fn.getcwd(), service_thread = thread_id, service_root = M.config.service_root,
		service_remote = M.config.service_remote,
		expected_host = M.config.expected_host, owner_states = owner_states,
		selected_cwd = selected_cwd, new_thread_project = state.new_thread_project, pending_settings = pending_settings, feedback = feedback,
		role = M.config.role,
		host = hello and hello.hostId, saved_at = os.date("!%Y-%m-%dT%H:%M:%SZ"),
		input_lines = valid(state.input_buf) and vim.api.nvim_buf_get_lines(state.input_buf, 0, -1, false) or { "" },
		side_draft = valid(side_input_buf) and text(side_input_buf) or restored_side_draft,
		unresolved = unresolved, pending_host = pending_host, pending_host_select = pending_host_select,
		drafts = saved_drafts }
end
backup = function()
	if not valid(state.input_buf) and next(drafts) == nil then return true end
	recovery_id = recovery_id or uid()
	local ok, err = pcall(require("ubipi.service-drafts").save, recovery_id, local_snapshot())
	if not ok then notify("Could not preserve local drafts: " .. tostring(err), vim.log.levels.ERROR) end
	return ok
end
local function can_close_frontend()
	for _, buf in ipairs(vim.api.nvim_list_bufs()) do
		if vim.bo[buf].modified and buf ~= state.input_buf and buf ~= state.transcript_buf and not drafts[buf] then
			notify("Save unrelated modified buffers before closing/restarting the frontend."); return false
		end
	end
	return true
end
ctx = { state = state, config = M.config,
	ui = { notify = notify }, logs = { add = function(level, message, details)
		logs.add(level, message, details, { thread = thread_id, host = owner_key(), host_label = current_owner_label() })
		logs.display(message, level)
	end },
	notices = { empty_thread = "Send a message to begin." },
	buffer = { valid = valid, set_modifiable = function(buf, value) vim.bo[buf].modifiable = value end },
	thread = { setup_keymaps = function() end }, transcript = {} }
ctx.ui.subagent_messageable = function()
	local owner = authority and authority.owner_view and authority.owner_view.data or snapshot
	return owner and owner.teamMessageable == true
end
ctx.ui.prompt_blocked = function()
	local owner = authority and authority.owner_view and authority.owner_view.data or snapshot
	if owner and #owner.interactions.pending > 0 then
		notify("Respond to the request in the input pane before sending your message.", vim.log.levels.WARN)
		return true
	end
	return false
end
-- Initial or requested control is on its way; a takeover prompt does not count.
-- `control_acquisition` is the stamp of the in-flight acquire_control.
ctx.ui.control_acquiring = function()
	local acquisition = ctx.ui.control_acquisition
	return auto_control_selection ~= nil or acquisition ~= nil and same_selection(acquisition)
end
ctx.transcript.win_valid = function()
	state.transcript_win = buffer.find_window(state.transcript_buf, state.transcript_win)
	return state.transcript_win ~= nil
end
ctx.transcript.refresh_ui = function()
	if approval_request and not state.pending_ui_requests[approval_request] then
		approval_request, approval_context = nil, nil
	end
	if state.frontend_visible then
		if not rendered_transcript or rendered_transcript.buf ~= state.transcript_buf then render()
		else statusline.update(ctx); transcript.render(ctx) end
	end
	if sync_pending then vim.schedule(sync_pending) end
end
-- Pins live in host summaries, not the conversation snapshot.
local function thread_pinned()
	if not thread_id then return nil end
	local host = require("ubipi.service-hosts").find(M.config.expected_host)
	for _, row in ipairs(host and host.rows or {}) do
		if row.id == thread_id then return row.pinned == true end
	end
	return false
end
-- This thread's row; with `organization`, the row that owns its project,
-- which for a subagent is its parent thread's.
local function thread_row(rows, organization)
	local row
	for _, item in ipairs(rows or {}) do
		if item.id == thread_id then row = item break end
	end
	if not (organization and row and row.parentThreadId) then return row end
	for _, item in ipairs(rows) do
		if item.id == row.parentThreadId then return item end
	end
	return row
end
-- Say so before sending what makes no sense for a coordinator.
ctx.ui.refused_by_coordinator = function(action)
	if not (state.project and state.project.role == "coordinator") then return false end
	notify("A project's coordinator can't be " .. action .. ".")
	return true
end
-- The thread's project as the hub shows it, for the statusline and a coordinator's transcript header.
local function thread_project_display()
	local hosts = require("ubipi.service-hosts")
	if not thread_id then
		local id, place = state.new_thread_project, hosts.unstarted_place(selected_cwd)
		if not id or not place then return nil end
		local project = hosts.project(id) or {}
		return { id = id, name = project.name, color = project.color, directory = hosts.place_name(id, place) }
	end
	local host = hosts.find(M.config.expected_host)
	local row = thread_row(host and host.rows, true)
	if not row then return nil end
	local project = hosts.project(row.projectId)
	local display = project and { id = project.id, name = project.name, color = project.color, role = row.role } or { role = row.role }
	if row.place then
		display.directory = hosts.place_name(row.projectId, row.place)
		display.repository = row.place.repo and hosts.repository_name(project, row.place.repo)
	end
	if row.role == "coordinator" then
		display.repos, display.threads = project and project.repos, hosts.project_threads(row.projectId)
	end
	return display
end
local function notification_status()
	return require("ubipi.service-hosts").notification_status(M.config.expected_host, thread_id)
end
-- Team member names label message headers; colors tint them. Returns whether
-- names changed, which requires rebuilding the transcript text.
function M.update_team_members()
	local members = hello and thread_id and require("ubipi.service-hosts").team_members(hello.hostId, state.parent_thread_id or thread_id) or {}
	local labels, colors = {}, {}
	for _, member in ipairs(members) do
		labels[member.runId] = member.slug
		if member.slug then colors[member.slug] = member.color end
	end
	local relabel = not vim.deep_equal(labels, state.team_labels)
	state.members, state.team_labels = members, labels
	if not vim.deep_equal(colors, state.team_colors) then state.team_colors = colors end
	return relabel
end
function M.host_rows_changed(identity, desktop_changed)
	if identity == M.config.expected_host and M.update_team_members() and state.frontend_visible then refresh(true) end
	-- A coordinator's header counts the project's threads on every host.
	local coordinator = state.project and state.project.role == "coordinator"
	if identity ~= M.config.expected_host and not coordinator and not desktop_changed and not require("ubipi.service-hosts").is_hub(identity) then return end
	local pinned, notifications, project = thread_pinned(), notification_status(), thread_project_display()
	if pinned == state.pinned and notifications == state.notification_status and vim.deep_equal(project, state.project)
		and not (coordinator and current_owner_label() ~= state.host_name) then return end
	local moved = (project and project.directory) ~= (state.project and state.project.directory)
	state.pinned, state.notification_status, state.project = pinned, notifications, project
	if moved or project and project.role == "coordinator" then render(true)
	elseif state.frontend_visible then statusline.update(ctx) end
end
local function update_status_state()
	if state.history_operation and snapshot and snapshot.conversation.statuses["ubipi-history-revert"] == "pending" then
		state.history_operation.reverting = true
	end
	local owner = authority and authority.owner_view and authority.owner_view.data or snapshot
	local queue = authority and authority.queue_view and authority.queue_view.data or snapshot and snapshot.acceptedQueue
	local initial = thread_id and startup_status and startup_status.thread_id == thread_id and startup_status or nil
	local defaults = initial or not thread_id and startup_options and startup_options.defaults or {}
	local conversation = snapshot and snapshot.conversation
	local statuses = conversation and conversation.statuses or {}
	local pi_state = owner and owner.piState or {}
	state.thread_name = pi_state.sessionName ~= "" and pi_state.sessionName or nil
	state.thread_id = thread_id
	local parent_id = owner and owner.parentThreadId
	if owner then state.parent_thread_id = parent_id end
	M.update_team_members()
	state.thread_cwd = owner and owner.interactions.runtime and owner.interactions.runtime.cwd or selected_cwd
	state.host_name = current_owner_label()
	state.pinned = thread_pinned()
	state.project = thread_project_display()
	state.connection_status = job and (hello and "connected" or "connecting") or state.finding_rex_host and "connecting" or "disconnected"
	local status_error = owner and owner.error or not attachment and thread_error or nil
	-- The stop's own outcome reports these; the thread log still records them.
	local stopping = kill_pending and kill_pending.status ~= "confirming"
	if status_error and state.status_error ~= status_error and not stopping then notify(status_error, vim.log.levels.ERROR) end
	state.status_error = status_error
	local terminal = owner and (owner.phase == "stopped" or owner.phase == "failed") and owner.phase
	state.client_status = attachment and (terminal and ("thread " .. terminal) or control_current() and "active"
		or owner and owner.phase == "initializing" and "starting" or "view only")
		or (thread_id and ("thread " .. (thread_status or "unattached"):lower()) or starting and "starting" or "unstarted")
	if action_connection and action_connection.status then state.client_status = action_connection.status:lower() end
	if kill_pending and kill_pending.status == "stopping" then state.client_status = "stopping"
	elseif kill_pending and kill_pending.status == "unknown" then state.client_status = "stop outcome unknown" end
	state.can_kill_thread = not kill_pending and not not can_kill_thread()
	require("ubipi.keymaps").update_kill({ state = state, actions = M, buffer = ctx.buffer })
	state.access_mode = (statuses["ubipi-access-mode"] or ""):match("^Mode: (%w+)$") or defaults.accessMode
	state.integration_mode = (statuses["ubipi-integration-mode"] or ""):match("^Integration: ([%w-]+)$") or defaults.integrationMode
	state.review_mode = (statuses["ubipi-review-mode"] or ""):match("^Review: (%w+)$") or defaults.reviewMode
	state.notification_status = notification_status()
	state.workspace = owner and owner.workspace or (not thread_id and { localCheckout = true, cwd = selected_cwd } or nil)
	local ids = {}
	for _, repo in ipairs(state.workspace and state.workspace.repositories or {}) do
		if repo.id then table.insert(ids, repo.id) end
	end
	local workspace_key = #ids > 0 and table.concat(ids, ":") or state.workspace and state.workspace.id
	local stats_key = workspace_key and table.concat({ tostring(thread_id), tostring(current_revision()), workspace_key }, "/")
	if stats_key ~= workspace_stats.key then
		state.workspace_diff, workspace_stats.key, workspace_stats.due = nil, stats_key, 0
	end
	local model = pi_state.model or defaults.model
	state.provider = model and model.provider
	state.model_id = model and model.id
	state.thinking_level = pi_state.thinkingLevel or defaults.thinkingLevel
	state.model_status = statuses["ubipi-model-readiness"] == "unavailable" and "unavailable"
		or (not thread_id or initial) and (defaults.modelStatus or (not startup_options and "loading" or nil)) or nil
	if state.model_status == "unavailable" then state.provider, state.model_id = nil, nil end
	local context_window = defaults.contextWindow
	if pending_settings["access.set"] then state.access_mode = pending_settings["access.set"].mode end
	if pending_settings["integration.set"] then state.integration_mode = pending_settings["integration.set"].mode end
	if pending_settings["review.set"] then state.review_mode = pending_settings["review.set"].mode end
	if pending_settings["model.set"] then
		local pending = pending_settings["model.set"]
		if pending.provider ~= state.provider or pending.modelId ~= state.model_id then state.thinking_level = nil end
		state.provider, state.model_id = pending.provider, pending.modelId
		state.model_status = nil
		context_window = nil
		for _, option in ipairs(startup_options and startup_options.models or {}) do
			if option.provider == pending.provider and option.id == pending.modelId then
				context_window = option.contextWindow
				break
			end
		end
	end
	if pending_settings["thinking.set"] then state.thinking_level = pending_settings["thinking.set"].level end
	state.thread_stats = conversation and conversation.stats or initial and initial.threadStats
	local partial = conversation and conversation.partialAssistant
	state.streaming_usage = partial and not partial.interrupted and partial.message.usage or nil
	if not thread_id then
		state.thread_stats = { tokens = { input = 0, output = 0 }, cost = 0,
			contextUsage = { tokens = 0, contextWindow = context_window or vim.NIL } }
	end
	-- Retire each startup fallback once its owner value has arrived.
	if initial then
		if statuses["ubipi-access-mode"] then initial.accessMode = nil end
		if statuses["ubipi-integration-mode"] then initial.integrationMode = nil end
		if statuses["ubipi-review-mode"] then initial.reviewMode = nil end
		if pi_state.model then initial.model, initial.modelStatus = nil, nil end
		if statuses["ubipi-model-readiness"] == "unavailable" then initial.model, initial.modelStatus = nil, nil end
		if pi_state.thinkingLevel then initial.thinkingLevel = nil end
		if conversation and conversation.stats then initial.threadStats = nil end
	end
	state.bash_running_count = tonumber(owner and owner.runningCommands) or 0
	state.bash_unresolved_count = tonumber(owner and owner.unresolvedCommands) or 0
	state.spawn_running_count = 0
	for _, run in ipairs(owner and owner.subagentRuns or {}) do
		if run.status == "running" then state.spawn_running_count = state.spawn_running_count + 1 end
	end
	state.thread_activity = attachment and owner and owner.status or nil
	local initializing = attachment ~= nil and owner and owner.phase == "initializing"
	local acquiring = attachment ~= nil and not terminal and ctx.ui.control_acquiring()
	state.is_loading = state.finding_rex_host or job ~= nil and (not hello or thread_status == "checking" or thread_status == "attaching"
		or thread_status == "restoring" or initializing or acquiring)
	local stages = { checking = "checking thread", attaching = "receiving thread", restoring = "starting process" }
	state.loading_stage = state.is_loading and (not hello and "connecting" or stages[thread_status]
		or owner and owner.trust and owner.trust.state == "pending" and "waiting for trust"
		or initializing and "initializing process" or "acquiring control") or nil
	state.is_agent_running = state.thread_activity == "Working" or state.thread_activity == "Compacting"
	state.is_streaming = attachment ~= nil and pi_state.isStreaming == true
	state.is_retrying = state.thread_activity == "Retrying"
	state.busy_label = state.thread_activity == "Busy"
		and (statuses["ubipi-history-revert"] == "pending" and "reverting files" or owner.busyLabel or "working") or nil
	require("ubipi.local-activity").set("thread-load", state.is_loading and state.loading_stage or nil)
	local side_raw = statuses["ubipi-side"]
	if side_raw ~= side_actions.status_raw then
		side_actions.status_raw, side_actions.status = side_raw, status_data("ubipi-side")
	end
	local side = side_actions.status
	local side_activity = side and side.activity
	state.side_activity_label = not terminal and side and side.running
		and (type(side_activity) == "string" and side_activity ~= "" and side_activity:gsub("[%c]", " ") or "Working") or nil
	state.pending_user_messages = queue and queue.items or {}
	state.submission_sending = feedback_ui.sending(feedback, thread_id)
	state.queue_edit_item = queue and queue.reservation and queue.reservation.itemId
	local previous = state.pending_ui_requests
	state.pending_ui_requests, state.active_ui_request_id = {}, nil
	for _, item in ipairs(owner and owner.interactions.pending or {}) do
		if not item.submitted and not pending_replies[item.request.id] then
			local id = item.request.id
			state.pending_ui_requests[id] = previous[id] or { label = item.request.method }
			state.active_ui_request_id = state.active_ui_request_id or id
		end
	end
	if approval_request and state.pending_ui_requests[approval_request] then state.active_ui_request_id = approval_request end
end
ctx.transcript.metadata_lines = function() return transcript.metadata_lines(ctx) end
render = function(metadata_only)
	if frontend_leaving then return end
	-- A pending open may detach this frontend. Finish the current state update first.
	if pending_new_thread then vim.schedule(function() sync_new_thread() end) end
	if not valid(state.transcript_buf) then return end
	local conversation = snapshot and snapshot.conversation
	local display_snapshot = snapshot
	local previewing = snapshot and snapshot.preview and not conversation.hydrated
	if previewing then
		-- Display data only: never merge preview into authority, feedback or approvals.
		conversation = snapshot.preview
		display_snapshot = { conversation = conversation, acceptedQueue = { items = {} } }
	end
	update_status_state()
	publish_attachment()
	if sync_pending then vim.schedule(sync_pending) end
	if not state.frontend_visible then return end
	layout.update_input_sidebar(ctx)
	if valid(state.input_buf) then
		-- Drafting stays local even while history or workspace state is synchronizing.
		vim.bo[state.input_buf].modifiable = true
	end
	local inputs = { messages = conversation and conversation.messages, keys = conversation and conversation.messageKeys,
		partial = conversation and conversation.partialAssistant, tools = conversation and conversation.tools,
		permissions = conversation and conversation.permissions, omittedPermissions = conversation and conversation.omittedPermissions,
		omittedMessages = conversation and conversation.omittedMessages, diagnostics = conversation and conversation.diagnostics,
		feedback = feedback, queue = snapshot and snapshot.acceptedQueue.items,
		buf = state.transcript_buf, nested = state.show_nested_tools, workspace = state.workspace,
		selection = selection, revision = current_revision(), generation = generation,
		handoff = display_snapshot and display_snapshot.handoffId }
	local metadata = transcript.metadata_lines(ctx)
	-- Collected items hold absolute line numbers, so a header of another height needs them collected again.
	local header_resized = rendered_metadata and #metadata ~= #rendered_metadata
	local body_changed = header_resized
		or not (metadata_only and rendered_transcript) and not vim.deep_equal(inputs, rendered_transcript)
	local metadata_changed = not vim.deep_equal(metadata, rendered_metadata)
	if body_changed then
		local visible, unplaced = feedback_ui.timeline_messages(previewing and {} or feedback, thread_id, display_snapshot)
		if #unplaced > 0 and state.unplaced_submissions ~= #unplaced then
			local count = #unplaced == 1 and "1 message" or #unplaced .. " messages"
			notify("Couldn't place " .. count .. " in the conversation. See :UbipiLogs for details.", vim.log.levels.WARN)
		end
		state.unplaced_submissions = #unplaced
		if inputs.handoff then
			for i, message in ipairs(visible) do
				if message.customType == "ubipi-handoff-request" and type(message.details) == "table"
					and message.details.invocationId == inputs.handoff then
					for j = #visible, i, -1 do visible[j] = nil end
					break
				end
			end
		end
		local messages = require("ubipi.messages")
		local lines, items = messages.collect_message_lines(ctx, visible, conversation and conversation.tools, transcript_cache)
		transcript.update_lines(ctx, messages.split_transcript_lines(lines, state))
		transcript.apply_collected_transcript_items(ctx, items)
		-- Feedback is local mutable state; owner snapshot sections are immutable.
		inputs.feedback = vim.deepcopy(feedback)
		rendered_transcript = inputs
	elseif metadata_changed then
		transcript.update_metadata(ctx)
	end
	rendered_metadata = metadata
	local side_feedback = {}
	for _, entry in ipairs(feedback) do
		if entry.operation == "side.prompt" and entry.threadId == thread_id then table.insert(side_feedback, entry) end
	end
	local side_raw = side_actions.status_raw
	if valid(side_buf) and (side_buf ~= rendered_side_buf or side_raw ~= rendered_side
		or not vim.deep_equal(side_feedback, rendered_side_feedback)) then
		rendered_side_buf, rendered_side, rendered_side_feedback = side_buf, side_raw, vim.deepcopy(side_feedback)
		local side = side_actions.status
		if side and side.id and side.id ~= side_id then
			if side_id and valid(side_input_buf) then
				side_actions.drafts[side_id] = text(side_input_buf)
				local draft = side_actions.drafts[side.id] or side.draft or ""
				layout.set_buffer_lines(ctx, side_input_buf, vim.split(draft, "\n", { plain = true }), true)
				vim.bo[side_input_buf].modified = false
			end
			side_draft_saved = side.draft or ""
			side_after_draft = nil
			side_id = side.id
		end
		local visible = feedback_ui.side_timeline_messages(feedback, thread_id, side)
		side_view.render(side_buf, visible, side and side.tools, side and side.id)
		side_view.set_title(side and side.title)
	end
	-- Every snapshot is a pure render; never replay event/effect handlers.
	if body_changed or metadata_changed then transcript.render(ctx) end
	if initial_scroll_pending then
		initial_scroll_pending = false
		transcript.scroll_to_bottom_unless_focused(ctx)
	end
	statusline.update(ctx)
	-- Evaluate after layout/scroll work has finished, never on snapshot receipt alone.
	vim.schedule(acknowledge_viewed_response)
end
local function refresh_workspace_stats()
	local function ready()
		if not state.frontend_visible or not job or not attachment or not snapshot or snapshot.error
			or snapshot.phase ~= "ready" or snapshot.runtimeRevision ~= current_revision()
			or authority and snapshot.serviceEpoch ~= authority.epoch then return false end
		local runtime, workspace, trust = snapshot.interactions.runtime, snapshot.workspace, snapshot.trust
		local pi_state = snapshot.piState
		return runtime and runtime.active and pi_state and pi_state.sessionId == runtime.sessionId and pi_state.sessionFile == runtime.sessionFile
			and workspace and workspace_stats.key and workspace.transitionPending == false
			and workspace.cwd == runtime.cwd and workspace.sessionFile == runtime.sessionFile
			and trust and trust.state == "ready" and trust.cwd == runtime.cwd and trust.sessionFile == runtime.sessionFile
	end
	if not ready() then return end
	if workspace_stats.pending then return end
	local now = vim.uv.hrtime() / 1e6
	if now < workspace_stats.due then return end
	local captured = stamp()
	workspace_stats.pending, workspace_stats.due = captured, now + 20000
	request("resource.read", { kind = "workspaceStats", runtimeRevision = captured.revision }, function(ok, result)
		if workspace_stats.pending == captured then workspace_stats.pending = nil end
		if not same_context(captured) or not ready() then return end
		state.workspace_diff = ok and result.data ~= vim.NIL and result.data or nil
		statusline.update(ctx)
	end)
end
local function apply_snapshot(value)
	if value.threadId ~= thread_id then return end
	observe_authority(value, true)
	local previous = snapshot
	if snapshot and value.serviceEpoch == snapshot.serviceEpoch and value.sequence < snapshot.sequence then return end
	snapshot = snapshots.merge(snapshot, value)
	logs.thread_state(owner_key(), current_owner_label(), thread_id, snapshot)
	local same_runtime = previous and previous.serviceEpoch == snapshot.serviceEpoch
		and previous.runtimeRevision == snapshot.runtimeRevision
	if not same_runtime then
		state.pending_transcript_scroll = nil
		viewed_response = nil
	end
	if grant and not control_current() then grant = nil; close_approval() end
	if approval_request then
		local live = false
		for _, item in ipairs(snapshot.interactions.pending) do if item.request.id == approval_request and not item.submitted then live = true end end
		if not live then close_approval() end
	end
	for _, receipt in ipairs(snapshot.commands or {}) do record_command(receipt) end
	for _, item in ipairs(snapshot.acceptedQueue.items or {}) do record_queue(item) end
	feedback_ui.reconcile(feedback, snapshot)
	-- History received while hidden is aligned only when it is first drawn.
	if (snapshot.conversation.hydrated or snapshot.preview) and (not previous or not previous.conversation.hydrated and not previous.preview) then
		initial_scroll_pending = true
	end
	local render_started = vim.uv.hrtime() / 1e6
	render()
	if snapshot.preview and not snapshot.conversation.hydrated and state.frontend_visible then
		-- Flush the readable preview now, before a queued hydrated snapshot can replace it.
		vim.cmd("redraw")
		if load_metrics and not load_metrics.previewMs then load_metrics.previewMs = vim.uv.hrtime() / 1e6 - load_metrics.started end
	end
	if load_metrics then
		load_metrics.renderMs = (load_metrics.renderMs or 0) + vim.uv.hrtime() / 1e6 - render_started
		if snapshot.phase == "ready" and snapshot.conversation.hydrated then
			local details = vim.tbl_extend("force", {}, load_metrics, { elapsedMs = vim.uv.hrtime() / 1e6 - load_metrics.started,
				subagent = snapshot.startupTimings, messages = #snapshot.conversation.messages })
			details.started = nil
			logs.add("info", "Thread loading timings", details,
				{ thread = thread_id, host = owner_key(), host_label = current_owner_label(), key = "load:" .. generation .. ":" .. selection })
			load_metrics = nil
		end
	end
	if auto_control_selection then
		local runtime, trust, pi_state = snapshot.interactions.runtime, snapshot.trust, snapshot.piState
		-- First launch can block on trust before Pi publishes its thread state.
		local trust_dialog = snapshot.phase == "initializing" and trust and trust.state == "pending"
			and runtime and trust.cwd == runtime.cwd and trust.sessionFile == runtime.sessionFile
			and #snapshot.interactions.pending > 0
		-- The restart acknowledgment can arrive before the old runtime's last snapshot.
		local restarting = auto_control_selection.restart_revision == snapshot.runtimeRevision
		if not same_selection(auto_control_selection) or snapshot.error then
			auto_control_selection = nil
		elseif not restarting and current_controller() then
			auto_control_selection = nil
		elseif not restarting and (snapshot.phase == "initializing" or snapshot.phase == "ready")
			and snapshot.runtimeRevision == current_revision() and runtime and runtime.active
			and (trust_dialog or pi_state and pi_state.sessionId == runtime.sessionId and pi_state.sessionFile == runtime.sessionFile) then
			auto_control_selection = nil
			acquire_control(false, stamp())
		end
		-- The snapshot was rendered while acquisition was still pending.
		if not auto_control_selection then render(true) end
	end
	if state.frontend_visible then tree.update(tree_ctx) end
	if advance_start then advance_start() end
	if ctx.ui.resume_history_send then ctx.ui.resume_history_send() end
end
refresh = function(immediate, callback)
	if callback then table.insert(refresh_callbacks, callback) end
	dirty = true
	refresh_urgent = refresh_urgent or immediate == true
	if refreshing or not attachment or not job then return end
	local now = vim.uv.hrtime() / 1000000
	local interval = state.frontend_visible and 100 or 1000
	local delay = refresh_urgent and 0 or math.max(0, last_refresh + interval - now)
	local due = now + delay
	if refresh_scheduled and refresh_due <= due then return end
	refresh_timer = refresh_timer or vim.uv.new_timer()
	refresh_timer:stop()
	refresh_scheduled, refresh_due = true, due
	local gen, target, selected, selected_selection = generation, attachment, thread_id, selection
	local ticket = {}
	refresh_ticket = ticket
	refresh_timer:start(math.ceil(delay), 0, vim.schedule_wrap(function()
		if ticket ~= refresh_ticket or gen ~= generation or target ~= attachment or selected ~= thread_id or selected_selection ~= selection then return end
		refresh_scheduled, refresh_due = false, nil
		local flight, completed = {}, refresh_callbacks
		refresh_callbacks = {}
		dirty, refreshing, refresh_urgent = false, flight, false
		last_refresh = vim.uv.hrtime() / 1000000
		request("snapshot", snapshots.query(snapshot, hello), function(ok, value)
			if refreshing ~= flight then return end
			refreshing = false
			if gen == generation and target == attachment and selected == thread_id and selected_selection == selection then
				if ok then apply_snapshot(value)
				else cancel_new_thread("Could not load thread directory: " .. (value.message or "Snapshot request failed.")) end
				for _, done in ipairs(completed) do done(ok, value) end
			end
			if dirty then refresh() end
		end)
	end))
end
local function reset_refresh(detached, preserve_body)
	if refresh_timer then refresh_timer:stop() end
	-- Selection changes retain ownership of an outstanding read until its reply;
	-- only a disconnected bridge guarantees that reply can never arrive.
	if detached then refreshing = false end
	refresh_scheduled, dirty, refresh_urgent = false, false, false
	refresh_callbacks = {}
	refresh_ticket, refresh_due, last_refresh = nil, nil, -math.huge
	if not preserve_body then
		transcript_cache, rendered_transcript, rendered_metadata = {}, nil, nil
		rendered_side, rendered_side_buf, initial_scroll_pending = nil, nil, false
	end
end
local function disconnected(reason, details, intentional)
	reconnect_ticket = nil
	if intentional then reconnect_enabled = false end
	local entry
	if reason then
		entry = logs.add(intentional and vim.log.levels.INFO or vim.log.levels.WARN, "Connection closed: " .. tostring(reason),
			vim.tbl_extend("force", { host = current_owner_label(), endpoint = M.config.service_remote or M.config.service_root or "local",
				host_id = M.config.expected_host, service_epoch = hello and hello.serviceEpoch, connection_id = hello and hello.connectionId,
				attachment = attachment, generation = generation }, details or {}),
			{ thread = thread_id, host = owner_key(), host_label = current_owner_label(), key = "connection:" .. generation })
	end
	cancel_new_thread("Connection lost while loading thread directory. No new frontend was opened.")
	if action_connection then
		action_connection.disconnected()
		action_connection.cancel()
	end
	-- Creation may have succeeded remotely while its reply was lost. Keep only
	-- a prompt that has never reached prompt.submit; reconcile creation first.
	local waiting_start = pending_host and starting and not starting.context and not starting.busy
		and starting.entry and not starting.entry.sent and starting or nil
	for _, envelope in pairs(unresolved) do
		record_command({ id = envelope.id, status = "unknown", error = { message = "Connection lost before the outcome was confirmed. Reconnect to check its status." } }, envelope)
	end
	tree.close(tree_ctx)
	state.history_operation, state.history_send = nil, nil
	offers = {}
	resources.invalidate()
	generation = generation + 1
	job, attachment, grant, authority, hello, startup_options, startup_status = nil, nil, nil, nil, nil, nil, nil
	startup_options_context, startup_options_pending = nil, nil
	workspace_stats.pending, workspace_stats.key, workspace_stats.due, state.workspace_diff = nil, nil, 0, nil
	thread_status, thread_error, selection_intent, after_host_settled = "unattached", nil, nil, nil
	-- The server discards an unused window once its last viewer detaches.
	if ctx.ui.window_id and thread_id and not ctx.ui.window_submission and not pending_host then
		thread_id, reopen_window = nil, true
	end
	feedback_ui.interrupt(feedback)
	callbacks, outcomes, auto_control_selection, starting, resume_check = {}, {}, nil, waiting_start, nil
	ctx.ui.window_id, ctx.ui.window_submission = nil, nil
	if waiting_start then waiting_start.entry.status = "Waiting for connection" end
	kill_pending = nil
	-- Keep the rendered transcript; reattaching resumes from it instead of redrawing everything.
	reset_refresh(true, true)
	close_approval()
	render()
	if reconnect_enabled and M.config.role == "thread" then
		reconnect_attempts = reconnect_attempts + 1
		local ticket = {}
		reconnect_ticket = ticket
		vim.defer_fn(function()
			if reconnect_ticket ~= ticket or not reconnect_enabled or job then return end
			connect(true)
		end, math.min(30000, 1000 * 2 ^ math.min(reconnect_attempts - 1, 5)))
	end
	return entry
end
attach = function(id, initial)
	if not job then return end
	if not initial then ctx.ui.window_id = nil end
	if pending_new_thread and pending_new_thread.thread ~= id then cancel_new_thread() end
	auto_control_selection = nil
	tree.close(tree_ctx)
	state.history_operation, state.history_send = nil, nil
	offers = {}
	if pending_host then pending_host_select = false end
	resources.invalidate()
	selection = selection + 1
	-- Keep the current body/cache while the replacement snapshot is in flight.
	reset_refresh(false, true)
	if not load_metrics then load_metrics = { started = vim.uv.hrtime() / 1e6 } end
	local gen, selected = generation, selection
	-- Reattaching to the snapshot still on screen fetches only what changed, not the full history.
	local base = not initial and snapshot and snapshot.threadId == id and snapshot.conversation
		and hello and vim.tbl_contains(hello.capabilities, "snapshot.resume") and snapshot or nil
	local known = base and snapshots.query(base, hello).known
	if not known then base = nil end
	thread_status, thread_error, state.control_loss_reason = "attaching", nil, nil
	render(true)
	local function attached(ok, value)
		if gen ~= generation or selected ~= selection then return end
		if not ok then
			fail_start("Couldn't connect to the thread. Find your message in :UbipiDrafts.")
			thread_status, thread_error = "unavailable", value.message .. " Use :UbipiReconnect to retry or :UbipiThreads to explicitly reopen."
			render()
			return
		end
		thread_status, thread_error = nil, nil
		close_approval()
		-- The server answers a known snapshot with changed sections only, relative to base.
		local resumed = base ~= nil and value.snapshot.conversation == nil
		reset_refresh(false, resumed)
		thread_id, attachment, grant, snapshot, authority = id, value.attachmentId, nil, resumed and base or nil, nil
		local initial_draft = state.initial_draft
		if initial_draft then
			state.initial_draft = nil
			local buf = state.input_buf
			if id == initial_draft.thread_id and buf == initial_draft.buf and valid(buf)
				and vim.api.nvim_buf_get_changedtick(buf) == initial_draft.tick and text(buf) == "" then
				local read, lines = pcall(vim.fn.readfile, initial_draft.path, "b")
				if read then layout.set_buffer_lines(ctx, buf, lines, true)
				else notify("Could not load the fork's input draft.", vim.log.levels.WARN) end
			end
			vim.uv.fs_unlink(initial_draft.path)
		end
		auto_control_selection = stamp()
		apply_snapshot(value.snapshot)
		local lookups, seen = {}, {}
		for command_id, envelope in pairs(unresolved) do
			if envelope.threadId == id then
				table.insert(lookups, { id = command_id, epoch = envelope.serviceEpoch })
				seen[command_id] = true
			end
		end
		-- Completed receipts can fall outside the snapshot's recent-command
		-- window. Recover every retained send by its original identity, even
		-- when its admission acknowledgment already cleared `unresolved`.
		for _, entry in ipairs(feedback) do
			if entry.threadId == id and entry.sent and not seen[entry.id] then
				table.insert(lookups, { id = entry.id, epoch = entry.serviceEpoch })
				seen[entry.id] = true
			end
		end
		local attached, next_lookup = attachment, 0
		local function lookup_next()
			if gen ~= generation or attached ~= attachment then return end
			next_lookup = next_lookup + 1
			local lookup = lookups[next_lookup]
			if not lookup then return end
			request("command.status", { serviceEpoch = lookup.epoch, commandId = lookup.id }, function(found, receipt)
				if gen ~= generation or attached ~= attachment then return end
				if found then
					feedback_ui.receipt(feedback, lookup.id, true, receipt, true)
					record_command(receipt)
					render()
					refresh()
				end
				lookup_next()
			end)
		end
		-- Stay well below the 32-request bridge/IPC limit, reserving room for
		-- snapshots, ordinary UI requests and controller heartbeats.
		for _ = 1, 4 do lookup_next() end
	end
	if initial then attached(true, initial)
	else request("attach", { threadId = id, label = "neovim@" .. vim.fn.hostname(), known = known }, attached) end
end
do
local check_selection
local function settle_host(envelope, receipt, captured, recovery)
	if pending_host ~= envelope or receipt and receipt.status ~= "completed" and receipt.status ~= "failed" then return false end
	local select_result, continuation = pending_host_select, after_host_settled
	pending_host, pending_host_select, after_host_settled = nil, nil, nil
	if continuation then continuation(); return true end
	if not receipt then
		if thread_id and not attachment then check_selection()
		else thread_status, thread_error = nil, nil; render() end
		return true
	end
	if not select_result or not same_selection(captured) then return true end
	if receipt.result then
		thread_id = receipt.result.threadId
		if envelope.operation == "host.create" and startup_status then startup_status.thread_id = thread_id end
		feedback_ui.bind(feedback, envelope.id, thread_id)
		if recovery then
			check_selection(recovery)
		else
			backup()
			attach(thread_id, receipt.attachmentId and receipt or nil)
		end
	else
		fail_start("Couldn't start the thread. Find your message in :UbipiDrafts.")
		local message = receipt.error and receipt.error.message or "Host request failed."
		thread_status, thread_error = "unavailable", message .. " Use :UbipiReconnect to retry or :UbipiThreads to explicitly reopen."
		render()
	end
	return true
end
local unconfirmed_request = "Couldn't confirm whether the request succeeded. Check :UbipiHostRequest before trying again."
local function host_operation(operation, payload)
	if not hello or not job then notify("Connect to the service first; no host request was sent."); return end
	if pending_host then notify("Check the previous request with :UbipiHostRequest first."); return end
	local captured = stamp()
	local envelope = { id = uid(), serviceEpoch = hello.serviceEpoch, operation = operation, payload = payload }
	pending_host, pending_host_select = envelope, true
	if starting and starting.entry then starting.entry.hostRequest = envelope.id end
	thread_status, thread_error = "restoring", nil
	render()
	vim.cmd("redraw")
	if not backup() then
		pending_host, pending_host_select = nil, nil
		thread_status, thread_error = "unavailable", "Couldn't save recovery information. No request was sent."
		fail_start(thread_error)
		render()
		return
	end
	record_command({ id = envelope.id, status = "sending" }, envelope)
	local method = operation == "host.create" and payload.provisional and "window.open" or "host.command"
	if method == "window.open" then ctx.ui.window_id = envelope.id end
	request(method, envelope, function(ok, receipt)
		-- The hub checks the project before it allocates anything, so this create had no effect.
		local refused = not ok and receipt.code == "resource_unavailable" and payload.projectId ~= nil
		local outcome = ok and receipt or { id = envelope.id, status = (refused or receipt.delivery == "not_sent") and "failed" or "unknown", error = receipt }
		record_command(outcome, envelope, true)
		if refused and pending_host == envelope and same_selection(captured) then
			pending_host, pending_host_select, state.new_thread_project = nil, nil, nil
			local submission = ctx.ui.window_submission
			if submission then
				submission.refused, submission.status, submission.sent = true, "Not sent", false
				ctx.ui.window_submission, unresolved[submission.id] = nil, nil
			end
			notify(receipt.message .. ". The thread starts without a project." .. (submission and " Send your message again." or ""), vim.log.levels.WARN)
			local without_project = vim.deepcopy(payload)
			without_project.projectId = nil
			return host_operation(operation, without_project)
		end
		if settle_host(envelope, outcome, captured) then return end
		if pending_host == envelope and same_selection(captured) then
			thread_status, thread_error = "unavailable", unconfirmed_request
			fail_start(thread_error .. " Find your message in :UbipiDrafts.")
			render()
		end
	end)
end
ctx.ui.create_payload = function(provisional)
	local project = ctx.ui.startable_project(state.new_thread_project)
	if project and not vim.tbl_contains(hello.capabilities or {}, "projects") then
		notify("This host does not support projects; the thread starts without one.", vim.log.levels.WARN)
		project = nil
	end
	state.new_thread_project = project
	return { cwd = selected_cwd, provisional = provisional, projectId = project }
end
ctx.ui.open_window = function()
	if thread_id or pending_host or not selected_cwd or not hello or not job then return end
	if not vim.tbl_contains(hello.capabilities or {}, "window.open") or not vim.tbl_contains(hello.capabilities or {}, "window.submit") then
		notify("This server needs an upgrade to start thread windows eagerly.", vim.log.levels.WARN); return
	end
	host_operation("host.create", ctx.ui.create_payload(true))
end
check_selection = function(intent)
	local captured, continuation = stamp(), after_host_settled
	thread_status, thread_error = "checking", nil
	render()
	return request("threads", {}, function(ok, value)
		-- Settlement may already have started a fresh check for this selection.
		if not same_selection(captured) or thread_status ~= "checking" or continuation ~= after_host_settled then return end
		if not ok then
			thread_status, thread_error = "unavailable", value.message .. " Use :UbipiReconnect to retry."
		else
			local row
			for _, entry in ipairs(value.threads or {}) do if entry.id == thread_id then row = entry; break end end
			if row and not row.archived and not row.deleted then
				if row.parentThreadId and not row.live then attach(thread_id); return end
				if row.live then
					-- An active attachment keeps its grant across startup phases. A stopped
					-- owner can be replaced before the next subagent advances the revision.
					local owner = authority and authority.owner_view and authority.owner_view.data or snapshot
					if not attachment or not owner or owner.serviceEpoch ~= hello.serviceEpoch
						or current_revision() ~= row.live.runtimeRevision or owner.phase == "stopped" or owner.phase == "failed" then
						attach(thread_id); return
					end
					thread_status = nil
					render()
					refresh(true)
					return
				end
				if pending_host then
					thread_status, thread_error = "unavailable", unconfirmed_request
					render()
					return
				else
					if intent == "resume" then host_operation("host.resume", { threadId = thread_id }); return end
					if intent == "recover" and row.stopReason == "service_shutdown" and vim.tbl_contains(hello.capabilities, "host.recover") then
						host_operation("host.recover", { threadId = thread_id }); return
					end
				end
			end
			thread_status = not row and "unavailable" or row.archived and "archived" or row.deleted and "deleted" or "Stopped"
			thread_error = "Thread " .. thread_status .. ". Use :UbipiThreads to inspect or explicitly reopen it."
		end
		render()
	end)
end
local function recover_host(intent)
	if not pending_host then return false end
	local envelope, captured = pending_host, stamp()
	if not pending_host_select then
		-- A receipt can settle via lookup or its original delivery. Only continue B's current view.
		after_host_settled = function()
			if not same_selection(captured) then return end
			if thread_id then check_selection(intent)
			else thread_status, thread_error = nil, nil; render() end
		end
	end
	thread_status, thread_error = "checking", nil
	render()
	request("host.status", { serviceEpoch = envelope.serviceEpoch, commandId = envelope.id }, function(ok, receipt)
		if pending_host ~= envelope then return end
		if ok then
			record_command(receipt, envelope)
			if settle_host(envelope, receipt, captured, intent == "recover" and "recover" or "attach") then return end
		end
		if not same_selection(captured) then return end
		if not ok or receipt.status ~= "accepted" then
			if starting then fail_start(unconfirmed_request .. " Find your message in :UbipiDrafts.")
			else notify(unconfirmed_request, vim.log.levels.WARN) end
		end
		if not pending_host_select and thread_id then
			check_selection() -- An unresolved host request only blocks mutations.
		else
			thread_status, thread_error = "unavailable", unconfirmed_request
			render()
		end
	end)
	return true
end
local function open_selection()
	local intent = selection_intent
	selection_intent = nil
	if recover_host(intent) then return true end
	if not thread_id then return false end
	check_selection(intent)
	return true
end
connect = function(automatic)
	if automatic and not reconnect_enabled then return end
	-- A remote Rex window names its machine only by Rex identity. Wait for
	-- discovery to reach the service that runs alongside that Rex server.
	if M.config.rex_host and not M.config.expected_host and not M.config.service_remote then
		if state.finding_rex_host then return end
		state.finding_rex_host = true
		local function poll()
			if frontend_leaving then return end
			-- An explicit host selection meanwhile takes precedence.
			if M.config.expected_host or M.config.service_remote then state.finding_rex_host = false; return end
			local hosts = require("ubipi.service-hosts")
			local host, settled = hosts.find_rex_host(M.config.rex_host)
			if not settled then vim.defer_fn(poll, 100); return end
			state.finding_rex_host = false
			if not host then render(); notify("Can't find ubipi on this Rex host.", vim.log.levels.ERROR); return end
			local target = hosts.target(host)
			M.config.service_remote, M.config.service_root, M.config.expected_host =
				target.service_remote, target.service_root, target.expected_host
			connect()
		end
		-- Let startup open the layout before the first render.
		vim.schedule(function() render(); poll() end)
		return
	end
	if not M.config.expected_host then
		local ok, identity = pcall(require("ubipi.service-hosts").expected_identity, M.config)
		if not ok then notify(identity); return end
		M.config.expected_host = identity
	end
	local source = M.config.expected_host and require("ubipi.service-hosts").find(M.config.expected_host)
	if source and source.target.enabled == false then notify("Host is disconnected. Enable it in :UbipiHosts before attaching."); return end
	if job then notify("Already connected."); return end
	reconnect_enabled, reconnect_ticket = true, nil
	if automatic then
		-- Only the selected thread can recover, and only after a verified service shutdown.
		selection_intent = "recover"
		fail_start("Lost connection while starting the thread. Reconnect, then send your message from :UbipiDrafts.")
	end
	generation = generation + 1
	local gen = generation
	local args = { "node", vim.fs.joinpath(vim.g.ubipi_root, "server", "dist", "bridge.js") }
	if M.config.service_remote then
		vim.list_extend(args, { "--remote", M.config.service_remote })
	elseif M.config.service_root and M.config.service_root ~= "" then vim.list_extend(args, { "--root", M.config.service_root }) end
	if M.config.expected_host then vim.list_extend(args, { "--expected-host", M.config.expected_host }) end
	load_metrics = { started = vim.uv.hrtime() / 1e6 }
	local stderr = ""
	local disconnect_entry
	local function update_disconnect(details)
		disconnect_entry = disconnect_entry or logs.get("connection:" .. gen)
		if disconnect_entry then
			logs.add(disconnect_entry.level, disconnect_entry.message, vim.tbl_extend("force", disconnect_entry.details, details),
				{ thread = disconnect_entry.thread, host = disconnect_entry.host, host_label = disconnect_entry.host_label, key = disconnect_entry.key })
		end
	end
	local function record(value, frame)
		if gen ~= generation then return end
		if value.type == "hello" then
			local result = value.result
			if type(result) ~= "table" or result.version ~= 2
				or type(result.hostId) ~= "string" or type(result.capabilities) ~= "table"
				or not vim.tbl_contains(result.capabilities, "snapshot") or not vim.tbl_contains(result.capabilities, "updates")
				or (M.config.service_remote and result.transport ~= "ws") then
				notify("Incompatible service handshake; no fallback.", vim.log.levels.ERROR); M.detach(); return
			end
			if M.config.expected_host and result.hostId ~= M.config.expected_host then
				notify("Host identity changed; confirm in Hosts before selecting."); M.detach(); return
			end
			hello = result
			reconnect_attempts = 0
			if load_metrics then load_metrics.connectionMs = vim.uv.hrtime() / 1e6 - load_metrics.started end
			M.config.expected_host = result.hostId
			render()
			local reopen = reopen_window; reopen_window = false
			if not open_selection() and (not automatic or reopen) then ctx.ui.open_window() end
		elseif value.type == "response" then
			local pending = callbacks[value.id]; callbacks[value.id] = nil
			if load_metrics and pending and (pending.method == "attach" or pending.method == "snapshot") then
				load_metrics.snapshotWaitMs = (load_metrics.snapshotWaitMs or 0) + vim.uv.hrtime() / 1e6 - pending.started
				load_metrics.bytes = (load_metrics.bytes or 0) + frame.bytes
				load_metrics.decodeMs = (load_metrics.decodeMs or 0) + frame.decodeMs
			end
			if value.success == false and not (pending and (pending.method == "command" or pending.method == "host.command" or pending.method == "window.open" or pending.method == "window.submit")) then
				-- Reads admitted just before a handoff can still race the transition.
				local transition = pending and pending.background
					and (value.error.code == "thread_unavailable" or value.error.code == "stale_runtime")
				local report = pending and (pending.quiet or transition) and log or notify
				local message = value.error.code .. ": " .. value.error.message
				if value.error.code == "stale_runtime" then message = "Action " .. action_name(pending and pending.method or "Thread request") .. " not completed. Reason: " .. failure_reason(value.error) end
				report(message, vim.log.levels.WARN)
			end
			if value.success and pending and pending.method == "command.status" then record_command(value.result) end
			if pending then pending.callback(value.success, value.success and value.result or value.error) end
		elseif value.type == "update" then
			if not attachment or value.update.threadId ~= thread_id then return end
			local close = value.update.closeFrontend
			if close and close.attachmentId == attachment and hello and value.update.serviceEpoch == hello.serviceEpoch then
				if backup() and can_close_frontend() then
					vim.cmd("qall!")
				end
				return
			end
			local old_revision = current_revision()
			local authority_updated = observe_authority(value.update, false)
			if old_revision ~= current_revision() then close_approval() end
			local receipt = value.update.command
			if receipt then
				record_command(receipt, nil, true)
				feedback_ui.receipt(feedback, receipt.id, true, receipt)
				render()
			end
			if receipt and receipt.status ~= "accepted" and outcomes[receipt.id] then
				local outcome = outcomes[receipt.id]; outcomes[receipt.id] = nil
				if outcome_current(outcome, receipt) then outcome.callback(receipt) end
			end
			if authority_updated and value.update.owner then
				logs.thread_state(owner_key(), current_owner_label(), thread_id, value.update.owner)
				-- Snapshots can overtake queued updates. Only accepted authority may
				-- revoke local callbacks before the coalesced read.
				if grant and not control_current() then
					grant = nil
					close_approval()
					update_status_state()
					statusline.update(ctx)
				end
			end
			if value.update.owner or value.update.acceptedQueue then
				update_status_state()
				statusline.update(ctx)
			end
			if value.update.effect then
				local update, captured = value.update, stamp()
				local recipient = update.effect.recipient
				if control_current() and update.runtimeRevision == current_revision() and recipient.attachmentId == attachment and recipient.grantId == grant.grantId then
					table.insert(offers, update)
					if #offers > 128 then table.remove(offers, 1) end
					-- Live delivery only. Revalidate on the owner after the async hop,
					-- then recheck the local selection/grant before any UI effect.
					request("effect.inspect", { controlToken = grant.token, update = update }, function(ok, effect)
						if not ok or not current(captured) or effect == vim.NIL then return end
						if effect.type == "notification" then
							notify(effect.message, effect.level == "error" and vim.log.levels.ERROR or effect.level == "warning" and vim.log.levels.WARN or vim.log.levels.INFO)
						elseif effect.type == "editor_text" then
							-- A separate recoverable draft never replaces unsent local input.
							local buf = draft_buffer(scratch_name("owner-editor-draft"), effect.text)
							owner_resources().bind(buf)
						elseif effect.type == "extension_signal" and effect.key == "ubipi-history-changed" then refresh() end
					end)
				end
			end
			local change = value.update.conversation
			local event = change and change.type == "event" and change.event
			if event and (event.type == "tool_execution_end" or event.type == "agent_settled")
				and hello and value.update.serviceEpoch == hello.serviceEpoch
				and value.update.runtimeRevision == current_revision() then
				workspace_stats.due = 0
			end
			local streaming = event and (event.type == "message_update" or event.type == "tool_execution_update")
			local immediate = value.update.owner or receipt or value.update.acceptedQueue
				or change and not streaming and change.type ~= "status" and change.type ~= "widget"
			refresh(not not immediate)
		elseif value.type == "control_lost" then
			if value.threadId == thread_id and hello and value.serviceEpoch == hello.serviceEpoch
				and value.attachmentId == attachment and (not grant or value.grantId == grant.grantId) then
				grant = nil
				control_loss_generation = control_loss_generation + 1
				state.control_loss_reason = tostring(value.reason)
				-- Stopping a thread gives up its control.
				if not kill_pending or kill_pending.status == "confirming" then notify(state.control_loss_reason, vim.log.levels.WARN) end
				close_approval()
				render()
			end
		elseif value.type == "disconnected" then
			disconnect_entry = disconnected(value.message or "Service disconnected", { code = value.code, connection_id = value.connectionId })
		end
	end
	local consume = require("ubipi.service-frames").new(function(value, frame)
		local handled, err = xpcall(function() record(value, frame) end, debug.traceback)
		if not handled then notify("Service UI error: " .. tostring(err), vim.log.levels.ERROR); M.detach(); return false end
		return gen == generation
	end, function(message) notify(message); M.detach() end)
	local started = vim.fn.jobstart(args, {
		stdin = "pipe",
		on_stdout = function(_, chunks)
			if gen == generation then consume(chunks) end
		end,
		on_stderr = function(_, chunks)
			stderr = (stderr .. table.concat(chunks, "\n")):sub(-4096)
			update_disconnect({ stderr = stderr })
		end,
		on_exit = function(_, code)
			if gen == generation then
				disconnect_entry = disconnected("Bridge exited unexpectedly (exit " .. tostring(code) .. ")")
			end
			update_disconnect({ exit_code = code, stderr = stderr })
		end,
	})
	if started <= 0 then disconnected("Could not start Node bridge", { jobstart_result = started }); return end
	job = started
	return true
end

close_bridge = function(reason, intentional)
	local old = job
	disconnected(reason, nil, intentional)
	if old then vim.fn.jobstop(old) end -- Only the relay, never a Pi subagent.
end
function M.detach(reason)
	cancel_new_thread()
	action_connection.cancel()
	fail_start("Cancelled thread startup. Find your message in :UbipiDrafts.")
	close_bridge(type(reason) == "string" and reason or nil, true)
end
function M.reconnect()
	action_connection.cancel()
	close_bridge(nil, true)
	selection_intent = "recover"
	connect()
end
function M.host_disabled(identity, target, reason)
	local endpoint_match = target and target.service_remote == M.config.service_remote and target.service_root == M.config.service_root
		and (not identity or M.config.expected_host == identity)
	if endpoint_match or identity and M.config.expected_host == identity then
		M.detach(job and reason or nil)
	end
end
local function detach_selection()
	-- Keep delivery callbacks alive; only their original selection may act.
	cancel_new_thread()
	action_connection.cancel()
	fail_start("Cancelled thread startup. Find your message in :UbipiDrafts.")
	request("detach", {})
	close_approval()
	tree.close(tree_ctx)
	state.history_operation, state.history_send = nil, nil
	offers, outcomes = {}, {}
	resources.invalidate()
	attachment, grant, authority, auto_control_selection = nil, nil, nil, nil
	ctx.ui.window_id, ctx.ui.window_submission = nil, nil
	pending_context, pending_seen, pending_replies, queue_editor = nil, {}, {}, nil
	startup_options, startup_status, startup_options_context, startup_options_pending = nil, nil, nil, nil
	workspace_stats.pending, workspace_stats.key, workspace_stats.due, state.workspace_diff = nil, nil, 0, nil
	kill_pending, resume_check = nil, nil
	thread_status, thread_error, after_host_settled = nil, nil, nil
	reset_refresh(false)
end
function M.select_owner(target, id, resume, cwd, project_id)
	assert(M.config.role == "thread", "Only thread frontends can select a host")
	local host_changed = target.expected_host ~= M.config.expected_host or target.service_root ~= M.config.service_root
		or target.service_remote ~= M.config.service_remote
	local settings = not host_changed and (not thread_id or ctx.ui.window_id) and not id and pending_settings or {}
	local switching = host_changed or id ~= thread_id or cwd ~= nil or resume
	if switching then
		if not backup() then return end
		side_view.hide()
		side_buf, side_input_buf, side_context, side_id = nil, nil, nil, nil
		side_draft_saved, side_draft_pending, side_after_draft, restored_side_draft = nil, nil, nil, nil
		side_actions.drafts, side_actions.pending = {}, nil
		state.pending_transcript_scroll = nil
		-- The old selection's input must remain recoverable after new autosaves.
		recovery_id = nil
		-- An unused window allocation is abandoned on detach; the server discards it.
		local abandoned = pending_host and pending_host.operation == "host.create" and pending_host.payload.provisional
		owner_states[owner_key()] = { unresolved = unresolved, feedback = feedback,
			pending_host = not abandoned and pending_host or nil, pending_host_select = false }
		if host_changed or not job then M.detach() else detach_selection() end
		M.config.service_root, M.config.service_remote = target.service_root, target.service_remote
		M.config.expected_host = target.expected_host
		local saved = owner_states[owner_key()] or {}
		unresolved, feedback = saved.unresolved or {}, saved.feedback or {}
		pending_host, pending_host_select = saved.pending_host, false
		state.parent_thread_id = nil
		thread_id, selected_cwd, selection_intent = id, cwd, resume and "resume" or nil
		state.new_thread_project = project_id
		snapshot, pending_settings = nil, settings
		if host_changed then hello = nil end
		load_metrics = { started = vim.uv.hrtime() / 1e6, reusedBridge = not host_changed and job ~= nil }
		state.control_loss_reason = nil
		selection, state.switches = selection + 1, (state.switches or 0) + 1
		if id and valid(state.input_buf) then layout.set_buffer_lines(ctx, state.input_buf, { "" }, true) end
	end
	layout.open(ctx)
	render()
	if switching then
		for _, win in ipairs(vim.api.nvim_list_wins()) do
			if buffer.window_matches(win, state.transcript_buf) then
				vim.api.nvim_win_call(win, function()
					vim.fn.winrestview({ lnum = 1, col = 0, curswant = 0, topline = 1, topfill = 0, leftcol = 0, skipcol = 0 })
				end)
			end
		end
	end
	if not job then connect()
	elseif hello and not attachment and thread_status ~= "checking" and thread_status ~= "attaching"
		and not open_selection() then ctx.ui.open_window() end
end
-- Resume into the existing view without clearing its drafts or changing selection.
function M.resume_selected(expected_pid, expected_host, expected_thread)
	if M.config.role ~= "thread" or vim.uv.os_getpid() ~= expected_pid
		or type(expected_host) ~= "string" or M.config.expected_host ~= expected_host
		or type(expected_thread) ~= "string" or thread_id ~= expected_thread then
		return nil, "Frontend changed; select the thread again"
	end
	if (job and not hello) or resume_check or thread_status == "checking" or thread_status == "attaching"
		or thread_status == "restoring" then
		return nil, "Frontend is busy; try again", "busy"
	end
	if pending_host then return nil, "Frontend has an unresolved host request; inspect :UbipiHostRequest first" end
	if job then
		if check_selection("resume") then return true end
		return nil, "Could not check the thread; try again"
	end
	selection_intent = "resume"
	if connect() then return true end
	selection_intent = nil
	return nil, "Could not connect to the thread; try again"
end
function M.show_host_request()
	if not pending_host then notify("No pending host request."); return end
	local envelope, captured = pending_host, stamp()
	request("host.status", { serviceEpoch = envelope.serviceEpoch, commandId = envelope.id }, function(ok, receipt)
		if pending_host ~= envelope then return end
		draft_buffer(scratch_name("host-request"), operation_summary(envelope, receipt))
		if ok then
			record_command(receipt, envelope)
			if settle_host(envelope, receipt, captured, "attach") then return end
		end
		require("ubipi.ui").confirm("The previous request may have started or resumed a thread. Check the result before trying again.", "Allow a new host request", function()
			if captured.generation == generation then settle_host(envelope) end
		end, "Keep protected")
	end)
end
end
function M.pick_hosts()
	local hosts = require("ubipi.service-hosts")
	if M.config.role ~= "thread" then hosts.picker(); return end
	local captured = stamp()
	hosts.picker(function(host)
		if not same_selection(captured) then return end
		local target = hosts.target(host)
		if target.expected_host ~= M.config.expected_host or target.service_root ~= M.config.service_root
			or target.service_remote ~= M.config.service_remote then M.select_owner(target) end
	end)
end
acquire_control = function(takeover, captured)
	if not same_context(captured) or captured.controller ~= (current_controller() and current_controller().grantId) then
		notify("Attachment/controller changed; request control again for this thread."); return
	end
	ctx.ui.control_acquisition = captured
	local function settle()
		if ctx.ui.control_acquisition == captured then ctx.ui.control_acquisition = nil end
	end
	local function failed(message)
		settle()
		if starting then fail_start(message .. " Find your message in :UbipiDrafts.")
		else notify(message, vim.log.levels.WARN) end
		render()
	end
	command(takeover and "control.takeover" or "control.acquire", takeover and { confirmed = true } or {}, function(ok)
		if not ok or not same_context(captured) then failed("Control was not acquired."); return end
		-- A command response can overtake its ownership update. The bridge must
		-- observe our controller in a fresh snapshot before it can return the grant.
		refresh(true, function(synced)
			if not synced or not same_context(captured) then failed("Control synchronization failed."); return end
			local controller = current_controller()
			if not controller or controller.attachmentId ~= attachment then failed("Thread control changed during acquisition."); return end
			local loss_generation = control_loss_generation
			request("grant", {}, function(found, value)
				local owner = current_controller()
				if not found or not same_context(captured) or type(value) ~= "table" or value == vim.NIL
					or value.attachmentId ~= attachment or value.grantId ~= controller.grantId
					or not owner or owner.grantId ~= value.grantId or owner.attachmentId ~= attachment
					or loss_generation ~= control_loss_generation then
					failed("Control was not acquired."); return
				end
				settle()
				grant, state.control_loss_reason = value, nil
				render()
				advance_start()
			end)
		end)
	end)
end
ctx.ui.take_control = function()
	if not job or not snapshot or not attachment then notify("Attach to a live thread first."); return end
	if control_current() then return end
	if state.parent_thread_id and not ctx.ui.subagent_messageable() then return notify("This subagent cannot receive messages right now.") end
	local captured = stamp()
	local controller = current_controller()
	if controller then
		require("ubipi.ui").confirm("Take control from " .. controller.label .. "?", "Take over", function() acquire_control(true, captured) end)
	else acquire_control(false, captured) end
end
M.take_control = ctx.ui.take_control
local function submit_input(original, entry)
	local statuses = snapshot and snapshot.conversation and snapshot.conversation.statuses or {}
	if statuses["ubipi-model-readiness"] == "unavailable" and not original:match("^%s*/") then
		notify("This model is unavailable. Choose another model before sending your message.")
		return
	end
	local id = command("prompt.submit", { text = original }, nil, nil, nil,
		{ entry = entry, input_buf = not entry and text(state.input_buf) == original and state.input_buf or nil })
	if entry and not id then
		entry.status, entry.error = "Not sent", "Couldn't send your message. Open :UbipiDrafts to recover it."
		render()
	end
end
advance_start = function()
	local start = starting
	if not start or not snapshot then return end
	if snapshot.error or snapshot.phase == "failed" or snapshot.phase == "stopped" then
		fail_start("Couldn't start the thread. Find your message and settings in :UbipiDrafts."); return
	end
	if start.context and not current(start.context) then
		fail_start("The thread changed. Review it before sending your message from :UbipiDrafts."); return
	end
	if not control_current() then
		local controller = current_controller()
		if controller and controller.attachmentId ~= attachment then
			fail_start("Another window controls this thread. Run :UbipiControl, then send your message from :UbipiDrafts.")
		end
		return
	end
	if start.busy or snapshot.phase ~= "ready" then return end
	start.context = stamp()
	-- Model first: auto access checks a classifier for the model's provider.
	for _, operation in ipairs({ "model.set", "thinking.set", "access.set", "integration.set", "review.set" }) do
		local payload = pending_settings[operation]
		if payload then
			start.busy = true
			local function failed()
				if starting == start then fail_start("Couldn't apply the thread settings. Check :UbipiLogs before retrying. Find your message in :UbipiDrafts.") end
			end
			local id = command(operation, payload, function(ok) if not ok then failed() end end, start.context, function(receipt)
				if starting ~= start then return end
				if receipt.status ~= "completed" then failed(); return end
				pending_settings[operation] = nil
				start.busy = false
				if operation == "model.set" then refresh() else advance_start() end
			end)
			if not id then failed() end
			return
		end
	end
	local statuses = snapshot.conversation and snapshot.conversation.statuses or {}
	if statuses["ubipi-model-readiness"] == "unavailable" then
		fail_start("This model is unavailable. Choose another model, then send your message from :UbipiDrafts."); return
	end
	starting = nil
	submit_input(start.input, start.entry)
	render()
end
ctx.ui.submit_window = function(original)
	if ctx.ui.window_submission then notify("Couldn't confirm whether your first message was sent. Check :UbipiLogs before sending it again."); return end
	local id, create_id = uid(), ctx.ui.window_id
	local envelope = { id = id, operation = "prompt.submit", payload = { text = original }, threadId = thread_id,
		serviceEpoch = hello.serviceEpoch, runtimeRevision = current_revision() }
	local entry = feedback_ui.add(feedback, id, "prompt.submit", envelope.payload, thread_id, hello.serviceEpoch, current_revision(), snapshot)
	entry.hostRequest, entry.status, entry.sent = create_id, "Sending", true
	ctx.ui.window_submission, unresolved[id] = entry, envelope
	local input_buf = text(state.input_buf) == original and state.input_buf or nil
	local input_tick = valid(input_buf) and vim.api.nvim_buf_get_changedtick(input_buf)
	local sent_selection = stamp()
	render()
	transcript.scroll_to_bottom_unless_focused(ctx)
	if not backup() then
		entry.status, entry.error, entry.sent = "Not sent", "Local recovery could not be saved. No message was sent.", false
		ctx.ui.window_submission, unresolved[id] = nil, nil
		render(); return
	end
	local settings = vim.deepcopy(pending_settings)
	request("window.submit", { id = id, serviceEpoch = hello.serviceEpoch, createId = create_id,
		text = original, settings = object_payload(settings) }, function(ok, receipt)
		if entry.refused then receipt.delivery = "not_sent" end
		if ok then envelope.threadId = receipt.threadId; entry.threadId = receipt.threadId end
		record_command(ok and receipt or { id = id, status = receipt.delivery == "not_sent" and "failed" or "unknown", error = receipt }, envelope, true)
		feedback_ui.receipt(feedback, id, ok, receipt)
		if ok and (receipt.status == "accepted" or receipt.status == "completed")
			and same_selection(sent_selection) and valid(input_buf)
			and vim.api.nvim_buf_get_changedtick(input_buf) == input_tick and text(input_buf) == original then
			layout.set_buffer_lines(ctx, input_buf, { "" }, true)
			vim.bo[input_buf].modified = false
		end
		if ok and ctx.ui.window_id == create_id and ctx.ui.window_submission == entry then
			ctx.ui.window_id, ctx.ui.window_submission = nil, nil
			for operation, payload in pairs(settings) do
				if vim.deep_equal(pending_settings[operation], payload) then pending_settings[operation] = nil end
			end
		elseif not ok and receipt.delivery == "not_sent" then
			if ctx.ui.window_submission == entry then ctx.ui.window_submission = nil end
			unresolved[id] = nil
		end
		backup()
		render(); refresh(true)
	end)
end
-- Hold Send locally through the one history operation that the user approved.
-- The input remains the recoverable draft until normal prompt admission succeeds.
ctx.ui.resume_history_send = function()
	local held = state.history_send
	if not held or not held.revision then return end
	if not same_selection(held.context) or not control_current() or held.context.token ~= grant.token
		or not valid(held.buf) or held.buf ~= state.input_buf or vim.api.nvim_buf_get_changedtick(held.buf) ~= held.tick
		or snapshot.phase == "failed" or snapshot.phase == "stopped" or current_revision() > held.revision then
		state.history_send = nil
		statusline.update(ctx)
		notify("Queued send cancelled; check the draft before resending.")
		return
	end
	if snapshot.runtimeRevision ~= held.revision or current_revision() ~= held.revision
		or snapshot.phase ~= "ready" or not snapshot.conversation.hydrated or #snapshot.interactions.pending > 0 then return end
	state.history_send = nil
	statusline.update(ctx)
	submit_input(text(held.buf))
end
function M.submit_prompt(original)
	original = original or text(state.input_buf)
	-- A subagent's prompt reaches only that subagent, as an ordinary user message.
	if state.parent_thread_id then
		if vim.trim(original) == "" then return end
		if not ctx.ui.subagent_messageable() then return notify("This subagent can't receive messages right now. Your message is still in the input pane.") end
		if not control_current() then return notify("Use :UbipiControl before messaging this subagent.") end
		local buf, captured = state.input_buf, stamp()
		local tick = valid(buf) and vim.api.nvim_buf_get_changedtick(buf)
		command("team.message", { id = thread_id, message = original }, function(ok)
			if ok and current(captured) and valid(buf) and vim.api.nvim_buf_get_changedtick(buf) == tick and text(buf) == original then
				layout.set_buffer_lines(ctx, buf, { "" }, true)
				vim.bo[buf].modified = false
			end
		end, captured)
		return
	end
	-- The input sends messages, templates and skills. Extension commands run from the command picker.
	local name = vim.trim(original):match("^/([^ ]+)")
	if not name or vim.startswith(name, "skill:") then ctx.ui.submit_message(original); return end
	M.get_commands(function(commands, err, captured)
		if not err and not captured then notify("The thread changed. Check it before sending your message."); return end
		for _, item in ipairs(commands) do
			if item.source == "extension" and item.name == name then
				-- The insert mode indicator would cover the notice, and leaving insert mode clears the message line.
				-- Repeated warnings are not redisplayed, so use info.
				vim.cmd.stopinsert()
				vim.defer_fn(function() notify("/" .. name .. " is a command. Run it with <leader>uC.") end, 50)
				return
			end
		end
		if text(state.input_buf) ~= original then notify("Your message changed before it could be sent. Send it again."); return end
		-- An unavailable command list must not block a message.
		ctx.ui.submit_message(original)
	end)
end
ctx.ui.submit_message = function(original)
	if vim.trim(original) == "" then return end
	if ctx.ui.prompt_blocked() then return end
	if state.history_send then notify("A message is already held for the revert."); return end
	local history = state.history_operation
	if history and history.reverting and control_current() and valid(state.input_buf) and text(state.input_buf) == original then
		state.history_send = { id = history.id, context = stamp(), buf = state.input_buf,
			tick = vim.api.nvim_buf_get_changedtick(state.input_buf) }
		statusline.update(ctx)
		return
	end
	for _, pending in pairs(callbacks) do
		if pending.method == "window.submit" or pending.method == "command" and pending.operation == "prompt.submit" then
			notify("Still sending your previous message. Try again in a moment."); return
		end
	end
	if ctx.ui.window_id and hello and job then ctx.ui.submit_window(original); return end
	-- A ready thread can queue prompts even while its history reloads after an interrupt.
	if thread_id and snapshot and (snapshot.phase == "stopped" or snapshot.phase == "stopping" or snapshot.phase == "failed") then
		notify("Couldn't send your message. Restart the thread first."); return
	end
	if thread_id and (not snapshot or snapshot.phase ~= "ready" or snapshot.runtimeRevision ~= current_revision()) then
		notify("Couldn't send your message. The thread is still loading."); return
	end
	if starting then notify("The thread is still starting. Try again in a moment."); return end
	if not thread_id then
		if not hello or not job then notify("Connect to a host before submitting."); return end
		if not selected_cwd then notify("Choose a directory with :UbipiCd before submitting."); return end
		if pending_host then notify("Check the previous request with :UbipiHostRequest before sending your message."); return end
		if startup_options and startup_options.defaults.modelStatus == "unavailable" and not pending_settings["model.set"] then
			notify("This model is unavailable. Choose another model before sending your message."); return
		end
	elseif next(pending_settings) then
		if not control_current() then notify("Use :UbipiControl before applying pending settings and submitting."); return end
	else submit_input(original); return end
	if not thread_id then
		-- Preserve the displayed selection across allocation and partial snapshots.
		startup_status = { accessMode = state.access_mode, integrationMode = state.integration_mode, reviewMode = state.review_mode,
			model = state.model_id and { provider = state.provider, id = state.model_id },
			modelStatus = state.model_status, thinkingLevel = state.thinking_level, threadStats = state.thread_stats }
	end
	local entry = feedback_ui.add(feedback, uid(), "prompt.submit", { text = original }, thread_id, hello.serviceEpoch, current_revision(), snapshot)
	entry.status = "Creating thread"
	starting = { input = original, entry = entry }
	if text(state.input_buf) == original then
		layout.set_buffer_lines(ctx, state.input_buf, { "" }, true)
		vim.bo[state.input_buf].modified = false
	end
	render()
	transcript.scroll_to_bottom_unless_focused(ctx)
	vim.cmd("redraw")
	if not backup() then fail_start("Couldn't save your draft. No message was sent."); return end
	if not thread_id then host_operation("host.create", ctx.ui.create_payload()) else advance_start() end
end
function M.abort() command("turn.abort", {}) end
function M.retry_turn() command("prompt.submit", { text = "/retry" }) end
function M.manage_schedules() command("prompt.submit", { text = "/schedules" }) end
function M.rename_thread()
	if ctx.ui.refused_by_coordinator("renamed") then return end
	local captured = stamp()
	vim.ui.input({ prompt = "Thread name: " }, function(title) if title then command("thread.rename", { title = title }, nil, captured) end end)
end
function M.pick_queue()
	if not snapshot then return end
	local captured = stamp()
	local choices = vim.deepcopy(snapshot.acceptedQueue.items)
	for _, queue in ipairs({ { "steering", "Steering" }, { "followUp", "Follow-up" } }) do
		for _, value in ipairs(snapshot.conversation.queue[queue[1]] or {}) do
			table.insert(choices, { kind = queue[2], text = value })
		end
	end
	vim.ui.select(choices, { prompt = "Queued messages", format_item = function(item)
		return (item.kind or item.status) .. ": " .. preview(item.text)
	end }, function(item)
		if not item or not same_context(captured) then return end
		if item.kind then
			draft_buffer(scratch_name("queue-inspect"), "# " .. item.kind .. " (queued)\n\n" .. item.text)
			return
		end
		vim.ui.select({ "Edit", "Remove", "Inspect" }, { prompt = item.status .. ": " .. preview(item.text) }, function(action)
			if action == "Remove" then command("queue.remove", { itemId = item.id, expectedRevision = item.revision }, nil, captured)
			elseif action == "Edit" then
				command("queue.reserve", { itemId = item.id, expectedRevision = item.revision }, function(ok, receipt)
					if not ok then return end
					local reservation_id = receipt.result and receipt.result.reservationId
					if not reservation_id or not current(captured) then return end
					local editor = { id = reservation_id, captured = captured }
					queue_editor = editor
					local expected_revision = item.revision
					-- Only this editor's acknowledged edit advances its revision;
					-- snapshots must not authorize saving over another edit/dispatch.
					local waiting = false
					local function saving() return waiting and current(captured) end
					editor.buf = draft_buffer(scratch_name("queue-draft"), item.text, function(buf)
						if queue_editor ~= editor then notify("Queue editing pause ended; reopen the queue before saving."); return end
						if saving() then return saving end
						local submitted, tick = text(buf), vim.api.nvim_buf_get_changedtick(buf)
						waiting = true
						local sent = command("queue.edit", { itemId = item.id, expectedRevision = expected_revision, text = submitted }, function(ok)
							if not ok then waiting = false end
						end, captured, function(edit_receipt)
							waiting = false
							if edit_receipt.status == "completed" and edit_receipt.result and edit_receipt.result.queueItemId == item.id then
								expected_revision = edit_receipt.result.queueItemRevision
								if not valid(buf) then return end
								if vim.api.nvim_buf_get_changedtick(buf) == tick then vim.bo[buf].modified = false
								else notify("An earlier version of the queued message is saved. Newer edits are not saved; use :w again.") end
							end
						end)
						if not sent then waiting = false end
						return saving
					end, function()
						if queue_editor == editor then queue_editor = nil end
						if current(captured) then command("queue.release", { reservationId = reservation_id }, nil, captured) end
					end, nil, true)
				end, captured)
			elseif action == "Inspect" then draft_buffer(scratch_name("queue-inspect"), queue_summary(item)) end
		end)
	end)
end
local function pending(id)
	for _, item in ipairs(snapshot and snapshot.interactions.pending or {}) do if item.request.id == id and not item.submitted then return item end end
end
local function request_label(item)
	local request_data = item.request
	local data = dialog_description(request_data.title)
	local title = data and (data.prompt or data.reviewQuestion or data.request or data.summary or data.title) or request_data.title
	return request_data.method .. ": " .. preview(title)
end
local function dialog_preview(value, lines, label)
	local data = dialog_description(value)
	if not data then fields(lines, { text = value }, { { "text", label } }); return end
	local origin = type(data.provenance) == "table" and data.provenance or {}
	if origin.subagentId then
		fields(lines, { subagent = origin.subagentId, assignment = origin.assignmentId,
			workspace = origin.workspaceId or "(none)", request = origin.requestId },
			{ { "subagent", "Subagent" }, { "assignment", "Assignment" }, { "workspace", "Workspace" }, { "request", "Request ID" } })
	end
	fields(lines, data, { { "title", "Title" }, { "prompt", "Prompt" }, { "reviewQuestion", "Question" },
		{ "reviewError", "Auto review failed" }, { "tool", "Tool" },
		{ "request", "Request" }, { "summary", "Summary" }, { "path", "Access scope" },
		{ "directory", "Command directory" }, { "mode", "Mode" }, { "preview", "Preview" } })
	for choice, contents in pairs(data.previews or {}) do
		fields(lines, { text = contents }, { { "text", tostring(choice) } })
	end
end
local function effect_summary(effect)
	local lines = { "# Offer", "" }
	fields(lines, effect, { { "type", "Type" }, { "text", "Editor text" }, { "message", "Message" }, { "level", "Level" }, { "key", "Signal" } })
	if effect.type == "extension_signal" and effect.key ~= "ubipi-history-changed" then fields(lines, effect, { { "value", "Value" } }) end
	return table.concat(lines, "\n")
end
local function dialog_current(captured)
	return current(captured) and captured.epoch == snapshot.serviceEpoch
		and (not authority or captured.epoch == authority.epoch)
end
local function dialogs_ready()
	return control_current() and snapshot.runtimeRevision == current_revision()
		and (not authority or snapshot.serviceEpoch == authority.epoch)
end
local function open_pending(item)
	if not dialogs_ready() or item.submitted or pending_replies[item.request.id] then return end
	if not pending_context or not dialog_current(pending_context) then
		pending_context, pending_seen, pending_replies = stamp(), {}, {}
	end
	local request_data, captured = item.request, stamp()
	local id = request_data.id
	local seconds, micros = vim.uv.gettimeofday()
	local remaining = item.tag and item.tag.deadline and item.tag.deadline - (seconds * 1000 + micros / 1000)
	pending_seen[id] = true
	if remaining and remaining <= 0 then return end
	local answer_draft
	local function answer(response)
		local live = pending(id)
		if not dialog_current(captured) or not live or pending_replies[id] then notify("Request or controller changed; no reply sent."); return end
		local now_seconds, now_micros = vim.uv.gettimeofday()
		if live.tag and live.tag.deadline and now_seconds * 1000 + now_micros / 1000 >= live.tag.deadline then notify("Request deadline expired"); return end
		local cancel = response.cancelled == true
		local decoded_ok, description = pcall(vim.json.decode, request_data.title or "")
		local review_id = not cancel and response.value == "Review / modify"
			and decoded_ok and type(description) == "table" and description.kind == "ubipi_compact_select"
			and description.preview_kind == "workspace_summary" and snapshot.workspace and snapshot.workspace.id
		pending_replies[id] = true -- Never replay an answer while its outcome is uncertain.
		local sent = command(cancel and "interaction.cancel" or "interaction.respond", cancel and { requestId = id }
			or { requestId = id, answer = response }, function(ok, result)
				if not ok and result.delivery == "not_sent" and dialog_current(captured) then pending_replies[id] = nil end
				-- The submitted answer was received; its saved copy is no longer needed.
				if not cancel and ok and result.status ~= "failed" and valid(answer_draft) then
					drafts[answer_draft] = nil
					vim.api.nvim_buf_delete(answer_draft, { force = true })
					backup()
				end
				if ok and review_id and dialog_current(captured) then open_workspace_review(review_id) end
			end, captured)
		if not sent then pending_replies[id] = nil end
	end
	close_approval()
	approval_request, approval_context = id, captured
	state.pending_ui_requests[id] = { label = request_data.method,
		on_cancel = function() answer({ cancelled = true }) end,
		expires = remaining and (vim.uv.now() + remaining) or nil }
	state.active_ui_request_id = id
	local description = dialog_description(request_data.title)
	state.pending_ui_requests[id].side = description and description.sideChatId ~= nil
	if state.pending_ui_requests[id].side then
		if not ctx.thread.open_side() then close_approval(); return end
	else
		side_view.hide()
	end
	local input_buf = require("ubipi.events").open_dialog(ctx, request_data, answer)
	if valid(input_buf) then
		vim.bo[input_buf].buftype = "acwrite"
		vim.bo[input_buf].modified = false
		local name = scratch_name("answer-draft")
		drafts[input_buf] = name
		vim.api.nvim_create_autocmd("BufWipeout", { buffer = input_buf, once = true, callback = function()
			-- The editor wipes on close, including timeout/revocation. Preserve
			-- unsaved text as an inspect-only draft before that happens.
			local contents = text(input_buf)
			drafts[input_buf] = nil
			if contents ~= "" then
				local saved = layout.create_buffer(nil, name, "markdown", true)
				vim.bo[saved].buftype = "acwrite"
				vim.api.nvim_buf_set_lines(saved, 0, -1, false, vim.split(contents, "\n", { plain = true }))
				drafts[saved] = name
				answer_draft = saved
			end
			backup()
		end })
	end
end
sync_pending = function()
	if approval_context and (not dialog_current(approval_context) or not pending(approval_request)) then close_approval() end
	if not dialogs_ready() then pending_context = nil; return end
	if not pending_context or not dialog_current(pending_context) then
		pending_context, pending_seen, pending_replies = stamp(), {}, {}
	end
	if approval_request then return end
	for _, item in ipairs(snapshot.interactions.pending) do
		if not item.submitted and not pending_seen[item.request.id] and not pending_replies[item.request.id] then
			open_pending(item)
			if approval_request then return end
		end
	end
end
function M.show_pending_request()
	if not snapshot then return end
	if control_current() then
		if not dialogs_ready() then notify("Waiting for the current thread state."); refresh(); return end
		if approval_request then
			pending_picker.focus(ctx)
			return
		end
		for _, item in ipairs(snapshot.interactions.pending) do
			if not item.submitted and not pending_replies[item.request.id] then open_pending(item); return end
		end
		notify("No pending request.")
		return
	end
	local item
	for _, candidate in ipairs(snapshot.interactions.pending) do
		if not candidate.submitted then item = candidate; break end
	end
	if not item then notify("No pending request."); return end
	close_approval()
	local lines = { "# Pending request", "", request_label(item), "", "Take control to answer (:UbipiControl).", "" }
	dialog_preview(item.request.title, lines, "Title")
	dialog_preview(item.request.message, lines, "Message")
	fields(lines, item.request, { { "prefill", "Initial text" }, { "placeholder", "Placeholder" } })
	for _, option in ipairs(item.request.options or {}) do table.insert(lines, "- " .. option) end
	if item.tag and item.tag.deadline then table.insert(lines, "Deadline: " .. os.date("%Y-%m-%d %H:%M:%S", math.floor(item.tag.deadline / 1000))) end
	local approval_buf = layout.create_buffer(nil, scratch_name("approval"), "markdown", false)
	layout.set_buffer_lines(ctx, approval_buf, lines, false)
	local width = math.max(1, math.min(100, vim.o.columns - 4))
	local height = math.max(1, math.min(30, vim.o.lines - 4))
	approval_win = vim.api.nvim_open_win(approval_buf, true, {
		relative = "editor", style = "minimal", border = "rounded", width = width, height = height,
		row = math.floor((vim.o.lines - height - 2) / 2), col = math.floor((vim.o.columns - width - 2) / 2),
	})
	vim.keymap.set("n", "q", close_approval, { buffer = approval_buf })
end
function M.show_offers()
	vim.ui.select(offers, { prompt = "Offers", format_item = function(update)
		local effect = update.effect.data
		return effect.type .. ": " .. preview(effect.text or effect.message or effect.key)
	end }, function(update)
		if not update or not control_current() then return end
		local captured = stamp()
		request("effect.inspect", { controlToken = grant.token, update = update }, function(ok, effect)
			if ok and current(captured) and effect ~= vim.NIL then draft_buffer(scratch_name("effect-offer"), effect_summary(effect)) end
		end)
	end)
end
function M.pick_thread()
	require("ubipi.service-hosts").history_picker()
end
local function new_thread_cwd()
	local cwd
	if thread_id then
		-- New threads must not inherit another thread's task worktree.
		cwd = snapshot and snapshot.workspace and snapshot.workspace.directory
	else
		cwd = selected_cwd
	end
	if type(cwd) == "string" and cwd ~= "" then return cwd end
end
sync_new_thread = function()
	local pending = pending_new_thread
	if not pending then return end
	-- Attachment startup changes the attachment/selection stamps, but keeps this target.
	if pending.generation ~= generation or pending.thread ~= thread_id then cancel_new_thread(); return end
	local failure = snapshot and (snapshot.error
		or (snapshot.phase == "failed" or snapshot.phase == "stopped" or snapshot.phase == "stopping") and "Thread is " .. snapshot.phase)
		or not attachment and thread_error
	if failure then cancel_new_thread("Could not load thread directory: " .. failure); return end
	local cwd = new_thread_cwd()
	if not cwd then return end
	cancel_new_thread()
	pending.open(cwd)
end
local function thread_project(rows)
	local row = thread_row(rows, true)
	if row then return row.projectId end
	return state.new_thread_project
end
local function with_new_thread_cwd(open_in_project)
	if pending_new_thread then return end
	local function open(cwd)
		if not thread_id then return open_in_project(cwd, state.new_thread_project) end
		if not hello or not job then
			local host = require("ubipi.service-hosts").find(M.config.expected_host)
			return open_in_project(cwd, thread_project(host and host.rows))
		end
		local captured = stamp()
		request("threads", {}, function(ok, result)
			if not same_selection(captured) then return end
			if ok then open_in_project(cwd, thread_project(result.threads))
			else notify(result.message, vim.log.levels.WARN) end
		end)
	end
	local cwd = new_thread_cwd()
	if cwd then open(cwd); return end
	if not thread_id then notify("Choose a directory with :UbipiCd first."); return end
	if not job then notify("Connect to the thread host before loading its directory."); return end
	local pending = { open = open, generation = generation, thread = thread_id, timer = vim.uv.new_timer() }
	pending_new_thread = pending
	sync_new_thread()
	if pending_new_thread ~= pending then return end
	notify("Loading thread directory...")
	pending.timer:start(15000, 0, vim.schedule_wrap(function()
		if pending_new_thread == pending then
			cancel_new_thread("Timed out loading thread directory. No new frontend was opened; try again after the thread is ready.")
		end
	end))
	refresh(true)
end
function M.restart()
	if not thread_id then notify("Connection ready; no thread process exists yet."); return end
	local captured, label = stamp(), "Restart thread process"
	require("ubipi.ui").confirm(label .. " using the running server build? This stops any work in progress. You keep your history, workspaces and drafts.", label, function()
		command("thread.restart", { confirmed = true }, function(ok, result)
			if not ok or (result.status ~= "accepted" and result.status ~= "completed") then return end
			captured.restart_revision = captured.revision
			auto_control_selection = captured
			refresh(true)
		end, captured)
	end)
end
function M.detach_frontend()
	if not can_close_frontend() or not backup() then return end
	vim.cmd("qall!")
end
function M.close_unstarted(expected_pid)
	if expected_pid ~= vim.uv.os_getpid() or M.config.role ~= "thread" then return false, "Frontend changed; select the action again" end
	if thread_id then return false, "Frontend now has a thread; select the action again" end
	if not can_close_frontend() then return false, "Save unrelated modified buffers before closing the frontend" end
	if not backup() then return false, "Could not preserve local drafts; frontend left open" end
	-- Reply to the overview before exiting, and recheck after yielding to input.
	vim.schedule(function()
		if thread_id then notify("Frontend now has a thread; select the action again."); return end
		M.detach_frontend()
	end)
	return true
end
local function kill_thread(confirmed, on_stopped)
	if kill_pending then notify("Already stopping the thread."); return end
	if not can_kill_thread() then notify("Stop requires control of a started, live thread (:UbipiControl). Use Detach for a new frontend."); return end
	if not on_stopped and not can_close_frontend() then return end
	local captured = stamp()
	kill_pending = captured
	captured.status = "confirming"
	local function stop(accepted)
		if kill_pending ~= captured then return end
		if not accepted or not current(captured) or not can_kill_thread() or not on_stopped and not can_close_frontend() then
			kill_pending = nil
			render()
			return
		end
		captured.status = "stopping"
		render()
		local sent = command("thread.kill", { confirmed = true }, function(ok, result)
			if kill_pending ~= captured or not same_selection(captured) or ok then return end
			if result.delivery == "not_sent" then kill_pending = nil
			else
				captured.status = "unknown"
			end
			render()
		end, captured, function(receipt)
			if kill_pending ~= captured then return end
			if receipt.status == "uncertain" then captured.status = "unknown" else kill_pending = nil end
			if receipt.status == "completed" then
				if on_stopped then on_stopped()
				else
					local preserved = backup()
					if preserved and can_close_frontend() then vim.cmd("qall!")
					else M.detach() end
				end
			else render() end
		end)
		if sent then notify("Stopping thread...")
		else kill_pending = nil; render() end
	end
	if confirmed then stop(true)
	else require("ubipi.ui").confirm("Stop thread and close its controller?", "Stop thread", function() stop(true) end, nil, function() stop(false) end) end
end
function M.controls_thread(entry)
	return control_current() and hello and hello.hostId == entry.host_id and hello.serviceEpoch == entry.service_epoch
		and thread_id == entry.thread_id and entry.controller and entry.controller.attachmentId == attachment
		and entry.controller.grantId == grant.grantId
end
function M.kill_thread()
	kill_thread(false)
end
ctx.ui.startable_project = function(id)
	local project, problem = require("ubipi.service-hosts").startable_project(id)
	if problem then notify(problem .. "; the thread starts without a project.", vim.log.levels.WARN) end
	return project
end
-- Calls `open` with the directory for a new thread: in a project a new one, else the current thread's.
ctx.ui.new_thread_directory = function(cwd, project_id, open)
	local hosts, captured = require("ubipi.service-hosts"), stamp()
	local startable, problem = hosts.startable_project(project_id)
	if not startable and (state.project and state.project.directory or hosts.unstarted_place(cwd)) then
		return notify((problem and problem .. ". " or "") .. "This directory belongs to the current thread. Choose another one with :UbipiCd.", vim.log.levels.WARN)
	end
	local project = ctx.ui.startable_project(project_id)
	if not project then return open(cwd, nil) end
	hosts.project_workspace(hosts.find(M.config.expected_host), project, function(path)
		if same_selection(captured) then open(path, project)
		else notify("Something else was opened meanwhile; no thread was started.") end
	end)
end
-- A coordinator's own directory is not where its threads work, so ask like the lists do.
ctx.ui.new_coordinator_thread = function()
	if not (thread_id and state.project and state.project.role == "coordinator" and state.project.id) then return false end
	require("ubipi.service-hosts").new_thread(state.project.id)
	return true
end
function M.new_thread()
	if M.config.role ~= "thread" then return require("ubipi.service-hosts").new_thread() end
	if ctx.ui.new_coordinator_thread() then return end
	with_new_thread_cwd(function(cwd, project_id)
		local captured = stamp()
		local function open(directory, project) M.select_owner(M.config, nil, false, directory, project) end
		-- Unused, eagerly allocated windows do not have a thread to leave.
		if not thread_id or ctx.ui.window_id and not ctx.ui.window_submission then open(cwd, project_id); return end
		local choices = { "Detach and start new", "Cancel" }
		if can_kill_thread() then table.insert(choices, 1, "Stop and start new") end
		vim.ui.select(choices, { prompt = "Start a new thread (Stop ends the current thread):" }, function(choice)
			if not same_selection(captured) then return end
			if choice ~= "Stop and start new" and choice ~= "Detach and start new" then return end
			ctx.ui.new_thread_directory(cwd, project_id, function(directory, project)
				if choice == "Detach and start new" then open(directory, project)
				elseif backup() then kill_thread(true, function() open(directory, project) end) end
			end)
		end)
	end)
end
do
-- This thread's row in its host's summaries, or nil with a notice.
local function project_row(action)
	if not thread_id then return notify("Wait for the thread to be created first", vim.log.levels.WARN) end
	if state.parent_thread_id then return notify(action .. " on the parent thread.") end
	local host = require("ubipi.service-hosts").find(M.config.expected_host)
	local row = thread_row(host and host.rows)
	if not row then notify("Thread is not in the host summary yet", vim.log.levels.WARN) end
	return row
end
function M.move_to_project()
	local row = project_row("Change the project")
	if not row then return end
	if ctx.ui.refused_by_coordinator("moved to another project") then return end
	require("ubipi.projects").move({ host_id = M.config.expected_host, thread_id = thread_id, project_id = row.projectId })
end
local function project_board(messages)
	local project = state.project
	if not project or not project.id then return notify("This thread has no project.") end
	local captured = stamp()
	local function reply(topic, decision, answer)
		local scope = "Topic #" .. topic .. (decision and (", decision " .. decision) or "")
		if not current(captured) or not state.project or state.project.id ~= project.id then
			return notify("Coordinator changed; reopen the board before replying.")
		end
		command("prompt.submit", { text = scope .. ": " .. answer }, nil, captured)
	end
	require("ubipi.project-board").open(project.id, messages, notify, project.role == "coordinator" and reply or nil)
end
function M.project_board() project_board(false) end
function M.project_messages() project_board(true) end
function M.pick_project_thread()
	local host = require("ubipi.service-hosts").find(M.config.expected_host)
	require("ubipi.service-hosts").history_picker(nil, { all_hosts = true,
		project_id = thread_project(host and host.rows) or require("ubipi.project-layout").NONE })
end
function M.open_project()
	local host = require("ubipi.service-hosts").find(M.config.expected_host)
	local project_id = thread_project(host and host.rows)
	if not project_id then return notify("This thread has no project.") end
	if state.project and state.project.role == "coordinator" then return notify("This is the project's coordinator.") end
	local ok, err = require("ubipi.service-hosts").open_project(project_id)
	if not ok then notify(err) end
end
local function manage_thread(managed)
	if project_row("Management") then
		require("ubipi.projects").manage({ host_id = M.config.expected_host, thread_id = thread_id }, managed)
	end
end
function M.assign_project() manage_thread(true) end
function M.take_over_project() manage_thread(false) end
function M.thread_board()
	require("ubipi.projects").thread_board({ host_id = M.config.expected_host, thread_id = thread_id })
end
function M.report_to_project()
	local row = project_row("Report")
	if not row then return end
	if ctx.ui.refused_by_coordinator("reported") then return end
	if not row.projectId then return notify("This thread has no project to report to.") end
	require("ubipi.projects").report_thread(M.config.expected_host, thread_id)
end
end
function M.change_cwd(path)
	if not hello or not job then notify("Connect to a host before choosing its directory."); return end
	-- No thread to leave: nothing submitted, and the thread (if any) is an
	-- unused window, possibly still allocating or attaching.
	local function unused_frontend()
		if ctx.ui.window_submission or starting then return false end
		if pending_host then return pending_host.operation == "host.create" and pending_host.payload.provisional == true end
		return not thread_id or ctx.ui.window_id ~= nil
	end
	local captured, epoch, host, connection = stamp(), hello.serviceEpoch, hello.hostId, job
	-- Loading a new frontend changes its selection; that must not cancel the choice.
	local function selection_current()
		return job == connection and hello and hello.serviceEpoch == epoch and hello.hostId == host
			and (unused_frontend() or same_selection(captured))
	end
	local function switch(cwd, project_id)
		if not selection_current() then return end
		local function open() M.select_owner(M.config, nil, false, cwd, project_id) end
		if unused_frontend() then open(); return end
		local choices = { "Detach and switch", "Open in a new tab", "Cancel" }
		if can_kill_thread() then table.insert(choices, 1, "Stop and switch") end
		vim.ui.select(choices, { prompt = "Change directory: " .. (state.thread_cwd or new_thread_cwd() or "Unknown") .. " -> " .. cwd }, function(choice)
			if not selection_current() then return end
			if choice == "Stop and switch" then
				if backup() then kill_thread(true, open) end
			elseif choice == "Detach and switch" then open()
			elseif choice == "Open in a new tab" then
				local opened, err = mux.launch_service(M.config.launcher, M.config, nil, cwd, ctx.ui.startable_project(project_id))
				if not opened then notify(err) end
			end
		end)
	end
	request("threads", {}, function(ok, result)
		if not selection_current() then return end
		if not ok then return notify(result.message, vim.log.levels.WARN) end
		local project_id = thread_project(result.threads)
		if path then
			request("host.directories", { serviceEpoch = epoch, path = path, offset = 0 }, function(valid, page)
				if not selection_current() then return end
				if valid then switch(page.path, project_id)
				else notify(page.message or "Directory unavailable", vim.log.levels.WARN) end
			end)
			return
		end
		local directories = require("ubipi.directory-history")
		directories.owner_input({ label = current_owner_label(), key = host,
			current = selection_current, default = directories.default_cwd(result.threads, project_id),
			request = function(query, callback)
				request("host.directories", vim.tbl_extend("force", query, { serviceEpoch = epoch }), callback)
			end }, function(cwd) switch(cwd, project_id) end)
	end)
end
function M.quit()
	if not thread_id then return M.detach_frontend() end
	local captured = stamp()
	local can_stop = can_kill_thread()
	local choices = can_stop and { "Detach", "Stop", "Cancel" } or { "Detach", "Cancel" }
	local prompt = can_stop and "Close frontend (Stop ends the thread):" or "Close frontend:"
	vim.ui.select(choices, { prompt = prompt }, function(choice)
		if choice == "Stop" then
			action_connection.run(function()
				if not same_selection(captured) then notify("Thread changed; choose the action again."); return end
				kill_thread(true)
			end)
		elseif choice == "Detach" then M.detach_frontend() end
	end)
end
function M.new_thread_window()
	if ctx.ui.new_coordinator_thread() then return end
	with_new_thread_cwd(function(cwd, project_id)
		ctx.ui.new_thread_directory(cwd, project_id, function(directory, project)
			local opened, err = mux.launch_service(M.config.launcher, M.config, nil, directory, project, {
				model = state.model_id and { provider = state.provider, id = state.model_id }, thinking_level = state.thinking_level })
			if not opened then notify(err) end
		end)
	end)
end
local function owner_read(kind, callback, captured)
	captured = captured or stamp()
	if not snapshot then return end
	request("thread.read", { kind = kind, runtimeRevision = captured.revision }, function(ok, result)
		if ok and same_context(captured) then callback(result.data, captured) end
	end)
end
local function setting(operation, payload, captured, preset)
	-- An older host would refuse the first message together with an unknown setting.
	if operation == "review.set" and hello and not vim.tbl_contains(hello.capabilities or {}, operation) then unavailable("Review mode"); return end
	if starting then notify("Wait for thread startup before changing settings."); return end
	if ctx.ui.window_submission then notify("Wait for first message acceptance before changing settings."); return end
	if ctx.ui.window_id or not thread_id or next(pending_settings) then
		if captured and not same_selection(captured) then return end
		pending_settings[operation] = payload
		if preset then
			pending_settings["integration.set"] = { mode = preset.integration }
			if preset.review then pending_settings["review.set"] = { mode = preset.review } end
		end
		if operation == "model.set" then pending_settings["thinking.set"] = nil end
		render()
		vim.cmd("redraw")
		backup()
	elseif preset then
		-- The owner accepts only one mode change at a time.
		local target = stamp()
		command(operation, payload, nil, nil, function(receipt)
			if receipt.status ~= "completed" then return end
			if receipt.result.mode ~= payload.mode then notify("Access mode unavailable; integration and review unchanged."); return end
			command("integration.set", { mode = preset.integration }, nil, target, function(applied)
				if applied.status == "completed" and preset.review then command("review.set", { mode = preset.review }, nil, target) end
			end)
		end)
	else command(operation, payload, nil, captured) end
end
function M.set_mode_preset(preset)
	-- A host with an older version has no review mode.
	local review = hello and vim.tbl_contains(hello.capabilities or {}, "review.set") and preset.review or nil
	setting("access.set", { mode = preset.access }, nil, { integration = preset.integration, review = review })
end
local function pick_setting(operation, values, label)
	local captured = stamp()
	vim.ui.select(values, { prompt = label .. (thread_id and not ctx.ui.window_id and "" or " (pending)") }, function(value)
		if value then setting(operation, { mode = value }, captured) end
	end)
end
local function cycle_setting(operation, values, value)
	if thread_id and not ctx.ui.window_id and not next(pending_settings) then
		command(operation:gsub("%.set$", ".cycle"), { modes = values }); return
	end
	local index = 0
	for i, mode in ipairs(values) do if mode == value then index = i; break end end
	setting(operation, { mode = values[index % #values + 1] })
end
function M.set_access_mode(mode) setting("access.set", { mode = mode }) end
function M.pick_access_mode() pick_setting("access.set", M.config.access_modes or { "readonly", "ask", "edit", "auto", "full" }, "Access mode") end
function M.cycle_access_mode() cycle_setting("access.set", M.config.access_modes, state.access_mode) end
function M.set_integration_mode(mode) setting("integration.set", { mode = mode }) end
function M.pick_integration_mode() pick_setting("integration.set", M.config.integration_modes or { "ask", "allowed", "allowed-push" }, "Integration mode") end
function M.cycle_integration_mode() cycle_setting("integration.set", M.config.integration_modes, state.integration_mode) end
function M.set_review_mode(mode) setting("review.set", { mode = mode }) end
function M.pick_review_mode() pick_setting("review.set", M.config.review_modes, "Review mode") end
function M.cycle_review_mode() cycle_setting("review.set", M.config.review_modes, state.review_mode) end
local function host_options_current(context)
	return context and hello and job and same_selection(context.captured)
		and context.epoch == hello.serviceEpoch and context.cwd == selected_cwd
end
host_options = function(callback, force)
	if not hello or not job then notify("Connect to a host to read its model options."); return end
	if not vim.tbl_contains(hello.capabilities or {}, "host.options") then unavailable("Pre-start model options"); return end
	local captured = stamp()
	local now = vim.uv.hrtime() / 1000000
	if not force and startup_options and host_options_current(startup_options_context)
		and now < startup_options_context.expires then
		if callback then callback(startup_options, captured) end
		return
	end
	startup_options, startup_options_context = nil, nil
	local pending = startup_options_pending
	if host_options_current(pending) then
		if force and not pending.force then
			-- Refresh after the earlier discovery finishes, so it cannot repopulate stale metadata.
			table.insert(pending.callbacks, function(_, _, err)
				if host_options_current(pending) then host_options(callback, true)
				elseif callback then callback(nil, captured, err) end
			end)
		elseif callback then table.insert(pending.callbacks, callback) end
		return
	end
	local context = { captured = captured, cwd = selected_cwd, epoch = hello.serviceEpoch,
		force = force, callbacks = callback and { callback } or {} }
	startup_options_pending = context
	request("host.options", { serviceEpoch = context.epoch, cwd = context.cwd, refresh = force or nil }, function(ok, data)
		if startup_options_pending == context then startup_options_pending = nil end
		local err
		if not host_options_current(context) then
			err = { message = "Host selection changed." }
		elseif not ok then
			err = data
			startup_options = { defaults = { modelStatus = "unavailable" }, models = {} }
			render()
		else
			-- Start the remaining lifetime at request dispatch, conservatively allowing for transit time.
			context.expires = now + math.max(0, tonumber(data.cacheTtlMs) or 0)
			startup_options, startup_options_context = data, context
			render()
		end
		for _, done in ipairs(context.callbacks) do done(not err and data or nil, captured, err) end
	end)
end
function M.refresh_options()
	if thread_id and not ctx.ui.window_id then notify("Options refresh is for new windows; existing threads read their own runtime."); return end
	host_options(function(data) if data then notify("Host options refreshed.") end end, true)
end
function M.pick_model()
	local read = (not thread_id or ctx.ui.window_id and snapshot and snapshot.phase ~= "ready") and host_options or function(callback) owner_read("models", callback) end
	read(function(data, captured)
		if not data then return end
		if #data.models == 0 then notify("Pi found no available models on this host.", vim.log.levels.WARN); return end
		vim.ui.select(data.models, { prompt = "Model", format_item = function(model) return model.provider .. "/" .. model.id end }, function(model)
			if model then setting("model.set", { provider = model.provider, modelId = model.id }, captured) end
		end)
	end)
end
function M.pick_thinking()
	if not thread_id or ctx.ui.window_id then
		host_options(function(data, captured)
			if not data then return end
			local pending = pending_settings["model.set"]
			local model = pending and { provider = pending.provider, id = pending.modelId } or (data.defaults or {}).model
			if not model then notify("Choose a model before its pending thinking level."); return end
			for _, option in ipairs(data.models) do
				if option.provider == model.provider and option.id == model.id then
					vim.ui.select(option.thinkingLevels, { prompt = "Pending thinking level" }, function(level)
						if level and pending_settings["model.set"] == pending then setting("thinking.set", { level = level }, captured) end
					end)
					return
				end
			end
			notify("Thinking options are unavailable until this model's provider loads.")
		end)
		return
	end
	owner_read("thinking", function(data, captured)
		vim.ui.select(data.levels, { prompt = "Thinking level" }, function(level)
			if level then setting("thinking.set", { level = level }, captured) end
		end)
	end)
end
local function submit_draft(operation, buf, captured, submitted, submitted_tick)
	local chat_id = operation == "side.prompt" and side_id or nil
	submitted = submitted or text(buf)
	submitted_tick = submitted_tick or vim.api.nvim_buf_get_changedtick(buf)
	if vim.trim(submitted) == "" then return end
	local function completed(receipt)
		if operation ~= "side.prompt" or receipt.status == "accepted" then return end
		side_prompt_pending = nil
		if receipt.status == "completed" and current(captured) and buf == side_input_buf and side_id == chat_id then
			side_draft_saved = ""
			if vim.api.nvim_buf_get_changedtick(buf) == submitted_tick then
				layout.set_buffer_lines(ctx, buf, { "" }, true)
				vim.bo[buf].modified = false
			end
		end
		if (receipt.status == "completed" or receipt.status == "failed") and current(captured) and buf == side_input_buf and side_id == chat_id then save_side_draft() end
	end
	local id = command(operation, { text = submitted, id = chat_id }, function(ok, receipt)
		if ok then completed(receipt)
		elseif operation == "side.prompt" and receipt.delivery == "not_sent" then side_prompt_pending = nil end
	end, captured, completed, { input_buf = buf })
	if operation == "side.prompt" then side_prompt_pending = id end
end
local function native_draft(operation, initial)
	local captured = stamp()
	local buf = draft_buffer(scratch_name(operation), initial or "", function(buf)
		submit_draft(operation, buf, captured)
	end)
	owner_resources().bind(buf)
end
function M.follow_up() native_draft("followUp.submit") end
function M.handoff()
	if ctx.ui.refused_by_coordinator("handed off") then return end
	if not snapshot or not attachment then notify("Attach to a live thread first."); return end
	if not control_current() then notify("Viewer: use :UbipiControl first.", vim.log.levels.WARN); return end
	local captured = stamp()
	local function submit(instructions)
		command("thread.handoff", { instructions = instructions }, function(ok, result)
			if not ok then notify(result.message or "Could not start handoff.", vim.log.levels.WARN) end
		end, captured, function(receipt)
			if receipt.status == "completed" and receipt.result and receipt.result.threadId then
				M.select_owner(M.config, receipt.result.threadId, true)
			end
		end)
	end
	local default, custom = "Handoff", "Handoff with instructions"
	vim.ui.select({ default, custom, "Cancel" }, { prompt = "Continue with fresh context?", ubipi_select_layout = "compact" }, function(choice)
		if choice == default then
			submit("")
		elseif choice == custom then
			require("ubipi.utils.markdown-editor").open({
				name = scratch_name("handoff-instructions"),
				title = " Handoff instructions ",
				footer = " Ctrl+Enter hands off · cancel ",
				prepare_text = function(value)
					if vim.trim(value) ~= "" then return value end
					notify("Enter instructions, or close the editor to cancel.", vim.log.levels.WARN)
				end,
			}, function(value)
				if value then submit(value) end
			end)
		end
	end)
end
save_side_draft = function(after, skip_save)
	if not valid(side_input_buf) or not side_context or not current(side_context) then return end
	if after then side_after_draft = { run = after, skip_save = skip_save } end
	if side_draft_pending or side_prompt_pending then return end
	local value, captured, input, id = text(side_input_buf), side_context, side_input_buf, side_id
	if not id then return end
	if value == side_draft_saved or side_after_draft and side_after_draft.skip_save then
		local action = side_after_draft; side_after_draft = nil
		if action then action.run() end
		return
	end
	local pending = {}
	side_draft_pending = pending
	local function finished(receipt)
		if side_draft_pending ~= pending or receipt.status == "accepted" then return end
		side_draft_pending = nil
		if receipt.status == "completed" and current(captured) and input == side_input_buf and id == side_id then
			side_draft_saved = value
			if text(input) ~= value or side_after_draft then save_side_draft() end
		else
			side_after_draft = nil
		end
	end
	pending.id = command("side.draft", { id = id, text = value }, function(ok, receipt)
		if ok then finished(receipt)
		elseif receipt.delivery == "not_sent" then side_draft_pending, side_after_draft = nil, nil end
	end, captured, finished)
	if not pending.id then side_draft_pending, side_after_draft = nil, nil end
end
-- RPC prompts open immediately; only the public action goes through reconnect gating.
ctx.thread.open_side = function()
	if not valid(side_buf) or not valid(side_input_buf) or not same_context(side_context)
		or side_context.token ~= (grant and grant.token) then
		side_view.hide()
		side_context, side_id = stamp(), nil
		side_actions.drafts, side_actions.pending = {}, nil
		side_draft_pending, side_after_draft, side_prompt_pending = nil, nil, nil
		local side = status_data("ubipi-side")
		side_draft_saved = side and side.draft or ""
		local initial = restored_side_draft or side_draft_saved
		restored_side_draft = nil
		side_buf = layout.create_buffer(ctx, scratch_name("side-transcript"), "markdown", false)
		side_input_buf = layout.create_buffer(ctx, scratch_name("side-input"), "markdown", true)
		layout.set_buffer_lines(ctx, side_input_buf, vim.split(initial, "\n", { plain = true }), true)
		vim.bo[side_input_buf].modified = false
		drafts[side_input_buf] = vim.api.nvim_buf_get_name(side_input_buf)
		local captured, input = side_context, side_input_buf
		local function submit()
			if not current(captured) then
				notify("This dialog is out of date. Your text is still in the draft.", vim.log.levels.WARN); return
			end
			local side = status_data("ubipi-side")
			if side and side.running then notify("The side chat is working. Wait or use :UbipiSideAbort."); return end
			if side_prompt_pending or side_after_draft or side_actions.pending then notify("Wait for the pending side action to finish."); return end
			local submitted, tick = text(input), vim.api.nvim_buf_get_changedtick(input)
			if vim.trim(submitted) == "" then return end
			-- Sending already backs up the local draft. Wait only for an existing
			-- draft command; do not add a new remote save before every prompt.
			save_side_draft(function()
				if current(captured) and input == side_input_buf then submit_draft("side.prompt", input, captured, submitted, tick) end
			end, true)
		end
		for _, key in ipairs({ "<C-CR>", "<C-s>" }) do
			vim.keymap.set({ "n", "i" }, key, function()
				action_connection.run(submit)
			end, { buffer = input, desc = "Send side message" })
		end
		vim.api.nvim_create_autocmd("BufHidden", { buffer = input, callback = function() save_side_draft() end })
		local resource = owner_resources()
		for _, buf in ipairs({ side_buf, side_input_buf }) do
			resource.bind(buf)
			require("ubipi.markdown-render").prepare_buffer(buf, { latex = buf == side_buf })
			vim.keymap.set("n", "<leader>un", M.new_side, { buffer = buf, desc = "New side chat" })
			vim.keymap.set("n", "<leader>s", M.pick_side, { buffer = buf, desc = "Pick side chat" })
		end
	end
	if not side_view.open(side_buf, side_input_buf, owner_resources(), state) then return false end
	side_view.set_title((status_data("ubipi-side") or {}).title)
	render()
	return true
end
local function side_allowed()
	if state.project and state.project.role == "coordinator" then notify("A project's coordinator has no side chat."); return false end
	local owner = authority and authority.owner_view and authority.owner_view.data or snapshot
	if thread_id and owner and not owner.provisional then return true end
	notify("Side chat is available after the first main message.")
	return false
end
function M.side_prompt()
	if not side_allowed() then return end
	command("side.open", {})
	ctx.thread.open_side()
end
function M.toggle_side()
	if side_view.contains_window(vim.api.nvim_get_current_win()) then
		side_view.hide()
	elseif not side_view.focus() then
		M.side_prompt()
	end
end
function side_actions.move(id)
	if side_actions.pending or side_prompt_pending or side_after_draft then notify("Wait for the pending side action to finish."); return end
	local side, captured = status_data("ubipi-side"), stamp()
	if not side or not side.id then notify("Side chat is not available yet."); return end
	if id == side.id then return end
	local from_id = side.id
	local function move(abort)
		if not current(captured) or (status_data("ubipi-side") or {}).id ~= from_id then return end
		local function send()
			if not current(captured) or (status_data("ubipi-side") or {}).id ~= from_id then return end
			side_actions.pending = true
			local input = side_input_buf
			if valid(input) then vim.bo[input].modifiable = false end
			local function unlock()
				side_actions.pending = nil
				if valid(input) then vim.bo[input].modifiable = true end
			end
			local function finished(receipt)
				if receipt.status == "accepted" then return end
				unlock()
				if receipt.status == "completed" and current(captured) then ctx.thread.open_side() end
			end
			local sent = command(id and "side.select" or "side.reset", { id = id, fromId = from_id, abort = abort }, function(ok, receipt)
				if ok then finished(receipt) else unlock() end
			end, captured, finished)
			if not sent then unlock() end
		end
		if valid(side_input_buf) and side_context and current(side_context) then save_side_draft(send) else send() end
	end
	if side.running then
		require("ubipi.ui").confirm("Abort this side chat and " .. (id and "switch chats?" or "start a new chat?"), "Abort and move", function() move(true) end)
	else move(false) end
end
function M.new_side() if side_allowed() then side_actions.move() end end
function M.pick_side()
	if not side_allowed() then return end
	local side, captured = status_data("ubipi-side"), stamp()
	if not side then notify("Side chats are not available yet."); return end
	require("ubipi.side-picker").open(side, {
		current = function() return current(captured) end,
		select = side_actions.move,
		delete = function(chat)
			if chat.running then notify("Abort the side chat before deleting it."); return end
			require("ubipi.ui").confirm("Delete side chat '" .. chat.title .. "' and its saved history?", "Delete side chat", function()
				if not current(captured) then return end
				command("side.delete", { id = chat.id }, nil, captured, function(receipt)
					if receipt.status == "completed" and current(captured) then
						side_actions.drafts[chat.id] = nil
						M.pick_side()
					end
				end)
			end)
		end,
	})
end
function M.abort_side()
	local side = status_data("ubipi-side")
	if side then command("side.abort", { id = side.id }) end
end
function M.pick_jobs()
	if not snapshot or not attachment then notify("Attach to a thread first."); return end
	local captured = stamp()
	require("ubipi.bash-jobs").open({ state = state, resources = owner_resources(), notify = notify,
		current = function() return current(captured) end,
		command = function(operation, payload, accepted, terminal) return command(operation, payload, accepted, captured, terminal) end })
end
function M.open_member(id)
	if not hello then return notify("Connect to the thread host first.") end
	local ok, err = require("ubipi.service-hosts").open({ host_id = hello.hostId, thread_id = id })
	if not ok then notify(err) end
end
function M.show_team(run)
	if not attachment or not snapshot then notify("Attach to a thread first."); return end
	local host = require("ubipi.service-hosts")
	local members = host.team_members(hello.hostId, state.parent_thread_id or thread_id)
	require("ubipi.team").open({ members = members, resources = owner_resources(), ui = { notify = notify },
		parent_id = state.parent_thread_id or thread_id, current_id = thread_id,
		open = function(id)
			local ok, err = require("ubipi.service-hosts").open({ host_id = hello.hostId, thread_id = id })
			if not ok then notify(err) end
		end }, run and run.runId or state.parent_thread_id and thread_id)
end
function M.pick_spawn(run_id)
	if state.parent_thread_id then return M.open_member(state.parent_thread_id) end
	if not snapshot or not attachment then notify("Attach to a thread first."); return end
	local owner = authority and authority.owner_view and authority.owner_view.data or snapshot
	local captured = stamp()
	local function run_label(run)
		local status = run.readyForReview and "ready for review" or tostring(run.execution or run.status or "unknown")
		return require("ubipi.utils.message").subagent_label(run) .. " · " .. status
	end
	local function pick_actions(run)
		if not run or not same_context(captured) then return end
		vim.ui.select({ "Open thread", "Team board", "Join", "Stop" }, { prompt = run_label(run) }, function(action)
			if not same_context(captured) then return end
			if action == "Open thread" then M.open_member(run.runId)
			elseif action == "Team board" then M.show_team(run)
			elseif action == "Join" or action == "Stop" then
				command(action == "Join" and "spawn.join" or "spawn.stop", { id = run.runId }, nil, captured)
			end
		end)
	end
	local runs = owner.subagentRuns or {}
	if run_id then
		for _, run in ipairs(runs) do
			if run.runId == run_id then pick_actions(run); return end
		end
		notify("Subagent is no longer in this thread's team (" .. run_id:sub(-4) .. ").", vim.log.levels.WARN)
		return
	end
	vim.ui.select(runs, { prompt = "Subagents", format_item = run_label }, pick_actions)
end
function M.toggle_notifications()
	local ok, err = require("ubipi.service-hosts").toggle_notifications(M.config.expected_host, thread_id)
	if not ok then notify(err, vim.log.levels.WARN) end
end
function M.retitle()
	if ctx.ui.refused_by_coordinator("renamed") then return end
	command("title.generate", {})
end
function M.toggle_pin()
	if state.parent_thread_id then return notify("Pin the parent thread instead.") end
	local identity = M.config.expected_host
	if not identity or not thread_id then notify("Thread has no host identity yet", vim.log.levels.WARN); return end
	local hosts = require("ubipi.service-hosts")
	local host = hosts.find(identity)
	local row = thread_row(host and host.rows)
	if host and host.connected and not row then notify("Thread is not in the host summary yet", vim.log.levels.WARN); return end
	local pinned = not (row and row.pinned)
	local ok, err = hosts.organize({ action = "pin", pinned = pinned }, { host_id = identity, thread_id = thread_id }, function()
		notify(pinned and "Thread pinned" or "Thread unpinned")
	end)
	if not ok then notify(err, vim.log.levels.WARN) end
end
function M.pick_workspace()
	local repos = state.workspace and state.workspace.repositories
	if repos and #repos > 0 then
		local captured = stamp()
		vim.ui.select(repos, { prompt = "Project workspaces", format_item = function(repo)
			local detail = repo.id and ("editing  " .. repo.id:sub(-8)) or "reference"
			if repo.pr then detail = detail .. "  PR #" .. repo.pr end
			return repo.name .. "  " .. detail .. (repo.warning and "  ! " .. repo.warning or "")
		end }, function(repo)
			if not repo then return end
			local actions = repo.id and { "Review", "Integrate locally", "Discard" } or { "Enter", "Refresh" }
			vim.ui.select(actions, { prompt = repo.name }, function(action)
				if action == "Review" then open_workspace_review(repo.id)
				elseif action == "Enter" then command("workspace.enter", { repo = repo.name }, nil, captured)
				elseif action == "Refresh" then command("workspace.refresh", { repo = repo.name }, nil, captured)
				elseif action == "Discard" then command("workspace.discard", { id = repo.id }, nil, captured)
				elseif action == "Integrate locally" then command("workspace.integrate", { id = repo.id }, nil, captured) end
			end)
		end)
		return
	end
	if state.project and state.project.role == "coordinator" then notify("A project's coordinator has no workspace."); return end
	local captured = stamp()
	vim.ui.select({ "Inspect state", "Enter", "Integrate and return", "Discard" }, { prompt = "Workspace" }, function(action)
		if action == "Inspect state" then
			local lines = { "# Workspace", "" }
			fields(lines, snapshot and snapshot.workspace, { { "kind", "Kind" }, { "lifecycle", "Status" },
				{ "branch", "Branch" }, { "cwd", "Current directory" }, { "path", "Workspace path" },
				{ "directory", "Destination directory" }, { "project", "Checkout directory" },
				{ "localCheckout", "Local checkout" }, { "transitionPending", "Transition pending" } })
			draft_buffer(scratch_name("owner-workspace"), table.concat(lines, "\n"))
		elseif action == "Enter" then
			vim.ui.input({ prompt = "Ignored paths to include (comma separated; blank for none): " }, function(value)
				if value == nil then return end
				local paths = {}; for path in value:gmatch("[^,]+") do table.insert(paths, vim.trim(path)) end
				command("workspace.enter", #paths > 0 and { ignoredFiles = paths } or {}, nil, captured)
			end)
		elseif action == "Integrate and return" or action == "Discard" then
			command(action == "Discard" and "workspace.discard" or "workspace.integrate", {}, nil, captured)
		end
	end)
end
open_owner_file = function(resource, query, title, filetype, anchor)
	resources.edit({ owner = hello and hello.hostId,
		request = request, stamp = stamp, current = function(s) return job and attachment and same_context(s) end,
		control_stamp = stamp, command = command, draft = draft_buffer, notify = notify }, resource, query, title, filetype, anchor)
end
open_workspace_review = function(workspace_id, pinned)
	require("ubipi.service-review").open({ resource = owner_resources(), owner = hello and hello.hostId,
		request = request, stamp = stamp,
		current = function(s) return job and attachment and same_context(s) end,
		control_stamp = stamp, command = command, draft = draft_buffer, notify = notify }, workspace_id, pinned)
end
function M.show_workspace_diff()
	local active = vim.tbl_filter(function(repo) return repo.id ~= nil end, state.workspace and state.workspace.repositories or {})
	if #active <= 1 then open_workspace_review(active[1] and active[1].id); return end
	vim.ui.select(active, { prompt = "Review repository", format_item = function(repo) return repo.name end }, function(repo)
		if repo then open_workspace_review(repo.id) end
	end)
end
function M.pick_workspace_reviews()
	local captured = stamp()
	request("resource.read", { kind = "workspaceReviews", runtimeRevision = captured.revision }, function(ok, result)
		if not job or not same_context(captured) then return end
		if not ok then notify(result.message or "Workspace reviews unavailable"); return end
		vim.ui.select(result.data.entries or {}, { prompt = "Workspace reviews", format_item = function(item)
			local label = item.label
			if not label or label == item.id or label == "task-" .. item.id:sub(-8) then label = "Task workspace" end
			return label .. " (" .. tostring(item.lifecycle) .. ")"
		end }, function(item)
			if item and same_context(captured) then open_workspace_review(item.id) end
		end)
	end)
end
local function history_command(operation, payload, captured, completed)
	command(operation, payload, nil, captured, function(receipt)
		if receipt.status == "completed" then completed(receipt.result or {}) end
	end)
end
tree_ctx = {
	state = state, config = M.config, ui = { notify = notify, status_changed = function() statusline.update(ctx) end },
	buffer = { valid = valid, create = function(name, ft, editable) return layout.create_buffer(nil, name, ft, editable) end,
		set_lines = function(buf, lines, editable) layout.set_buffer_lines(ctx, buf, lines, editable) end },
	messages = { extract_text = require("ubipi.utils.message").extract_text },
}
tree_ctx.tree = {
	cache_current = function(captured)
		return captured and job and attachment and same_context(captured)
			and captured.epoch == snapshot.serviceEpoch and authority and captured.epoch == authority.epoch
	end,
	read = function(done, since)
		if not job or not attachment or not snapshot then
			notify("Connect and attach to a live thread to view its history.", vim.log.levels.WARN)
			done(nil); return
		end
		local captured = stamp()
		local kind = vim.tbl_contains(hello.capabilities or {}, "history.treeEntries") and "treeEntries" or "entries"
		request("thread.read", { kind = kind, runtimeRevision = captured.revision, since = since }, function(ok, result)
			if not tree_ctx.tree.cache_current(captured) then done(nil); return end
			if not ok then
				local missing_cursor = since and type(result.message) == "string" and result.message:find("Entry not found:", 1, true) ~= nil
				if not missing_cursor then notify(result.message or "History unavailable", vim.log.levels.WARN) end
				done(nil, captured, missing_cursor); return
			end
			done(result.data, captured)
		end)
	end,
	writable = function(captured) return not state.history_operation and tree_ctx.tree.cache_current(captured) and current(captured) end,
	can_mutate = function(captured, action)
		if state.tree_work or state.tree_reading or state.history_operation then
			notify("Wait for the history operation to finish.", vim.log.levels.WARN); return false
		end
		if not control_current() then notify("Viewer: use :UbipiControl first.", vim.log.levels.WARN); return false end
		if not tree_ctx.tree.cache_current(captured) or not current(captured) then notify("History context changed; refresh the tree before changing history.", vim.log.levels.WARN); return false end
		if not require("ubipi.utils.guard").if_history_change_allowed(tree_ctx, "changing history") then return false end
		if (action == "clone" or action == "fork") and ctx.ui.refused_by_coordinator(action == "clone" and "cloned" or "forked") then return false end
		if (action == "clone" or action == "fork") and not mux.available() then
			notify("Opening a " .. action .. " in a new window requires a supported terminal multiplexer.", vim.log.levels.WARN); return false
		end
		return true
	end,
	jump = function(id, summarize, captured, user_turn)
		history_command("history.navigate", { entryId = id, summarize = summarize }, captured, function(result)
			if not user_turn or result.editorText == nil then return end
			layout.ensure_input_buffer(ctx)
			layout.set_buffer_lines(ctx, state.input_buf, vim.split(result.editorText, "\n", { plain = true }), true)
		end)
	end,
	fork = function(id, captured)
		history_command("history.fork", { entryId = id }, captured, function(result)
			if not result.threadId then return end
			local path
			local function failed(err)
				if path then vim.uv.fs_unlink(path) end
				notify((err or "Could not open fork") .. "\nFork saved; select it in :UbipiThreads.", vim.log.levels.ERROR)
			end
			if result.editorText ~= nil then
				-- mkstemp creates the file with mode 0600.
				local fd, created = vim.uv.fs_mkstemp(vim.fs.joinpath(vim.uv.os_tmpdir(), "ubipi-draft.XXXXXX"))
				if not fd then failed(created); return end
				path = created
				local written, err = vim.uv.fs_write(fd, result.editorText, 0)
				local closed, close_err = vim.uv.fs_close(fd)
				if written ~= #result.editorText or not closed then
					failed(err or close_err or "Could not write the fork's input draft."); return
				end
			end
			local opened, err = mux.launch_service(M.config.launcher, M.config,
				result.threadId, nil, nil, { initial_draft_file = path, on_error = failed })
			if not opened then failed(err) end
		end)
	end,
	clone = function(id, captured)
		history_command("history.clone", { entryId = id }, captured, function(result)
			if not result.threadId then return end
			local opened, err = mux.launch_service(M.config.launcher, M.config, result.threadId)
			if not opened then notify((err or "Could not open clone") .. "\nClone saved; select it in :UbipiThreads.", vim.log.levels.ERROR) end
		end)
	end,
	delete = function(id, captured, position)
		history_command("history.delete", { entryId = id }, captured, function()
			tree.show(tree_ctx, position)
		end)
	end,
	prune = function(captured)
		history_command("history.prune", {}, captured, function(result)
			if result.changed then tree.close(tree_ctx) end
			tree.show(tree_ctx)
		end)
	end,
}
function M.show_tree()
	tree.show(tree_ctx)
end
function M.command_context_current(captured)
	if not captured or not job then return false end
	if captured.host_discovery then
		return hello and not thread_id and not attachment and same_selection(captured)
			and captured.epoch == hello.serviceEpoch and captured.cwd == selected_cwd
	end
	return attachment and same_context(captured) and captured.epoch == snapshot.serviceEpoch
end
-- Read the attached runtime every time; no host/thread command list is reused.
function M.get_commands(callback)
	if not thread_id and job and hello then
		if not vim.tbl_contains(hello.capabilities or {}, "host.options") then callback({}, "Host command discovery is unavailable."); return end
		local captured = stamp()
		captured.token, captured.controller = nil, nil
		captured.host_discovery, captured.epoch, captured.cwd = true, hello.serviceEpoch, selected_cwd
		host_options(function(result, _, err)
			if not M.command_context_current(captured) then callback({}); return end
			if not result then callback({}, err and err.message or "Could not read host commands"); return end
			callback(result.commands or {}, nil, captured)
		end)
		return
	end
	if not job or not attachment or not snapshot then
		callback({}, "Attach to a live thread to discover its slash commands.")
		return
	end
	local captured = stamp()
	captured.token, captured.controller = nil, nil -- Completion metadata is read-only.
	request("thread.read", { kind = "commands", runtimeRevision = captured.revision }, function(ok, result)
		if not M.command_context_current(captured) then
			callback({})
			return
		end
		if not ok then callback({}, result.message or "Could not read thread commands"); return end
		callback(result.data.commands or {}, nil, captured)
	end)
end
function M.pick_command()
	M.get_commands(function(commands, err, captured)
		if err then notify(err, vim.log.levels.WARN); return end
		if not captured then return end
		if #commands == 0 then notify("No slash commands returned by the attached runtime."); return end
		table.sort(commands, function(a, b) return a.name < b.name end)
		vim.ui.select(commands, {
			prompt = "ubipi command (" .. current_owner_label() .. ")",
			format_item = function(item)
				return "/" .. item.name .. " [" .. item.source .. "]"
					.. (item.description and item.description ~= "" and " - " .. item.description or "")
			end,
		}, function(choice)
			if not choice then return end
			if not M.command_context_current(captured) then
				notify("Thread context changed; select a command again.", vim.log.levels.WARN)
				return
			end
			if choice.source == "extension" then
				if state.parent_thread_id then notify("Run commands on the parent thread."); return end
				vim.ui.input({ prompt = "/" .. choice.name .. " (arguments optional): " }, function(arguments)
					if not arguments then return end
					if not M.command_context_current(captured) then
						notify("Thread context changed; select a command again.", vim.log.levels.WARN)
						return
					end
					ctx.ui.submit_message(vim.trim("/" .. choice.name .. " " .. arguments))
				end)
				return
			end
			M.show_input()
			local value = "/" .. choice.name .. " "
			layout.set_buffer_lines(ctx, state.input_buf, { value }, true)
			vim.api.nvim_win_set_cursor(state.input_win, { 1, #value })
		end)
	end)
end
function M.refresh_messages() refresh(true) end
function M.reset_layout() layout.reset(ctx) end
function M.show_input()
	layout.show_input(ctx)
end
function M.show_transcript() layout.show_transcript(ctx) end
function M.show_help()
	require("ubipi.help").toggle(ctx)
end
function M.open_transcript_item()
	transcript.open_item_under_cursor(ctx, owner_resources())
end
function M.show_owner_transcript()
	require("ubipi.history-transcript").open({ state = state, ui = { notify = notify }, window = { parent = state.transcript_win }, resources = owner_resources() }, nil, "History (all branches)", { kind = "history" })
end
function M.show_drafts()
	local values = { { value = local_snapshot(), current = true } }
	local ok, saved = pcall(require("ubipi.service-drafts").list)
	if ok then vim.list_extend(values, saved) else notify(tostring(saved), vim.log.levels.ERROR) end
	vim.ui.select(values, { prompt = "Local draft recovery", format_item = function(item)
		local value = item.value
		return (item.current and "Current frontend " or "") .. tostring(value.saved_at) .. " " .. owner_label(value.host or value.expected_host, value.service_remote, value.service_root)
			.. ": " .. preview(table.concat(value.input_lines or {}, " "))
	end }, function(item)
		if item then
			local value = item.value
			draft_buffer(scratch_name("recovered"), table.concat(value.input_lines or {}, "\n"))
			for _, draft in ipairs(value.drafts or {}) do
				recovered_draft(draft)
			end
			if next(value.unresolved or {}) or value.pending_host or next(value.feedback or {}) then
				local summaries = { "# Recovered actions" }
				for _, entry in ipairs(value.feedback or {}) do table.insert(summaries, operation_summary(entry, entry.receipt)) end
				for _, envelope in pairs(value.unresolved or {}) do table.insert(summaries, operation_summary(envelope)) end
				if value.pending_host then table.insert(summaries, operation_summary(value.pending_host)) end
				draft_buffer(scratch_name("recovery-status"), table.concat(summaries, "\n\n"))
			end
		end
	end)
end
function M.restart_frontend()
	local path = M.config.restart_file
	if not path or path == "" then notify("Launch through ubipi to relaunch the frontend."); return end
	if restart_confirming then return end
	restart_confirming = true
	local discarded = {}
	local function proceed()
		for _, buf in ipairs(vim.api.nvim_list_bufs()) do
			-- Main and side input are restored, and other drafts stay in :UbipiDrafts.
			-- Ordinary files and workspace file edits need confirmation.
			if buf ~= state.input_buf and buf ~= state.transcript_buf and buf ~= side_input_buf
				and vim.bo[buf].modified and (not drafts[buf] or vim.b[buf].ubipi_review_host)
				and discarded[buf] ~= vim.api.nvim_buf_get_changedtick(buf) then
				local name = vim.api.nvim_buf_get_name(buf)
				if name == "" then name = "[No Name] (" .. buf .. ")" end
				local tick = vim.api.nvim_buf_get_changedtick(buf)
				require("ubipi.ui").confirm("Discard unsaved changes to " .. name .. " and restart frontend?", "Discard", function()
					-- Do not change buffers until all confirmations succeed.
					discarded[buf] = tick
					proceed()
				end, nil, function()
					restart_confirming = false
					if valid(buf) then
						local win = buffer.find_window(buf)
						if win then vim.api.nvim_set_current_win(win) else
							vim.cmd("botright split")
							vim.api.nvim_win_set_buf(0, buf)
						end
					end
				end)
				return
			end
		end
		if not backup() then restart_confirming = false; return end
		local value = local_snapshot()
		-- Recovery snapshots remain available via :UbipiDrafts, but a normal
		-- restart must not reopen auxiliary buffers as recovered splits.
		value.drafts = nil
		if ctx.ui.window_id and not ctx.ui.window_submission then
			-- The old unused subagent is released on exit; restart the window with a
			-- fresh allocation while retaining its input and selected settings.
			value.service_thread, value.pending_host, value.pending_host_select = nil, nil, nil
		end
		local ok, err = pcall(function()
			assert(vim.fn.writefile({ vim.json.encode(value) }, path) == 0, "Could not write restart handoff")
			restarting_frontend = true
			-- Wiping a project's buffer also removes its copy on disk, which would be offered again.
			for buf in pairs(discarded) do
				if valid(buf) and vim.startswith(vim.api.nvim_buf_get_name(buf), "ubipi://project/") then vim.api.nvim_buf_delete(buf, { force = true }) end
			end
			-- Neovim does not exit while an fzf picker is running. Close a pending
			-- Pi request first, so it is not answered by closing its picker.
			close_approval()
			pending_picker.close_fzf()
			vim.cmd("qall!")
		end)
		restart_confirming = false
		if not ok then restarting_frontend = false; vim.fn.delete(path); notify(tostring(err), vim.log.levels.ERROR) end
	end
	proceed()
end
function M.follow_markdown_link()
	local buf = vim.api.nvim_get_current_buf()
	local owner = resources.for_buffer(buf)
	local resource = owner and owner.resource or (buf == state.transcript_buf or buf == state.input_buf or buf == side_buf) and owner_resources() or nil
	return require("ubipi.utils.markdown-links").follow(nil, resource)
end
function M.show_logs()
	for _, entry in ipairs(feedback) do
		record_command(entry.receipt or { id = entry.id, status = entry.sent and "unknown" or entry.error and "failed" or "pending", error = entry.error and { message = entry.error } }, entry)
	end
	logs.show({ host = owner_key(), host_label = current_owner_label(), thread = thread_id })
end
function M.restore_status_footer() statusline.update(ctx) end
function M.on_transcript_rendered(buf)
	if buf == state.transcript_buf then transcript.finish_pending_scroll(ctx) end
end
function M.setup(config)
	M.config = vim.tbl_extend("force", M.config, config or {}, { service_root = vim.env.UBIPI_SERVICE_ROOT,
		service_remote = vim.env.UBIPI_SERVICE_REMOTE, expected_host = vim.env.UBIPI_SERVICE_EXPECTED_HOST,
		rex_host = vim.env.UBIPI_REX_HOST })
	assert(not M.config.service_remote or not M.config.service_root, "Remote attachment cannot use a local root")
	assert(not M.config.service_remote or (M.config.service_remote:match("^https?://[^/?#@%s]+/?$")
		and not M.config.service_remote:find("[%c\\]")), "Remote endpoint must be an HTTPS origin without user info, path, query or fragment")
	assert(vim.tbl_contains({ "thread", "overview", "sidebar" }, M.config.role), "Invalid frontend role")
	ctx.config, tree_ctx.config = M.config, M.config
	-- Local activity changes the shared status; redraw the footer and republish the icon.
	local scheduled = false
	require("ubipi.local-activity").on_change(function()
		if scheduled or M.config.role ~= "thread" then return end
		scheduled = true
		vim.schedule(function()
			scheduled = false
			publish_attachment()
			statusline.update(ctx)
		end)
	end)
end
local function follow_resumed_selection()
	if not thread_id or pending_host or not frontend_focused or thread_status == "checking" or thread_status == "attaching" then return end
	local stopped = snapshot and not snapshot.parentThreadId and (snapshot.phase == "stopped" or snapshot.phase == "failed")
	if job and hello and (not attachment or stopped) and not resume_check then
		local captured = stamp()
		resume_check = captured
		request("threads", {}, function(ok, result)
			if resume_check == captured then resume_check = nil end
			if not ok or pending_host or thread_status == "checking" or not same_selection(captured) then return end
			for _, row in ipairs(result.threads or {}) do
				if row.id == thread_id and row.live and not row.archived and not row.deleted then
					attach(thread_id); return
				end
			end
		end)
	end
end
function M.open(restore)
	if frontend_leaving then return end
	if restore then state.new_thread_project = restore.new_thread_project
	else state.new_thread_project = vim.env.UBIPI_INITIAL_PROJECT end
	local initial_draft_file = vim.env.UBIPI_INITIAL_DRAFT_FILE
	local initial_settings = vim.env.UBIPI_INITIAL_SETTINGS
	vim.env.UBIPI_INITIAL_PROJECT, vim.env.UBIPI_INITIAL_DRAFT_FILE, vim.env.UBIPI_INITIAL_SETTINGS = nil, nil, nil
	selected_cwd = not M.config.service_remote and vim.fn.getcwd() or nil
	if restore then assert(restore.role == M.config.role, "Restart cannot change frontend role") end
	vim.api.nvim_create_user_command("UbipiUpdate", require("ubipi.service-hosts").update_all,
		{ desc = "Update enabled ubipi hosts that are not current" })
	if M.config.role ~= "thread" then
		publish_attachment()
		local hosts = require("ubipi.service-hosts")
		for name, fn in pairs({ UbipiHosts = M.pick_hosts, UbipiThreads = M.pick_thread, UbipiNew = function() hosts.new_thread() end,
			UbipiManagement = hosts.management_operations, UbipiSavedOperations = hosts.saved_operations, UbipiRestart = M.restart_frontend }) do
			vim.api.nvim_create_user_command(name, fn, {})
		end
		hosts.start()
		require("ubipi." .. M.config.role).open(M.config)
		return
	end
	if restore then
		assert(restore.expected_host or restore.service_remote == M.config.service_remote,
			"Restart target differs from explicit attachment; refusing to restore execution identities")
		if restore.expected_host then M.config.service_remote = restore.service_remote end
		thread_id, pending_host = restore.service_thread, restore.pending_host
		selection_intent = "recover"
		pending_host_select = restore.pending_host_select == true
		unresolved = restore.unresolved or {}
		selected_cwd, pending_settings = restore.selected_cwd, restore.pending_settings or {}
		feedback = restore.feedback or {}
		restored_side_draft = restore.side_draft
		feedback_ui.interrupt(feedback)
		if restore.expected_host then M.config.service_root = restore.service_root
		else M.config.service_root = restore.service_root or M.config.service_root end
		M.config.expected_host = restore.expected_host
		owner_states = restore.owner_states or {}
	else
		thread_id = vim.env.UBIPI_SERVICE_THREAD
		selection_intent = thread_id and "resume" or nil
		if initial_settings then pending_settings = vim.json.decode(initial_settings) end
	end
	ctx.thread.setup_keymaps = function()
		local actions = setmetatable({ open_transcript_item = M.open_transcript_item }, { __index = M })
		require("ubipi.keymaps").setup({ state = state, actions = actions, buffer = ctx.buffer,
			ui = { notify = notify }, transcript = { open_item_under_cursor = M.open_transcript_item } })
	end
	statusline.setup(ctx)
	local function record_focus()
		local seconds, microseconds = vim.uv.gettimeofday()
		state.last_focused_at = seconds * 1000000 + microseconds
		publish_attachment()
	end
	local function check_visibility()
		if not mux.available() or visibility_pending then return end
		visibility_pending = true
		mux.is_visible_async(function(visible)
			visibility_pending = false
			if not visibility_timer then return end
			-- A failed query must never strand the UI in hidden mode.
			visible = visible ~= false
			local was_visible = state.frontend_visible
			state.frontend_visible = visible
			if visible and not was_visible then
				render()
				-- A previously queued decoration pass may have been skipped on hide.
				transcript.render(ctx)
				refresh(true)
				workspace_stats.due = 0
				refresh_workspace_stats()
			end
		end)
	end
	vim.api.nvim_create_autocmd({ "FocusGained", "FocusLost" }, { callback = function(event)
		frontend_focused = event.event == "FocusGained"
		if frontend_focused then
			workspace_stats.due = 0
			record_focus(); follow_resumed_selection(); check_visibility()
			vim.schedule(acknowledge_viewed_response)
		end
	end })
	vim.api.nvim_create_autocmd({ "WinScrolled", "WinEnter", "VimResized" }, { callback = function()
		vim.schedule(acknowledge_viewed_response)
	end })
	if mux.available() then
		visibility_timer = vim.uv.new_timer()
		visibility_timer:start(0, mux.visibility_interval_ms or 1000, vim.schedule_wrap(check_visibility))
	end
	-- Rex can confirm placement, not keyboard focus; wait for FocusGained.
	if mux.is_focused and mux.is_focused() == true then
		frontend_focused = true
		record_focus()
	end
	-- Resolve saved owner metadata before the layout's first render.
	require("ubipi.service-hosts").start()
	if not restore and not thread_id then selected_cwd = vim.env.UBIPI_SERVICE_CWD or selected_cwd end
	vim.env.UBIPI_SERVICE_CWD = nil
	connect()
	layout.open(ctx)
	if restore then
		layout.set_buffer_lines(ctx, state.input_buf, restore.input_lines or { "" }, true)
	elseif initial_draft_file and thread_id then
		state.initial_draft = { path = initial_draft_file, thread_id = thread_id, buf = state.input_buf,
			tick = vim.api.nvim_buf_get_changedtick(state.input_buf) }
	end
	for name, fn in pairs({ UbipiControl = M.take_control, UbipiPending = M.show_pending_request, UbipiQueue = M.pick_queue, UbipiJobs = M.pick_jobs,
		UbipiOffers = M.show_offers, UbipiDrafts = M.show_drafts, UbipiDetach = M.detach, UbipiReconnect = M.reconnect,
		UbipiFollowUp = M.follow_up, UbipiHandoff = M.handoff, UbipiAssign = M.assign_project, UbipiTakeOver = M.take_over_project, UbipiThreadBoard = M.thread_board, UbipiSidePrompt = M.side_prompt, UbipiSideNew = M.new_side, UbipiSideAbort = M.abort_side,
		UbipiSavedOperations = require("ubipi.service-hosts").saved_operations,
		UbipiHosts = M.pick_hosts, UbipiManagement = require("ubipi.service-hosts").management_operations, UbipiThreads = M.pick_thread, UbipiNew = M.new_thread, UbipiTranscript = M.show_owner_transcript,
		UbipiWorkspaceReview = M.show_workspace_diff, UbipiWorkspaceReviews = M.pick_workspace_reviews,
		UbipiWorkspace = M.pick_workspace, UbipiKill = M.kill_thread, UbipiRetitle = M.retitle, UbipiHostRequest = M.show_host_request,
		UbipiResetLayout = M.reset_layout, UbipiRefreshOptions = M.refresh_options }) do
		vim.api.nvim_create_user_command(name, fn, {})
	end
	vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI", "BufWritePost" }, { callback = function(event)
		if event.buf ~= state.input_buf and not drafts[event.buf] then return end
		if event.buf == side_input_buf and not side_save_scheduled then
			side_save_scheduled = true
			vim.defer_fn(function() side_save_scheduled = false; save_side_draft() end, 500)
		end
		if backup_scheduled then return end
		backup_scheduled = true
		vim.defer_fn(function() backup_scheduled = false; backup() end, 500)
	end })
	stats_timer = vim.uv.new_timer()
	stats_timer:start(0, 2000, vim.schedule_wrap(refresh_workspace_stats))
	heartbeat = vim.uv.new_timer()
	heartbeat:start(5000, 5000, vim.schedule_wrap(function()
		publish_attachment(true)
		acknowledge_viewed_response()
		follow_resumed_selection()
		-- The bridge renews control independently of UI scheduling. Only the
		-- visible queue editor's finite pause is renewed from this callback.
		local editor = queue_editor
		if control_current() and editor and current(editor.captured) and valid(editor.buf)
			and vim.fn.bufwinid(editor.buf) ~= -1 then
			request("heartbeat", { controlToken = grant.token, reservationId = editor.id }, function(ok, result)
				if ok and result.reservationCurrent == false and queue_editor == editor then
					queue_editor = nil
					log("Queue editing pause expired; reopen the queue before saving.", vim.log.levels.WARN)
				end
			end)
		end
	end))
	publish_attachment()
end
vim.api.nvim_create_autocmd("VimLeavePre", { callback = function()
	-- Detach still resolves local state, but must not publish mux metadata
	-- just before clear() removes the existing publication.
	frontend_leaving = true
	if visibility_timer then visibility_timer:stop(); visibility_timer:close(); visibility_timer = nil end
	if refresh_timer then refresh_timer:stop(); refresh_timer:close(); refresh_timer = nil end
	if stats_timer then stats_timer:stop(); stats_timer:close(); stats_timer = nil end
	if heartbeat then heartbeat:stop(); heartbeat:close(); heartbeat = nil end
	backup()
	M.detach()
	if mux.available() then
		mux.clear(restarting_frontend)
		if M.config.role == "thread" and not restarting_frontend then mux.close_sidebar() end
	end
end })
action_connection = require("ubipi.service-action-connection").new({
	connected = function() return job ~= nil end,
	request = request,
	forget = function(id) if id then callbacks[id] = nil end end,
	render = function() if render and ctx and state.input_buf then render() end end,
	notify = notify,
	disconnect = close_bridge,
	reconnect = function()
		selection_intent = "recover"
		connect()
	end,
	ready = function()
		if not job then return false, "bridge not running" end
		if not hello then return false, "service handshake pending" end
		if ctx.ui.window_id then return true end -- The owner accepts the first prompt during allocation/startup.
		if thread_status == "checking" or thread_status == "attaching" or thread_status == "restoring" then return false, thread_status end
		if not attachment then return true end -- Unstarted or unavailable; the action reports its own prerequisites.
		if not snapshot then return false, "initial snapshot pending" end
		if snapshot.serviceEpoch ~= hello.serviceEpoch or snapshot.runtimeRevision ~= current_revision() then
			return false, "runtime synchronization pending"
		end
		if ctx.ui.control_acquiring() then return false, "control acquisition pending" end
		return true -- Authority checks remain in the action; a viewer can still request control.
	end,
	pending = function()
		for _, pending in pairs(callbacks) do
			if pending.method == "command" or pending.method == "host.command" or pending.method == "window.open" or pending.method == "window.submit" then return true end
		end
		return false
	end,
})
-- Wrap entry points, not command callbacks: dialogs keep their original stamps.
-- Recovery, refresh, and completion paths never replay work.
for _, name in ipairs({ "submit_prompt", "take_control", "change_cwd", "restart", "kill_thread", "abort",
	"rename_thread", "retry_turn", "manage_schedules", "pick_queue", "show_pending_request", "show_offers", "show_host_request", "refresh_options",
	"pick_model", "pick_thinking", "follow_up", "handoff", "side_prompt", "new_side", "pick_side", "abort_side",
	"show_team", "pick_spawn", "pick_jobs", "retitle", "pick_workspace", "show_workspace_diff", "pick_workspace_reviews",
	"show_tree", "pick_command", "refresh_messages", "show_owner_transcript", "set_access_mode", "pick_access_mode",
	"cycle_access_mode", "set_integration_mode", "pick_integration_mode", "cycle_integration_mode",
	"set_review_mode", "pick_review_mode", "cycle_review_mode", "set_mode_preset" }) do
	local fn = M[name]
	M[name] = function(...)
		if M.config.role ~= "thread" then return fn(...) end
		if (not thread_id or ctx.ui.window_id) and (name == "set_mode_preset" or name:find("access_mode", 1, true) or name:find("integration_mode", 1, true)
			or name:find("review_mode", 1, true)) then
			return fn(...)
		end
		local args = { ... }
		local count = select("#", ...)
		if name == "submit_prompt" then args, count = { text(state.input_buf) }, 1 end
		action_connection.run(function() fn(unpack(args, 1, count)) end)
	end
end
return M
