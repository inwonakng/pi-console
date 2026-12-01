local M = {}

local function is_workspace_location(record)
	return record.type == "custom" and record.customType == "pi-workspace-location"
end

local function workspace_label(data)
	local label = type(data.label) == "string" and data.label or ""
	local suffix = type(data.workspaceId) == "string" and data.workspaceId:match("([%x]+)$") or nil
	if suffix and label == "task-" .. suffix then
		return "Task workspace"
	elseif label:match("^subagent%-%x%x%x%x%x%x%x%x$") or suffix and label == "child-" .. suffix then
		return "Subagent workspace"
	elseif label ~= "" and label ~= data.workspaceId then
		return label
	end
	return type(data.workspaceId) == "string" and data.workspaceId ~= "" and "Workspace" or "Origin checkout"
end

local function workspace_after(record, inherited)
	if not is_workspace_location(record) then
		return inherited
	end
	local data = type(record.data) == "table" and record.data or {}
	if type(data.workspaceId) ~= "string" or data.workspaceId == "" then
		return nil
	end
	return {
		id = data.workspaceId,
		label = workspace_label(data),
		cwd = data.cwd,
	}
end

local function boundary_kind(record)
	if record.type == "message" and record.message and record.message.role == "user" then
		return "user"
	elseif record.type == "branch_summary" then
		return "branch_summary"
	elseif record.type == "compaction" then
		return "compaction"
	elseif record.type == "custom_message"
		and record.customType ~= "workspace-continuation"
		and record.display ~= false
	then
		return "custom"
	elseif record.type == "model_change"
		or record.type == "thinking_level_change"
		or record.type == "label"
	then
		return "meta"
	end
	return nil
end

local function group_is_assistant_activity(raw_records)
	for _, raw in ipairs(raw_records) do
		local record = raw.record
		if record.type == "bashExecution" then
			return true
		end
		if record.type == "message" and record.message then
			local role = record.message.role
			if role == "assistant" or role == "toolResult" or role == "bashExecution" then
				return true
			end
		end
	end
	return false
end

