local hosts = require("pi-integration.service-hosts")
local mux = require("pi-integration.mux")
local M = {}
function M.start_overview()
	hosts.start()
	if mux.available() then return mux.start_overview() end
	return true
end
function M.last_focused(entries)
	local latest
	for _, entry in ipairs(entries) do
		if entry.last_focused_at and entry.last_focused_at > 0 and (not latest or entry.last_focused_at > latest.last_focused_at) then latest = entry end
	end
	return latest
end
return M
