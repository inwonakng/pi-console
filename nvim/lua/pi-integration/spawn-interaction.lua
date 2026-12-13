local messages = require("pi-integration.utils.message")
local floats = require("pi-integration.floats")
local buffers = require("pi-integration.utils.buffer")

local M = {}
local inspections = { status = "Status", list = "Listed", report = "Report", diff = "Diff", models = "Models" }
local outcomes = { question = "asked a question", permission = "needs permission", incomplete = "no report" }
local integrations = {
	pending = "integration pending", not_applicable = "no integration needed", none = "no changes",
	applied = "changes applied", needs_parent = "needs attention", failed = "integration failed",
}
local verbs = { reply = "Replied to", followup = "Follow-up to", accept = "Accepted", close = "Closed", discard = "Discarded" }
local failed_verbs = { accept = "Could not accept", close = "Close failed for", discard = "Discard failed for" }

local function outcome(run)
	return outcomes[run.outcome] or (type(run.outcome) == "string" and run.outcome or nil)
end

local function duration(ms)
	if type(ms) ~= "number" then return nil end
	if ms < 1000 then return math.floor(ms) .. "ms" end
	if ms < 60000 then return string.format("%.1fs", ms / 1000):gsub("%.0s$", "s") end
	local seconds = math.floor(ms / 1000)
	return string.format("%dm %02ds", math.floor(seconds / 60), seconds % 60)
end

function M.is_interaction(name)
	return name == "spawn" or name == "spawn_control" or name == "spawn_event"
end

local function snapshot(output, execution)
	local details = type(output.details) == "table" and output.details or {}
	local args = type(output.args) == "table" and output.args or {}
	local recorded = type(details.action) == "string"
	local fallback = not recorded and (execution == "running" or execution == "interrupted" or output.is_error)
	local action = recorded and details.action or fallback and (output.name == "spawn" and "spawn" or args.action) or nil
	local runs = type(details.runs) == "table" and details.runs or {}
	if #runs == 0 then
		if action == "spawn" then
			runs = { args }
		elseif fallback and type(args.ids) == "table" and #args.ids > 0 then
			runs = {}
			for _, id in ipairs(args.ids) do table.insert(runs, { runId = id }) end
		elseif fallback and type(args.id) == "string" then
			runs = { { runId = args.id } }
		end
	end
	return action, runs, duration(details.waitedMs), args, recorded
end

function M.failed(output)
	if output.is_error then return true end
	local _, runs = snapshot(output)
	for _, run in ipairs(runs) do
		if run.outcome == "failed" or run.integration == "failed" or run.integration == "needs_parent" then return true end
	end
	return false
end

-- Running calls have no recorded action yet; their arguments name it.
function M.inspection(output)
	local details = type(output.details) == "table" and output.details or {}
	local args = type(output.args) == "table" and output.args or {}
	return inspections[details.action or args.action] ~= nil
end

