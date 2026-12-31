local M = {}

local ubipi_skills = require("ubipi.skills")
local ubipi_tool_output = require("ubipi.tool-output")
local ubipi_thinking_output = require("ubipi.thinking-output")
local message_utils = require("ubipi.utils.message")
local time_utils = require("ubipi.utils.time")
local activity = require("ubipi.activity")
local html_preview = require("ubipi.html-preview")

local function message_role_title(message, state)
	local role = message.role or message.type or "message"
	-- Each transcript is written from its own agent's view: Assistant is this
	-- thread's agent, and incoming messages name only their sender.
	if role == "custom" and message.customType == "team_message" and type(message.details) == "table" then
		return require("ubipi.team").label(message.details.from, state and state.members)
	end
	if role == "custom" and message.customType == "project_message" and type(message.details) == "table" then
		return message_utils.project_message_label(message.details)
	end
	if role == "custom" and message.customType == "ubipi-handoff" then return "Handoff" end
	if role == "custom" and message.customType == "ubipi-handoff-request" then return "Handoff request" end
	local context = role == "custom" and message_utils.agent_context(message_utils.extract_text(message)) or nil
	local sender = context and context.sender
	if role == "custom" and type(sender) == "table" and sender.kind == "subagent" then
		return require("ubipi.team").label(sender.id, state and state.members)
	end
	if role == "custom" and type(sender) == "table" and sender.kind == "parent" then
		return message_utils.agent_label(sender)
	end
	if role == "toolResult" then
		return "Tool"
	end
	if role == "user" or role == "You" then
		return "User"
	end
	return role:gsub("^%l", string.upper)
end

