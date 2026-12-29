local M = {}

function M.parse_timestamp(text)
	if type(text) ~= "string" then return nil end
	local utc, fraction = text:match("^(%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d)(.*)Z$")
	if not utc or (fraction ~= "" and not fraction:match("^%.%d+$")) then return nil end

	local seconds = vim.fn.strptime("%Y-%m-%dT%H:%M:%S%z", utc .. "+0000")
	if seconds == 0 and utc ~= "1970-01-01T00:00:00" then return nil end
	return seconds + (tonumber(fraction) or 0)
end

function M.format_timestamp(timestamp)
	local text = tostring(timestamp)
	local seconds = M.parse_timestamp(text)
	return seconds and os.date("%Y-%m-%d %H:%M:%S %z", math.floor(seconds)) or text
end

return M