local function add_display_node(model, parent, kind, raw_records, checkpoint)
	local records = {}
	for _, raw in ipairs(raw_records) do
		table.insert(records, raw.record)
		checkpoint()
	end
	local first = raw_records[1]
	local last = raw_records[#raw_records]
	local transition
	for _, raw in ipairs(raw_records) do
		if is_workspace_location(raw.record) then
			local data = type(raw.record.data) == "table" and raw.record.data or {}
			transition = {
				id = type(data.workspaceId) == "string" and data.workspaceId or nil,
				label = workspace_label(data),
				cwd = data.cwd,
			}
		end
		checkpoint()
	end
	local node = {
		kind = kind,
		record = first.record,
		records = records,
		start_id = first.record.id,
		target_id = last.record.id,
		workspace = last.workspace,
		transition = transition,
		parent = parent,
		children = {},
	}
	if parent then
		table.insert(parent.children, node)
	else
		table.insert(model.roots, node)
	end
	table.insert(model.nodes, node)
	for _, raw in ipairs(raw_records) do
		model.by_record_id[raw.record.id] = node
		checkpoint()
	end
	return node
end

local function is_cursor(raw)
	return raw.record.type == "custom" and raw.record.customType == "pi-workspace-cursor"
end

local function project_one(model, raw, parent, checkpoint)
	local kind = boundary_kind(raw.record)
	raw.projection_parent = parent
	raw.group_start = raw
	if kind then
		local node = add_display_node(model, parent, kind, { raw }, checkpoint)
		raw.display_node = node
		return raw.children, node
	end

	-- Pi stores a new assistant record after each tool round-trip. Collapse the
	-- non-branching records into one logical turn, but stop at real conversation forks.
	local grouped = { raw }
	local current = raw
	local next_children
	while true do
		local progression = {}
		local cursor_branches = {}
		for _, child in ipairs(current.children) do
			if is_cursor(child) then
				-- Cursors stay hidden, but still stop aggregation from following a
				-- sibling branch and representing that sibling as the active leaf.
				table.insert(cursor_branches, child)
			else
				table.insert(progression, child)
			end
		end
		if is_workspace_location(current.record) then
			next_children = {}
			vim.list_extend(next_children, progression)
			vim.list_extend(next_children, cursor_branches)
			table.sort(next_children, function(left, right)
				return left.order < right.order
			end)
			break
		elseif #cursor_branches == 0 and #progression == 1 and not boundary_kind(progression[1].record) then
			current = progression[1]
			table.insert(grouped, current)
			checkpoint()
		else
			next_children = {}
			vim.list_extend(next_children, progression)
			vim.list_extend(next_children, cursor_branches)
			table.sort(next_children, function(left, right)
				return left.order < right.order
			end)
			break
		end
	end

	for _, member in ipairs(grouped) do
		member.group_start = raw
		checkpoint()
	end
	local next_parent = parent
	if group_is_assistant_activity(grouped) then
		next_parent = add_display_node(model, parent, "assistant", grouped, checkpoint)
	elseif is_workspace_location(current.record) then
		next_parent = add_display_node(model, parent, "location", grouped, checkpoint)
	end
	raw.display_node = next_parent ~= parent and next_parent or nil
	return next_children, next_parent
end

local function project_raw(model, raw, parent, checkpoint)
	local stack = { { raw, parent } }
	while #stack > 0 do
		local item = table.remove(stack)
		local children, next_parent = project_one(model, item[1], item[2], checkpoint)
		for index = #children, 1, -1 do
			stack[#stack + 1] = { children[index], next_parent }
		end
		checkpoint()
	end
end

local function noop() end

function M.build(records, checkpoint)
	checkpoint = checkpoint or noop
	local model = {
		roots = {},
		nodes = {},
		by_record_id = {},
		raw_by_id = {},
		last_id = nil,
	}
	local raw_records = {}
	for index, record in ipairs(records or {}) do
		if record and record.id then
			local raw = { record = record, children = {}, order = index }
			model.raw_by_id[record.id] = raw
			model.last_id = record.id
			table.insert(raw_records, raw)
		end
		checkpoint()
	end

	local raw_roots = {}
	for _, raw in ipairs(raw_records) do
		local parent = raw.record.parentId and model.raw_by_id[raw.record.parentId] or nil
		if parent then
			raw.parent = parent
			table.insert(parent.children, raw)
		else
			table.insert(raw_roots, raw)
		end
		checkpoint()
	end

	local stack = {}
	for index = #raw_roots, 1, -1 do stack[#stack + 1] = raw_roots[index] end
	while #stack > 0 do
		local raw = table.remove(stack)
		raw.workspace = workspace_after(raw.record, raw.parent and raw.parent.workspace)
		for index = #raw.children, 1, -1 do stack[#stack + 1] = raw.children[index] end
		checkpoint()
	end
	for _, root in ipairs(raw_roots) do
		project_raw(model, root, nil, checkpoint)
	end
	return model
end

-- Ordinary turns extend the chronological tail. Reproject only its final group:
-- a tool round-trip can extend that group, while a new user turn starts another.
-- Forks and non-tail changes deliberately fall back to a fresh authoritative build.
function M.append(model, records, checkpoint)
	checkpoint = checkpoint or noop
	if #records == 0 then return model end
	local previous = model.last_id
	if not previous then return nil end
	local seen = {}
	for _, record in ipairs(records) do
		if not record.id or record.parentId ~= previous or model.raw_by_id[record.id] or seen[record.id] then return nil end
		seen[record.id], previous = true, record.id
		checkpoint()
	end
	local last = model.raw_by_id[model.last_id]
	local head = last.group_start
	local old_node = head.display_node
	if model.nodes[#model.nodes] ~= (old_node or head.projection_parent) then return nil end
	if old_node then
		local siblings = old_node.parent and old_node.parent.children or model.roots
		if siblings[#siblings] ~= old_node then return nil end
		table.remove(siblings)
		table.remove(model.nodes)
	end
	local raw = head
	while raw do
		model.by_record_id[raw.record.id] = nil
		raw.display_node = nil
		raw = raw.children[1]
		checkpoint()
	end
	for _, record in ipairs(records) do
		local child = { record = record, parent = last, children = {}, order = last.order + 1 }
		child.workspace = workspace_after(record, last.workspace)
		last.children[1] = child
		model.raw_by_id[record.id] = child
		model.last_id, last = record.id, child
		checkpoint()
	end
	project_raw(model, head, head.projection_parent, checkpoint)
	return model
end

function M.node_for_record(model, id)
	local raw = id and model.raw_by_id[id] or nil
	while raw do
		local node = model.by_record_id[raw.record.id]
		if node then
			return node
		end
		raw = raw.parent
	end
	return nil
end

local function assistant_content_text(message)
	if type(message) ~= "table" then
		return ""
	end
	if type(message.content) == "string" then
		return message.content
	end
	if type(message.content) ~= "table" then
		return ""
	end
	local chunks = {}
	for _, item in ipairs(message.content) do
		if type(item) == "string" then
			table.insert(chunks, item)
		elseif type(item) == "table" and item.type == "text" and type(item.text) == "string" then
			table.insert(chunks, item.text)
		end
	end
	return table.concat(chunks, "")
end

local function tool_names(node)
	local names = {}
	local seen = {}
	local function add(name)
		if type(name) == "string" and name ~= "" and not seen[name] then
			seen[name] = true
			table.insert(names, name)
		end
	end
	for _, record in ipairs(node.records) do
		if record.type == "message" and record.message then
			if record.message.role == "toolResult" then
				add(record.message.toolName)
			end
			if type(record.message.content) == "table" then
				for _, item in ipairs(record.message.content) do
					if type(item) == "table" and (item.type == "toolCall" or item.type == "tool_call") then
						add(item.name or item.toolName or item.tool_name)
					end
				end
			end
		elseif record.type == "bashExecution" then
			add("bash")
		end
	end
	return names
end

local function full_node_text(node, extract_text)
	if node.kind == "assistant" then
		local chunks = {}
		for _, record in ipairs(node.records) do
			if record.type == "message" and record.message and record.message.role == "assistant" then
				local text = assistant_content_text(record.message)
				if text ~= "" then
					table.insert(chunks, text)
				end
			end
		end
		if #chunks > 0 then
			return table.concat(chunks, "\n\n")
		end
		local names = tool_names(node)
		if #names > 0 then
			return "(tool activity: " .. table.concat(names, ", ") .. ")"
		end
		return "(no response text or tool activity)"
	end

	local record = node.record
	if record.type == "message" and record.message then
		return extract_text(record.message) or ""
	elseif record.type == "branch_summary" or record.type == "compaction" then
		return record.summary or record.type
	elseif record.type == "custom_message" then
		return extract_text(record) or record.content or "custom message"
	elseif is_workspace_location(record) then
		local data = type(record.data) == "table" and record.data or {}
		local label = workspace_label(data)
		return label .. (type(data.cwd) == "string" and (" · " .. data.cwd) or "")
	elseif record.type == "model_change" then
		return table.concat(vim.tbl_filter(function(part)
			return part and part ~= ""
		end, { record.provider, record.modelId }), "/")
	elseif record.type == "thinking_level_change" then
		return record.thinkingLevel or "thinking level changed"
	elseif record.type == "label" then
		return record.label or "label cleared"
	end
	return ""
end

local function source_node(node)
	return node.model_node or node
end

function M.node_text(node, extract_text)
	node = source_node(node)
	if node.text == nil then node.text = full_node_text(node, extract_text) end
	return node.text
end

-- Build only enough normalized text for a row, not the entire assistant turn.
-- Full text is cached separately, on demand, for previews and searches.
function M.node_summary(node, extract_text, limit)
	node = source_node(node)
	if node.summary and node.summary_limit >= limit then return node.summary end
	local parts = {}
	if node.kind == "assistant" then
		for _, record in ipairs(node.records) do
			local message = record.type == "message" and record.message
			if message and message.role == "assistant" then
				local content = message.content
				local before = #parts
				if type(content) == "string" and content ~= "" then
					parts[#parts + 1] = content
				elseif type(content) == "table" then
					for _, item in ipairs(content) do
						local text = type(item) == "string" and item or type(item) == "table" and item.type == "text" and item.text
						if type(text) == "string" and text ~= "" then parts[#parts + 1] = text end
					end
				end
				if #parts > before then parts[#parts + 1] = "\n\n" end
			end
		end
	end
	if #parts == 0 then parts[1] = tostring(M.node_text(node, extract_text)) end
	local prefix, length = "", 0
	for _, part in ipairs(parts) do
		local offset = 0
		while length <= limit do
			local chunk = vim.fn.strcharpart(part, offset, math.max(128, limit * 2))
			if chunk == "" then break end
			offset = offset + vim.fn.strchars(chunk)
			prefix = (prefix .. chunk):gsub("%s+", " "):gsub("^%s+", "")
			length = vim.fn.strchars(prefix)
		end
		if length > limit then break end
	end
	node.summary = vim.fn.strcharpart(vim.trim(prefix), 0, limit + 1)
	node.summary_limit = limit
	return node.summary
end

-- Neovim's fuzzy matcher returns character offsets; extmarks need byte offsets.
function M.match_positions(text, query)
	if query == "" or text == "" then return {} end
	local result = vim.fn.matchfuzzypos({ text }, query)
	local positions = {}
	for _, char in ipairs(result[2][1] or {}) do
		table.insert(positions, vim.fn.byteidx(text, char))
	end
	table.sort(positions)
	return positions
end

function M.node_title(node)
	if node.kind == "user" then
		return "User"
	elseif node.kind == "assistant" then
		for index = #node.records, 1, -1 do
			local record = node.records[index]
			if record.type == "message" and record.message and record.message.role == "assistant" then
				return record.message.stopReason == "aborted" and "Assistant (interrupted)" or "Assistant"
			end
		end
		return "Assistant"
	elseif node.kind == "branch_summary" then
		return "Branch summary"
	elseif node.kind == "compaction" then
		return "Compaction"
	elseif node.kind == "custom" then
		if node.record.customType == "pi-handoff-request" then return "Handoff request" end
		if node.record.customType == "pi-handoff" then return "Handoff" end
		return "Custom"
	elseif node.kind == "location" then
		return "→ Workspace"
	elseif node.kind == "meta" then
		local record = node.record
		if record.type == "model_change" then
			return "Model"
		elseif record.type == "thinking_level_change" then
			return "Thinking"
		elseif record.type == "label" then
			return "Label"
		end
	end
	return "Entry"
end

function M.node_visible(node, mode)
	mode = mode or "default"
	if mode == "user-only" then
		return node.kind == "user"
	end
	if node.kind == "meta" then
		return mode == "all"
	end
	return true
end

return M