local function remove_trailing_blank(lines)
	while lines[#lines] and lines[#lines]:match("^%s*$") do
		table.remove(lines)
	end
end

local function add_message_separator(lines, has_body)
	if has_body then
		-- Activity rows and some message texts already end with a blank line.
		remove_trailing_blank(lines)
		vim.list_extend(lines, { "", "---", "" })
	else
		table.insert(lines, "")
	end
end

local function is_trace_like(kind)
	return kind == "tool" or kind == "thinking" or kind == "skill"
end

local function ensure_trace_gap(lines, previous_kind)
	remove_trailing_blank(lines)
	if not is_trace_like(previous_kind) then
		table.insert(lines, "")
	end
end

local function format_integer(value)
	local number = tonumber(value)
	if not number then
		return nil
	end
	local text = tostring(math.floor(number))
	local result = text:reverse():gsub("(%d%d%d)", "%1,"):reverse():gsub("^,", "")
	return result
end

local function append_compaction_summary(lines, items, message, has_body)
	add_message_separator(lines, has_body)
	local marker_line = #lines + 1
	local parts = { "󰗨 Thread compacted here" }
	local tokens = format_integer(message.tokensBefore)
	if tokens then
		table.insert(parts, tokens .. " tokens before")
	end
	if type(message.firstKeptEntryId) == "string" and message.firstKeptEntryId ~= "" then
		table.insert(parts, "kept from " .. message.firstKeptEntryId)
	end
	if type(message.timestamp) == "string" and message.timestamp ~= "" then
		table.insert(parts, time_utils.format_timestamp(message.timestamp))
	end
	table.insert(lines, "> " .. table.concat(parts, " · "))
	table.insert(items, {
		kind = "compaction",
		start_line = marker_line,
		end_line = marker_line,
		summary = message.summary,
	})
	return true, "compaction"
end

local function has_tool_item(state, tool_call_id)
	local output_id = tool_call_id and state.live_tool_output_by_call[tool_call_id]
	return output_id and state.tool_items_by_output[output_id] ~= nil
end

local function line_writer(lines)
	return function(line, text) lines[line] = text end
end

local function write_tool_output(ctx, lines, items, output_id)
	return activity.write_tool(ctx.state, items, output_id, #lines + 1, line_writer(lines))
end

local function render_tool_summary(ctx, lines, items, message, ensure_assistant_block)
	local name = message.toolName or "tool"
	if not ctx.state.show_nested_tools and ubipi_tool_output.is_codemode_child(ctx.state, message) then return false end
	local text = message_utils.extract_text(message) or ""
	local tool_call_id = message_utils.tool_call_id(message)
	if ensure_assistant_block and not has_tool_item(ctx.state, tool_call_id) then ensure_assistant_block() end
	local output_id = ubipi_tool_output.store_or_update_live(
		ctx.state, name, tool_call_id, text, nil, message.details,
		ubipi_tool_output.display_for_result(ctx.state, message), message.isError
	)
	local added = write_tool_output(ctx, lines, items, output_id)
	if added then
		table.insert(lines, "")
	end
	return added
end

local function append_thinking_summary(ctx, lines, items, text, key, streaming)
	if type(text) ~= "string" or text == "" then
		return false
	end
	local output_id = ubipi_thinking_output.store(ctx.state, text)
	local child = { kind = "thinking", output_id = output_id, key = key or ("thinking:" .. output_id),
		streaming = streaming or nil }
	local summary = ubipi_thinking_output.summary_lines(ctx.state, output_id, streaming)[1]
	activity.append(items, child, summary, #lines + 1, line_writer(lines))
	table.insert(lines, "")
	return true
end

-- The caller must have an assistant block open.
local function append_skill_load_summaries(ctx, lines, items, loads, previous_kind, options)
	if type(loads) ~= "table" or #loads == 0 then
		return false
	end
	options = options or {}
	-- A new trace-only turn already has a blank line after its heading.
	if not options.current_message_started then
		ensure_trace_gap(lines, previous_kind)
	end
	for _, load in ipairs(loads) do
		local output_id = ubipi_skills.store_load(ctx.state, load)
		local child = { kind = "skill", output_id = output_id, key = load.tool_call_id or ("skill:" .. output_id) }
		activity.append(items, child, ubipi_skills.summary_lines(ctx.state, output_id)[1], #lines + 1,
			line_writer(lines))
	end
	table.insert(lines, "")
	return true
end

function M.append_text_message(lines, message, text, has_body, state)
	if message.role == "custom" and message.customType == "ubipi-handoff" then
		local details = type(message.details) == "table" and message.details or {}
		if type(details.sourceSessionId) == "string" and details.sourceSessionId:match("^[%x%-]+$") then
			text = "Source thread: `" .. details.sourceSessionId .. "`\n\n" .. text
		end
		if type(details.instructions) == "string" and vim.trim(details.instructions) ~= "" then
			local quoted = vim.split(details.instructions, "\n", { plain = true })
			for i, line in ipairs(quoted) do quoted[i] = "> " .. line end
			text = text .. "\n\n**Handoff instructions**\n\n" .. table.concat(quoted, "\n")
		end
	elseif (message.customType == "team_message" or message.customType == "project_message") and type(message.details) == "table" then
		text = message.details.text or text
	elseif message.customType == "spawn_assignment" then
		-- Show the task itself; the standard subagent instructions are context for the model.
		local details = type(message.details) == "table" and message.details or {}
		local context = message_utils.agent_context(text)
		local assignment = context and message_utils.agent_payload_text(context.payload) or text
		text = type(details.task) == "string" and details.task or assignment:match("\n## Task\n\n(.*)$") or assignment
	elseif message.role == "custom" then
		local context = message_utils.agent_context(text)
		if context then text = message_utils.agent_payload_text(context.payload) or text end
	end
	local text_lines = vim.split(text, "\n", { plain = true })
	add_message_separator(lines, has_body)
	table.insert(lines, "## " .. message_role_title(message, state))
	local header_line = #lines
	table.insert(lines, "")
	vim.list_extend(lines, text_lines)
	return header_line
end

function M.append_error(lines, text, has_body, title)
	M.append_text_message(lines, { role = title or "Error" }, tostring(text or ""), has_body)
end

local function append_assistant_blocks(ctx, lines, items, previews, message, has_body, options)
	options = options or {}
	local content = message.content
	if type(content) ~= "table" then
		content = { { type = "text", text = message_utils.extract_text(message) or "" } }
	end

	local started = false
	local appended = false
	local pending_text = {}
	local last_rendered_kind = nil

	local function ensure_assistant_message()
		if started then
			return
		end
		if options.continue_trace then
			started = true
			return
		end
		add_message_separator(lines, has_body)
		table.insert(lines, "## " .. message_role_title(message, ctx.state))
		table.insert(lines, "")
		started = true
	end

	local function ensure_inline_gap(kind)
		local previous_kind = last_rendered_kind
		if not previous_kind and not appended and options.continue_trace then
			previous_kind = options.previous_kind
		end
		if is_trace_like(kind) and previous_kind then
			ensure_trace_gap(lines, previous_kind)
		elseif previous_kind and lines[#lines] ~= "" then
			table.insert(lines, "")
		end
	end

	local function flush_text()
		local text = table.concat(pending_text, "")
		pending_text = {}
		if text == "" then
			return
		end
		ensure_assistant_message()
		ensure_inline_gap("message")
		local text_lines = vim.split(text, "\n", { plain = true })
		if ctx.transcript.html_previews ~= false and not message.syntheticSummary then
			text_lines = html_preview.collect(text, text_lines, #lines, previews)
		end
		vim.list_extend(lines, text_lines)
		appended = true
		last_rendered_kind = "message"
	end

	for index, item in ipairs(content) do
		if type(item) == "string" then
			table.insert(pending_text, item)
		elseif type(item) == "table" then
			if item.type == "thinking" then
				flush_text()
				local thinking = item.thinking or item.text or ""
				if thinking ~= "" then
					ensure_assistant_message()
					ensure_inline_gap("thinking")
					-- Only the last block of a streaming partial message is still being written.
					local key = message.timestamp and ("thinking:" .. tostring(message.timestamp) .. ":" .. index)
					if append_thinking_summary(ctx, lines, items, thinking, key, message.streaming and index == #content) then
						appended = true
						last_rendered_kind = "thinking"
					end
				end
			elseif item.type == "text" or item.text then
				table.insert(pending_text, item.text or item.content or item.delta or "")
			end
		end
	end
	flush_text()
	return appended, last_rendered_kind
end

local function with_tool_executions(messages, tools)
	if not tools or #tools == 0 then return messages or {} end
	local calls, results, by_id, at_message, anchors, starts = {}, {}, {}, {}, {}, {}
	local call_positions, result_positions = {}, {}
	for index, message in ipairs(messages or {}) do
		if message.messageKey then
			if anchors[message.messageKey] ~= nil then anchors[message.messageKey] = false
			else anchors[message.messageKey] = index end
		end
		if message.role == "assistant" and type(message.content) == "table" then
			for _, block in ipairs(message.content) do
				if type(block) == "table" and (block.type == "toolCall" or block.type == "tool_call") then
					local id = message_utils.tool_call_id(block)
					if id then
						calls[id] = index
						call_positions[id] = call_positions[id] or {}
						table.insert(call_positions[id], index)
					end
				end
			end
		elseif message.role == "toolResult" and message.toolCallId then
			results[message.toolCallId] = index
			result_positions[message.toolCallId] = result_positions[message.toolCallId] or {}
			table.insert(result_positions[message.toolCallId], index)
		end
	end
	for _, tool in ipairs(tools) do by_id[tool.toolCallId] = tool end
	for _, tool in ipairs(tools) do
		local root, seen = tool, {}
		while root and root.parentToolCallId do
			local parent = root.parentToolCallId
			if seen[parent] then root = nil; break end
			seen[parent] = true
			root = by_id[parent] or { toolCallId = parent }
		end
		local id = root and root.toolCallId
		local key = tool.messageKey or (root and root.messageKey)
		local at = key and anchors[key] or (not key and id and (calls[id] or results[id]))
		local result_at, call_at = results[tool.toolCallId], calls[tool.toolCallId] or (id and calls[id])
		local has_result = result_at and (not call_at or result_at > call_at)
		local matched_result = has_result and result_at
		if key and at then
			-- Old nested records can outlive a reused parent ID. Attach them only
			-- to their observed owner, and look for results in that occurrence.
			local boundary = #messages + 1
			for _, position in ipairs(call_positions[id] or {}) do
				if position > at then boundary = position; break end
			end
			has_result, matched_result = false, nil
			for _, position in ipairs(result_positions[tool.toolCallId] or {}) do
				if position > at and position < boundary then
					has_result, matched_result = true, position
					break
				end
			end
		end
		if at and matched_result then starts[matched_result] = tool.startedAt end
		if at and not has_result and (tool.state ~= "completed" or tool.result) then
			at_message[at] = at_message[at] or {}
			table.insert(at_message[at], tool)
		end
	end
	local visible = {}
	for index, message in ipairs(messages or {}) do
		if starts[index] then message = vim.tbl_extend("force", message, { startedAt = starts[index] }) end
		table.insert(visible, message)
		-- Nested calls have no standalone history message. Keep their live records
		-- beside the root call, and omit records whose history anchor is gone.
		for _, tool in ipairs(at_message[index] or {}) do
			table.insert(visible, vim.tbl_extend("force", tool, { role = "tool_execution_start" }))
			if tool.result then
				table.insert(visible, vim.tbl_extend("force", tool, { role = "tool_execution_end" }))
			elseif tool.partialResult then
				table.insert(visible, vim.tbl_extend("force", tool, { role = "tool_execution_update" }))
			end
		end
	end
	return visible
end

-- RPC call IDs identify live executions, but providers may reuse them in later
-- turns. Give each historical occurrence its own rendering key, including its
-- nested execution records, so later results cannot update an earlier row.
local function scope_tool_calls(messages)
	local visible, current, counts, completed = {}, {}, {}, {}
	local function next_key(id)
		counts[id] = (counts[id] or 0) + 1
		current[id] = id .. ":" .. counts[id]
		completed[id] = nil
		return current[id]
	end
	for _, original in ipairs(messages) do
		local message = original
		local role = original.role or original.type or ""
		if role == "assistant" and type(original.content) == "table" then
			for index, block in ipairs(original.content) do
				if type(block) == "table" and (block.type == "toolCall" or block.type == "tool_call") then
					local id = message_utils.tool_call_id(block)
					if id then
						if message == original then
							message = vim.tbl_extend("force", {}, original)
							message.content = vim.list_slice(original.content)
						end
						message.content[index] = vim.tbl_extend("force", {}, block, { id = next_key(id) })
					end
				end
			end
		elseif role == "toolResult" or role:match("^tool_execution_") then
			-- Args, result content and details are read-only throughout output rendering.
			message = vim.tbl_extend("force", {}, original)
			local id = message_utils.tool_call_id(message)
			if id then
				if not current[id] or role == "tool_execution_start" and completed[id]
					or role == "toolResult" and completed[id] == "toolResult" then next_key(id) end
				message.id, message.toolCallId = nil, current[id]
				-- Spawn logs contain both execution_end and message_end for a
				-- result. They describe the same occurrence, not another call.
				if role == "toolResult" or role == "tool_execution_end" then completed[id] = role end
			end
			if message.parentToolCallId then message.parentToolCallId = current[message.parentToolCallId] end
		end
		table.insert(visible, message)
	end
	return visible
end

-- Keep this list aligned with the three output modules' reset functions.
-- tool_items_by_output also belongs to the renderer and shares objects with items.
local output_state_fields = {
	"tool_outputs", "next_tool_output_id", "tool_calls", "live_tool_output_by_call",
	"tool_items_by_output",
	"thinking_outputs", "next_thinking_output_id",
	"skill_tool_calls", "skill_outputs", "next_skill_output_id",
}

local function render_dependencies(state)
	local workspace = type(state.workspace) == "table" and state.workspace or {}
	return {
		show_nested_tools = state.show_nested_tools,
		workspace_path = workspace.path,
		workspace_cwd = workspace.cwd,
		todo_status = state.todo_status,
	}
end

local function prefix_matches(checkpoint, visible, prefix_end, metadata, dependencies)
	if not checkpoint or checkpoint.count > prefix_end
		or not vim.deep_equal(checkpoint.metadata, metadata)
		or not vim.deep_equal(checkpoint.dependencies, dependencies) then return false end
	for index = 1, checkpoint.count do
		if not vim.deep_equal(checkpoint.messages[index], visible[index]) then return false end
	end
	return true
end

-- With a cache, this collector owns output resets. Without one, callers retain
-- the existing reset contract. Cache only the prefix before the latest user turn:
-- retry-error suppression cannot cross that boundary. Suffix events may still
-- update earlier tool/skill rows, so restore a fresh, shared object graph.
function M.collect_message_lines(ctx, messages, tools, cache)
	local lines = ctx.transcript.metadata_lines()
	local metadata = cache and vim.deepcopy(lines)
	local dependencies = cache and render_dependencies(ctx.state)
	local items, previews, anchors = {}, {}, {}
	if cache then
		ubipi_tool_output.reset(ctx.state)
		ubipi_thinking_output.reset(ctx.state)
		ubipi_skills.reset(ctx.state)
	end
	ctx.state.tool_items_by_output = {}
	local has_body = false
	local last_rendered_kind = nil
	local assistant_block_open = false
	local visible = scope_tool_calls(with_tool_executions(messages, tools))
	local prefix_end, first_message = 0, 1
	if cache then
		for index, message in ipairs(visible) do
			local role = message.role or message.type
			if role == "user" or role == "You" then prefix_end = index - 1 end
		end
		local checkpoint = cache.checkpoint
		if prefix_matches(checkpoint, visible, prefix_end, metadata, dependencies) then
			local restored = vim.deepcopy({ lines = checkpoint.lines, items = checkpoint.items,
				previews = checkpoint.previews, anchors = checkpoint.anchors, state = checkpoint.state })
			lines, items, previews, anchors = restored.lines, restored.items, restored.previews, restored.anchors
			for _, field in ipairs(output_state_fields) do ctx.state[field] = restored.state[field] end
			has_body = checkpoint.has_body
			last_rendered_kind = checkpoint.last_rendered_kind
			assistant_block_open = checkpoint.assistant_block_open
			first_message = checkpoint.count + 1
		else
			cache.checkpoint = nil
		end
	end

	local write = line_writer(lines)
	local function flush_activities()
		for _, item in ipairs(items) do
			if item.kind == "activity" then activity.flush(ctx.state, item, write) end
		end
	end

	local function record_execution_call(name, id, args, status, parent, started_at)
		local state = ctx.state
		local call = id and state.tool_calls and state.tool_calls[id]
		-- A silent restart can change whether a tool counts as failed.
		if status and (call ~= nil and call.execution_status == "interrupted") ~= (status == "interrupted") then
			local output_id = id and state.live_tool_output_by_call and state.live_tool_output_by_call[id]
			local entry = output_id and state.tool_items_by_output[output_id]
			if entry then activity.flush(state, entry.activity, write) end
		end
		ubipi_tool_output.record_execution_call(state, name, id, args, status, parent, started_at)
	end

	local function ensure_assistant_block()
		if assistant_block_open then
			if last_rendered_kind then
				ensure_trace_gap(lines, last_rendered_kind)
			end
			return false
		end
		add_message_separator(lines, has_body)
		table.insert(lines, "## " .. message_role_title({ role = "assistant" }, ctx.state))
		table.insert(lines, "")
		has_body = true
		assistant_block_open = true
		return true
	end

	local function close_assistant_block()
		assistant_block_open = false
	end

	local superseded_errors, retry_error = {}, nil
	for index, message in ipairs(visible) do
		local role = message.role or message.type
		if role == "assistant" and message.stopReason ~= "aborted"
			and (message.stopReason == "error" or message.errorMessage) then
			-- Keep response content, but only the latest error in a retry sequence.
			if retry_error then superseded_errors[retry_error] = true end
			retry_error = index
		elseif role ~= "agent_end" or not message.willRetry then
			retry_error = nil
		end
	end

	for index = first_message, #visible do
		if cache and prefix_end > 0 and index == prefix_end + 1
			and (not cache.checkpoint or cache.checkpoint.count ~= prefix_end) then
			local prefix, output_state = {}, {}
			for at = 1, prefix_end do prefix[at] = visible[at] end
			for _, field in ipairs(output_state_fields) do output_state[field] = ctx.state[field] end
			-- Copy items and their state lookup together to preserve group/child identity.
			-- Never retain final-render rows: later events can rewrite this prefix.
			flush_activities()
			cache.checkpoint = vim.deepcopy({
				count = prefix_end, metadata = metadata, dependencies = dependencies,
				lines = lines, items = items, previews = previews, anchors = anchors, state = output_state,
				has_body = has_body, last_rendered_kind = last_rendered_kind,
				assistant_block_open = assistant_block_open,
			})
			-- Scoped wrappers and snapshot content are never mutated by the renderer.
			cache.checkpoint.messages = prefix
		end
		local message = visible[index]
		-- Rendering can remove trailing blank lines, so start from the last visible one.
		local first_row = #lines + 1
		while first_row > 1 and lines[first_row - 1]:match("^%s*$") do first_row = first_row - 1 end
		local role = message.role or message.type
		local appended = false
		local rendered_kind = nil
		if role == "tool_execution_end" then
			local result = type(message.result) == "table" and message.result or {}
			message = {
				role = "toolResult",
				toolName = message.toolName,
				toolCallId = message.toolCallId,
				parentToolCallId = message.parentToolCallId,
				startedAt = message.startedAt,
				content = result.content,
				details = result.details,
				isError = message.isError == true or result.isError == true,
			}
			role = "toolResult"
		end
		if message.toolName == "project_board" and not message.isError then
			-- Routine board maintenance is visible on the board itself.
			appended = false
		elseif role == "tool_execution_start" or role == "tool_execution_update" then
			if role == "tool_execution_start" then
				record_execution_call(message.toolName, message.toolCallId, message.args,
					message.state == "interrupted" and "interrupted" or "running", message.parentToolCallId, message.startedAt)
			end
			if not ubipi_skills.tool_result_skill_name(ctx.state, message) then
				local partial = type(message.partialResult) == "table" and message.partialResult or {}
				appended = render_tool_summary(ctx, lines, items, {
					toolName = message.toolName,
					toolCallId = message.toolCallId,
					parentToolCallId = message.parentToolCallId,
					content = partial.content,
					details = partial.details,
				}, ensure_assistant_block)
				rendered_kind = appended and "tool" or nil
			end
		elseif role == "agent_settled" or role == "agent_end" or role == "child_exit" then
			if not message.willRetry then
				for _, output_id in ipairs(ubipi_tool_output.interrupt_executions(ctx.state)) do
					if ctx.state.tool_items_by_output[output_id] then
						write_tool_output(ctx, lines, items, output_id)
					end
				end
			end
		elseif role == "toolResult" then
			local name = message.toolName or "tool"
			local text = message_utils.extract_text(message) or ""
			local tool_call_id = message_utils.tool_call_id(message)
			record_execution_call(name, tool_call_id, nil, "completed", message.parentToolCallId, message.startedAt)
			if ubipi_skills.tool_result_skill_name(ctx.state, message) then
				local output_id = ubipi_skills.apply_tool_result(ctx.state, message, text)
				if output_id then
					activity.update_row(items, "skill", output_id,
						ubipi_skills.summary_lines(ctx.state, output_id)[1], line_writer(lines))
				end
				appended = false
				if message.isError then
					appended = render_tool_summary(ctx, lines, items, message, ensure_assistant_block)
					rendered_kind = appended and "tool" or nil
				end
			else
				appended = render_tool_summary(ctx, lines, items, message, ensure_assistant_block)
				rendered_kind = appended and "tool" or nil
			end
		elseif role == "permission" then
			ensure_assistant_block()
			require("ubipi.permission-output").append(ctx, lines, items, message.permission)
			appended, rendered_kind = true, "tool"
		elseif role == "bashExecution" then
			ensure_assistant_block()
			local output_id = ubipi_tool_output.store(ctx.state, "bash", message.output or "", "text", { fullOutputPath = message.fullOutputPath })
			ctx.state.tool_outputs[output_id].display = { kind = "bash", command = message.command }
			appended = write_tool_output(ctx, lines, items, output_id)
			rendered_kind = appended and "tool" or nil
		elseif role == "compactionSummary" then
			close_assistant_block()
			appended, rendered_kind = append_compaction_summary(lines, items, message, has_body)
		elseif role == "assistant" then
			ubipi_tool_output.record_calls(ctx.state, message)
			local skill_loads = ubipi_skills.collect_loads(ctx.state, message)
			appended, rendered_kind = append_assistant_blocks(ctx, lines, items, previews, message, has_body, {
				continue_trace = assistant_block_open,
				previous_kind = last_rendered_kind,
			})
			if appended then
				assistant_block_open = true
			end
			local skill_loads_start_trace_turn = false
			if #skill_loads > 0 and not assistant_block_open then
				ensure_assistant_block()
				skill_loads_start_trace_turn = true
			end
			local previous_kind = rendered_kind or last_rendered_kind
			if append_skill_load_summaries(ctx, lines, items, skill_loads, previous_kind, {
				current_message_started = skill_loads_start_trace_turn,
			}) then
				assistant_block_open = true
				appended = true
				rendered_kind = "skill"
			end
			if not superseded_errors[index]
				and (message.stopReason == "error" or message.stopReason == "aborted" or message.errorMessage) then
				M.append_error(lines,
					message.errorMessage or (message.stopReason == "aborted" and "Response aborted." or "Model request failed."),
					has_body or appended, message.stopReason == "aborted" and "Aborted" or "Error")
				close_assistant_block()
				appended, rendered_kind = true, "error"
			end
		elseif role == "custom" then
			if message.display == false or message.customType == "project_message" and type(message.details) == "table"
				and message.details.from == "thread" and ctx.state.project and ctx.state.project.role == "coordinator" then
				appended = false
			else
				local text = message_utils.extract_text(message)
				if text and text ~= "" then
					close_assistant_block()
					M.append_text_message(lines, message, text, has_body, ctx.state)
					appended = true
					rendered_kind = "message"
				end
			end
		else
			local text = message_utils.extract_text(message)
			if text and text ~= "" then
				close_assistant_block()
				M.append_text_message(lines, message, text, has_body, ctx.state)
				appended = true
				rendered_kind = "message"
			end
		end
		if appended then
			if message.messageKey and (role == "user" or role == "assistant") then
				while first_row < #lines and lines[first_row]:match("^%s*$") do first_row = first_row + 1 end
				anchors[first_row] = message.messageKey
			end
			has_body = true
			last_rendered_kind = rendered_kind
		end
	end

	if not has_body then
		vim.list_extend(lines, { "", "> " .. ctx.notices.empty_thread })
	end

	flush_activities()
	for _, item in ipairs(items) do
		if item.kind == "activity" then activity.place_running_last(ctx.state, item, lines) end
	end
	ctx.state.transcript_html_previews = previews
	ctx.state.transcript_anchors = anchors
	return lines, items
end

-- Some activity summaries contain embedded newlines. Map assistant preview
-- rows to the physical buffer lines when splitting those summaries.
function M.split_transcript_lines(lines, state)
	local split, offset, index = {}, 0, 1
	local previews = state.transcript_html_previews
	local anchors = state.transcript_anchors
	state.transcript_anchors = {}
	for row, line in ipairs(lines) do
		if anchors[row] then state.transcript_anchors[row + offset] = anchors[row] end
		local preview = previews[index]
		if preview and preview.row == row - 1 then
			preview.row, preview.last = preview.row + offset, preview.last + offset
			index = index + 1
		end
		if line:find("\n", 1, true) then
			local parts = vim.split(line, "\n", { plain = true })
			vim.list_extend(split, parts)
			offset = offset + #parts - 1
		else
			split[#split + 1] = line
		end
	end
	return split
end

return M