function M.summary(output, execution)
	local action, runs, waited, args, recorded = snapshot(output, execution)
	local run = runs[1] or {}
	local target = #runs > 1 and (#runs .. " subagents") or (#runs == 1 and messages.subagent_label(run) or "subagents")
	local failed = M.failed(output)
	if execution == "interrupted" then return "Subagent interaction · interrupted" end
	if execution == "running" then
		if action == "join" or action == "join_all" then return "Waiting on " .. target .. "…" end
		-- A foreground spawn blocks until the worker returns.
		if action == "spawn" then return (args.mode == "foreground" and "Running " or "Starting ") .. target .. "…" end
		return "Subagent control · running"
	end
	if action == "spawn" then
		local result = outcome(run)
		local summary = waited and ("ran " .. waited .. " → " .. (result or (failed and "failed" or "returned")))
			or (run.outcome == "failed" and "failed to start") or (run.outcome ~= "running" and result)
			or (failed and "failed to start" or "started")
		return target .. " · " .. summary
	elseif not recorded and output.is_error and type(action) == "string" then
		local label = ({ join_all = "Join", followup = "Follow-up" })[action] or action:gsub("^%l", string.upper)
		return label .. (#runs > 0 and (" for " .. target) or "") .. " · failed"
	elseif action == "join" or action == "join_all" then
		if #runs == 0 then return failed and "Join failed" or "No subagents to join" end
		local observed = {}
		for _, member in ipairs(runs) do
			local result = outcome(member) or (failed and "failed" or "returned")
			table.insert(observed, #runs == 1 and result or (messages.subagent_label(member) .. ": " .. result))
		end
		return "Waited" .. (waited and (" " .. waited) or "") .. " on " .. target .. " → " .. table.concat(observed, " · ")
	elseif action == "approve" or action == "deny" then
		local permission = type(run.permission) == "table" and run.permission or {}
		local decision = run.outcome == "approved" and "Approved" or run.outcome == "denied" and "Denied"
		if not decision and failed then return "Permission decision failed for " .. target end
		return (decision or (action == "approve" and "Approved" or "Denied")) .. " " .. (permission.tool or "permission")
			.. " for " .. target .. (permission.decidedBy == "user" and " · by you" or "")
	elseif action == "event" then
		if run.outcome == "question" then return target .. " asked a question" end
		if run.outcome == "permission" then
			local context = messages.agent_context(output.text)
			local tool = context and context.payload.tool
			return target .. " requested permission" .. (type(tool) == "string" and (": " .. tool) or "")
		end
		if failed then return target .. " failed" end
		return target .. " reported" .. (outcome(run) and (": " .. outcome(run)) or "")
	elseif action == "stop" then
		local observed, all_stopped = {}, #runs > 0
		for _, member in ipairs(runs) do
			local result = outcome(member) or (failed and "failed" or "returned")
			if member.outcome ~= "stopped" then all_stopped = false end
			if member.outcome == "completed" or member.outcome == "cancelled" or member.outcome == "closed" then
				result = "already " .. result
			end
			table.insert(observed, #runs == 1 and result or (messages.subagent_label(member) .. ": " .. result))
		end
		if all_stopped then return "Stopped " .. target end
		if #runs == 0 then return failed and "Stop failed" or "No subagents to stop" end
		return "Stop " .. target .. (#runs == 1 and " · " or " → ") .. table.concat(observed, " · ")
	elseif verbs[action] then
		local verb = failed and failed_verbs[action] or verbs[action]
		local suffix = action == "accept" and integrations[run.integration] or (failed and "failed" or nil)
		return verb .. " " .. target .. (suffix and (" · " .. suffix) or "")
	elseif action == "models" then
		return inspections.models
	elseif action == "list" then
		return "Listed " .. (#runs == 1 and target or (#runs .. " subagents"))
	elseif inspections[action] then
		return inspections[action] .. " · " .. target
	end
	local label = #runs > 0 and target or "Subagent interaction"
	return label .. (failed and " · failed" or "")
end

local function add(lines, heading, text)
	if type(text) ~= "string" or text == "" then return end
	if heading then vim.list_extend(lines, { "**" .. heading .. "**", "" }) end
	vim.list_extend(lines, vim.split(text, "\n", { plain = true }))
	table.insert(lines, "")
end

local function permission_text(lines, request)
	local kind = type(request.permission) == "table" and request.permission.kind or request.kind
	add(lines, "Permission request", (request.tool or "Permission") .. (type(kind) == "string" and (" · " .. kind) or ""))
	local preview = type(request.preview) == "table" and request.preview.text or request.preview
	add(lines, nil, preview)
end

local function add_result(lines, payload)
	if type(payload.report) == "string" or type(payload.output) == "string" then
		local text = type(payload.report) == "string" and payload.report or payload.output
		local nested = messages.agent_context(text)
		if nested then add_result(lines, nested.payload)
		else add(lines, "Result", text) end
	elseif type(payload.report) == "table" then
		add(lines, "Report", messages.agent_payload_text(payload))
	elseif type(payload.question) == "string" then
		add(lines, "Question", payload.question)
	elseif payload.event == "permission" then
		permission_text(lines, payload)
	else
		for _, request in ipairs(payload.pendingQuestions or {}) do add(lines, "Question", request.question) end
		for _, request in ipairs(payload.pendingPermissions or {}) do permission_text(lines, request) end
		add(lines, nil, messages.agent_payload_text(payload))
	end
end

local function integration_text(text, after)
	local tail = text:sub(after)
	return vim.trim(tail:match("^(.-)\n\nArtifacts:\n") or tail)
end

local function detail(output, execution, action, runs, waited, args)
	local lines = { "# " .. M.summary(output, execution), "" }
	local text = output.text or ""
	local payloads, payloads_by_id, after_first = {}, {}
	if action ~= "diff" and action ~= "models" then
		for envelope, after in messages.agent_contexts(text) do
			after_first = after_first or after
			table.insert(payloads, envelope.payload)
			if type(envelope.sender.id) == "string" then payloads_by_id[envelope.sender.id] = envelope.payload end
		end
	end
	local first = payloads[1]
	if waited then add(lines, "Waited", waited) end
	for _, run in ipairs(runs) do
		local title, label = messages.subagent_title(run), messages.subagent_label(run)
		if #runs > 1 then vim.list_extend(lines, { "## " .. title, "" }) end
		-- The label already names the agent, or the role when there is no agent.
		local role = type(run.agent) == "string" and run.agent ~= "" and type(run.role) == "string"
			and run.role ~= "" and run.role ~= run.agent and run.role
		add(lines, nil, label .. (role and (" · Role: " .. role) or ""))
		if action == "spawn" then
			local model = type(run.model) == "table" and run.model or nil
			local model_name = model and type(model.provider) == "string" and type(model.id) == "string"
				and (model.provider .. "/" .. model.id .. (model.confirmed and "" or " (requested)"))
			add(lines, "Model", model_name or args.model)
			add(lines, "Access mode", args.accessMode or "profile default (readonly if unspecified)")
			add(lines, "Lifetime", args.lifetime or "bounded")
			add(lines, "Assignment", args.prompt)
		elseif action == "followup" then
			add(lines, "Assignment", args.message)
		elseif action == "reply" then
			add(lines, "Question", run.question)
			add(lines, "Answer", first and first.text or args.message)
		elseif action == "approve" or action == "deny" then
			if type(run.permission) == "table" then
				permission_text(lines, run.permission)
				add(lines, "Decision", (outcome(run) or action) .. " · by " .. (run.permission.decidedBy == "user" and "you" or "the orchestrator"))
			end
		elseif action == "accept" then
			add(lines, "Integration", integrations[run.integration])
			if after_first then add(lines, nil, integration_text(text, after_first)) end
		end
		if waited or not action or action == "spawn" or action == "join" or action == "join_all" or action == "event" then
			local payload = payloads_by_id[run.runId or run.id] or (#runs == 1 and first)
			if payload then add_result(lines, payload) end
		end
		add(lines, "Error", run.error)
	end
	if first and (inspections[action] or not action and #runs == 0) then
		for _, payload in ipairs(payloads) do add_result(lines, payload) end
		if action == "report" then
			add(lines, nil, integration_text(text, after_first))
		elseif action == "status" or action == "list" then
			-- Skip the model-facing instructions before each pending-request envelope.
			for _, block in ipairs(vim.split(text, "\r?\n\r?\n")) do
				if vim.startswith(block, "- id: ") then add(lines, nil, block) end
			end
		end
	elseif action == "stop" then
		-- The summary has the recorded stop outcome; keep only the status text here.
		add(lines, nil, (text:gsub("^Stopped ", ""):gsub("\nStopped ", "\n")))
	elseif not first and (not action or inspections[action] or M.failed(output) or execution == "interrupted" or #runs == 0) then
		add(lines, nil, text)
	end
	return lines
end

function M.open_float(ctx, output, execution)
	local action, runs, waited, args = snapshot(output, execution)
	local lines = detail(output, execution, action, runs, waited, args)
	local targets = vim.tbl_filter(function(run)
		local id = run.runId or run.id
		return type(id) == "string" and id ~= ""
	end, runs)
	local resource = ctx.resources
	local can_open = resource and resource.pick_spawn and #targets > 0
	local width = math.max(1, math.min(100, math.floor(vim.o.columns * 0.85), vim.o.columns - 4))
	local height = math.max(1, math.min(#lines, math.floor(vim.o.lines * 0.8), vim.o.lines - 4))
	local buf = buffers.create_scratch({ filetype = "markdown", lines = lines })
	if resource then resource.qualify(buf, "subagent-interaction") end
	local markdown = require("pi-integration.markdown-render")
	markdown.prepare_buffer(buf)
	local win = vim.api.nvim_open_win(buf, true, {
		relative = "editor", width = width, height = height, style = "minimal", border = "rounded",
		row = math.floor((vim.o.lines - height) / 2), col = math.floor((vim.o.columns - width) / 2),
		title = " " .. (#runs == 1 and messages.subagent_title(runs[1]) or "Subagent interaction") .. " ", title_pos = "left",
		footer = can_open and " s open subagent | q close " or " q close ",
	})
	vim.wo[win].wrap, vim.wo[win].linebreak, vim.wo[win].breakindent = true, true, true
	markdown.render(buf, win, {})
	local function close() floats.close_window(win) end
	floats.close_on_win_leave(buf, close, { win = win, parent = ctx.window.parent })
	vim.keymap.set("n", "q", close, { buffer = buf, silent = true, desc = "Close subagent interaction" })
	vim.keymap.set("n", "<Esc>", close, { buffer = buf, silent = true, desc = "Close subagent interaction" })
	if can_open then
		vim.keymap.set("n", "s", function()
			close()
			local function open(run) if run then resource.pick_spawn(run.runId or run.id) end end
			if #targets == 1 then open(targets[1]); return end
			vim.ui.select(targets, { prompt = "Open subagent", format_item = messages.subagent_label,
				preview_text = messages.subagent_title, preview_filetype = "markdown" }, open)
		end, { buffer = buf, silent = true, desc = "Open subagent" })
	end
	return true
end

return M
