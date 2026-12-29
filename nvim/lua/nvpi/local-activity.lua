-- Window-local activity: connecting, user-visible reads, and local computation.
-- Session-changing operations come from the server as the Busy status instead.
-- Entries become visible after a short delay so fast reads do not flicker.
local M = { delay_ms = 100 }
local entries, sequence, listeners = {}, 0, {}

local function notify()
	for _, listener in ipairs(listeners) do listener() end
end

-- Call when visible local activity may have changed.
function M.on_change(listener)
	table.insert(listeners, listener)
end

-- Set or clear (label = nil) state-derived activity under a stable key.
function M.set(key, label)
	local entry = entries[key]
	if label == nil then
		if not entry then return end
		entries[key] = nil
		if entry.visible then notify() end
		return
	end
	if entry then
		if entry.label ~= label then
			entry.label = label
			if entry.visible then notify() end
		end
		return
	end
	sequence = sequence + 1
	entry = { label = label, order = sequence }
	entries[key] = entry
	vim.defer_fn(function()
		if entries[key] ~= entry then return end
		entry.visible = true
		notify()
	end, M.delay_ms)
end

-- Register one operation; the returned function ends it and is safe to call twice.
function M.begin(label)
	local key = {}
	M.set(key, label)
	return function() M.set(key, nil) end
end

-- Label of the oldest visible activity, or nil.
function M.current()
	local oldest
	for _, entry in pairs(entries) do
		if entry.visible and (not oldest or entry.order < oldest.order) then oldest = entry end
	end
	return oldest and oldest.label
end

-- Statuses that local activity may replace; anything active on the server wins.
local replaceable = { Idle = true, Done = true, Unstarted = true }

-- The one status shown by both the footer and the tmux/overview icon.
function M.display_status(status)
	if (status == nil or replaceable[status]) and M.current() then return "Loading" end
	return status
end

return M
