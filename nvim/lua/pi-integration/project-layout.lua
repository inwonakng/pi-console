-- Display order only, keyed by project ID. The hub owns projects; hosts own membership.
local store = require("pi-integration.frontend-store")
local M = {}
-- Section ID of sessions without a project; never a valid project ID.
M.NONE = ""
local initial = { projects = {}, sessions = vim.empty_dict() }

local function ordered(saved, current)
	local result, seen = {}, {}
	for _, keys in ipairs({ saved or {}, current }) do
		for _, id in ipairs(keys) do
			if not seen[id] then seen[id] = true; table.insert(result, id) end
		end
	end
	return result
end

-- `projects` are the hub's rows, in their default order. Sessions of an unknown project count as having none.
function M.sections(entries, projects)
	local ok, state = pcall(store.load, "project-layout", initial)
	if not ok then return nil, tostring(state) end
	local by_id, members, ids = {}, { [M.NONE] = {} }, {}
	for _, project in ipairs(projects) do
		by_id[project.id], members[project.id] = project, {}
		table.insert(ids, project.id)
	end
	for _, entry in ipairs(entries) do table.insert(members[entry.project_id] or members[M.NONE], entry) end
	local sections = {}
	local function append(id, project)
		local rows = members[id]
		-- Hosts send rows by activity; unmoved sessions use creation order, newest last.
		-- Sessions still being created have no timestamp and sort last.
		table.sort(rows, function(a, b)
			local left, right = a.created_at or "~", b.created_at or "~"
			if left ~= right then return left < right end
			return a.id < b.id
		end)
		local keys, by_key = {}, {}
		for _, entry in ipairs(rows) do
			by_key[entry.id] = entry
			table.insert(keys, entry.id)
		end
		local sorted = {}
		for _, key in ipairs(ordered(state.sessions[id], keys)) do
			if by_key[key] then table.insert(sorted, by_key[key]) end
		end
		table.insert(sections, { id = id, name = project and (project.name or id) or "No project", project = project, entries = sorted })
	end
	for _, id in ipairs(ordered(state.projects, ids)) do
		if by_id[id] then append(id, by_id[id]) end
	end
	append(M.NONE)
	return sections
end

local function move(order, visible, selected, delta)
	local positions, keys, index = {}, {}, nil
	for position, id in ipairs(order) do
		if visible[id] then
			table.insert(positions, position)
			table.insert(keys, id)
			if id == selected then index = #keys end
		end
	end
	if not index then return end
	local target = math.max(1, math.min(#keys, index + delta))
	table.insert(keys, target, table.remove(keys, index))
	-- Leave filtered-out entries in their slots.
	for i, position in ipairs(positions) do order[position] = keys[i] end
end

function M.move(node, sections, delta)
	if node.kind == "project" and node.id == M.NONE then return nil, "Sessions without a project stay last" end
	if node.kind == "session" and not node.entry.session_id then return nil, "Wait for the session to be created before moving it" end
	if node.kind ~= "project" and node.kind ~= "session" then return true end
	return store.update("project-layout", initial, function(state)
		local ids, visible = {}, {}
		if node.kind == "project" then
			for _, section in ipairs(sections) do
				if section.id ~= M.NONE then table.insert(ids, section.id); visible[section.id] = true end
			end
			state.projects = ordered(state.projects, ids)
			move(state.projects, visible, node.id, delta)
		else
			for _, section in ipairs(sections) do
				if section.id == node.section then
					for _, entry in ipairs(section.entries) do
						if entry.session_id then table.insert(ids, entry.id) end
					end
					break
				end
			end
			for _, entry in ipairs(node.neighbors) do
				if entry.session_id then visible[entry.id] = true end
			end
			local order = ordered(state.sessions[node.section], ids)
			move(order, visible, node.entry.id, delta)
			state.sessions[node.section] = order
		end
		return true
	end)
end

return M
