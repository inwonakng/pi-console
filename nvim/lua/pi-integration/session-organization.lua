-- Display order only; each host owns group names and membership.
local store = require("pi-integration.frontend-store")
local M = {}
local initial = { groups = {}, sessions = vim.empty_dict() }

local function ordered(saved, current)
	local result, seen = {}, {}
	for _, keys in ipairs({ saved or {}, current }) do
		for _, id in ipairs(keys) do
			if not seen[id] then seen[id] = true; table.insert(result, id) end
		end
	end
	return result
end

function M.sections(entries, groups)
	local ok, state = pcall(store.load, "group-layout", initial)
	if not ok then return nil, tostring(state) end
	local by_name = { Ungrouped = {} }
	for name in pairs(groups) do by_name[name] = {} end
	for _, entry in ipairs(entries) do
		local name = entry.group or "Ungrouped"
		by_name[name] = by_name[name] or {}
		table.insert(by_name[name], entry)
	end
	local names = vim.tbl_keys(by_name)
	table.sort(names)
	local sections = {}
	local function append(name, entries)
		-- Hosts send rows by activity; unmoved sessions use creation order, newest last.
		-- Sessions still being created have no timestamp and sort last.
		table.sort(entries, function(a, b)
			local left, right = a.created_at or "~", b.created_at or "~"
			if left ~= right then return left < right end
			return a.id < b.id
		end)
		local ids, by_id = {}, {}
		for _, entry in ipairs(entries) do
			by_id[entry.id] = entry
			table.insert(ids, entry.id)
		end
		local sorted = {}
		for _, id in ipairs(ordered(state.sessions[name], ids)) do
			if by_id[id] then table.insert(sorted, by_id[id]) end
		end
		table.insert(sections, { name = name, entries = sorted })
	end
	for _, name in ipairs(ordered(state.groups, names)) do
		if name ~= "Ungrouped" and by_name[name] then append(name, by_name[name]) end
	end
	append("Ungrouped", by_name.Ungrouped)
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
	if node.kind == "group" and node.id == "Ungrouped" then return nil, "Ungrouped cannot be moved" end
	if node.kind == "session" and not node.entry.session_id then return nil, "Wait for the session to be created before moving it" end
	if node.kind ~= "group" and node.kind ~= "session" then return true end
	return store.update("group-layout", initial, function(state)
		local ids, visible = {}, {}
		if node.kind == "group" then
			for _, section in ipairs(sections) do
				if section.name ~= "Ungrouped" then table.insert(ids, section.name); visible[section.name] = true end
			end
			state.groups = ordered(state.groups, ids)
			move(state.groups, visible, node.id, delta)
		else
			for _, section in ipairs(sections) do
				if section.name == node.group then
					for _, entry in ipairs(section.entries) do
						if entry.session_id then table.insert(ids, entry.id) end
					end
					break
				end
			end
			for _, entry in ipairs(node.neighbors) do
				if entry.session_id then visible[entry.id] = true end
			end
			local order = ordered(state.sessions[node.group], ids)
			move(order, visible, node.entry.id, delta)
			state.sessions[node.group] = order
		end
		return true
	end)
end

function M.rename(from, to, sections)
	return store.update("group-layout", initial, function(state)
		local names, source, destination = {}, {}, {}
		for _, section in ipairs(sections) do
			if section.name ~= "Ungrouped" then table.insert(names, section.name) end
			local ids = section.name == from and source or section.name == to and destination
			if ids then
				for _, entry in ipairs(section.entries) do
					if entry.session_id then table.insert(ids, entry.id) end
				end
			end
		end
		local groups = {}
		for _, name in ipairs(ordered(state.groups, names)) do
			if name ~= to then table.insert(groups, name == from and to or name) end
		end
		state.groups = groups
		state.sessions[to] = ordered(ordered(state.sessions[from], source), ordered(state.sessions[to], destination))
		state.sessions[from] = nil
		return true
	end)
end

return M
