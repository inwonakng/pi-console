-- Shared by the compact overview and multiplexer window titles.
-- Colors use Catppuccin Frappe with a dedicated new-thread accent.
local M = { animation_interval_ms = 500, subagent_icon = "󰇥" }
M.job_icon, M.unconfirmed_job_icon = "\u{F018D}", "\u{F02A0}"
-- Running background jobs, then jobs that may still be running.
function M.job_counts(running, unconfirmed)
	local parts = {}
	running, unconfirmed = tonumber(running) or 0, tonumber(unconfirmed) or 0
	if running > 0 then table.insert(parts, M.job_icon .. " " .. running) end
	if unconfirmed > 0 then table.insert(parts, M.unconfirmed_job_icon .. " " .. unconfirmed) end
	return parts
end
-- Material bookmark pair: same grid, so toggling a pin keeps the column width.
M.pinned_icon, M.unpinned_icon = "\u{F00C0}", "\u{F00C3}"
function M.pin(pinned)
	if pinned then return M.pinned_icon, "UbipiPinned" end
	return M.unpinned_icon, "UbipiUnpinned"
end
-- Material bell pair shown under the bookmark; anything but on reads as off.
function M.notification(status)
	if status == "notify on" then return "\u{F009E}", "UbipiNotifyOn" end
	return "\u{F009B}", "UbipiNotifyOff"
end
-- Leading cell of a thread's second line: the bell sits under the bookmark.
function M.notification_lead(entry)
	if not entry.thread_id then return "     ", nil end
	local icon, hl = M.notification(entry.notification_status)
	return " " .. icon .. "   ", hl, #icon
end
-- The thread footer uses these same frames at its faster local cadence.
M.working_frames = { "⠖", "⠲", "⢒", "⢰", "⣰", "⣠", "⣄", "⣆" }
local loading_frames = { "󰞌", "󰔟", "󰚭" }
local colors = {
	blue = "#8caaee",
	yellow = "#e5c890",
	green = "#a6d189",
	mauve = "#ca9ee6",
	muted = "#737994",
	red = "#e78284",
	apricot = "#FFAB5C",
	teal = "#81c8be",
}
-- `static` replaces an animation where a tab label cannot animate (Rex).
local styles = {
	Done = { icon = "✓", color = colors.green, bold = true },
	Working = { frames = M.working_frames, static = "󰒓", color = colors.blue },
	Busy = { frames = M.working_frames, static = "󱌣", color = colors.teal },
	Waiting = { icon = "", color = colors.yellow },
	Question = { icon = "󰘥", color = colors.yellow },
	Compacting = { icon = "󰘕", color = colors.mauve },
	Loading = { frames = loading_frames, static = "󰔟", color = colors.blue },
	Idle = { icon = "󰽥", color = colors.muted },
	Unstarted = { icon = "", color = colors.apricot },
	Error = { icon = "", color = colors.red },
	Stopped = { icon = "■", color = colors.muted },
	Unknown = { icon = "?", color = colors.muted },
	Stopping = { icon = "", color = colors.muted },
}
styles.Retrying = styles.Working
styles.Starting = styles.Loading
for _, status in ipairs({ "Connecting", "Reconnecting", "checking", "attaching", "restoring" }) do
	styles[status] = styles.Loading
end
styles.Unattached = styles.Idle
styles.Unresponsive = styles.Unknown
styles.Disconnected = styles.Unknown

-- Tabs know which kind of request a waiting thread has; thread lists do not.
function M.tab_status(status, waiting_kind)
	if status == "Waiting" and waiting_kind == "question" then return "Question" end
	return status
end

-- One glyph for labels that cannot animate.
function M.static_icon(status)
	local style = styles[status] or styles.Unknown
	return style.static or style.icon
end

function M.is_static_icon(icon)
	for status in pairs(styles) do
		if M.static_icon(status) == icon then return true end
	end
	return false
end

function M.get(status)
	local style = styles[status] or styles.Unknown
	if style.frames then
		-- Use subsecond monotonic time so the sidebar and tab renderer can
		-- advance frames at the shared refresh interval without another timer.
		local tick = math.floor(vim.uv.hrtime() / (M.animation_interval_ms * 1000000))
		return { icon = style.frames[(tick % #style.frames) + 1], color = style.color }
	end
	return style
end

local function tab_icon(icon)
	return icon .. string.rep(" ", math.max(0, 2 - vim.fn.strdisplaywidth(icon)))
end

function M.tab_name(status, stable)
	local style = styles[status] or styles.Unknown
	return tab_icon(stable and style.frames and style.frames[1] or M.get(status).icon)
end

function M.tmux_animation(status)
	local style = styles[status] or styles.Unknown
	if not style.frames then return nil end
	local frames = vim.tbl_map(tab_icon, style.frames)
	return "#{A/" .. (M.animation_interval_ms / 100) .. ":" .. table.concat(frames, ",") .. "}"
end

function M.highlight(status)
	local style = M.get(status)
	local name = "UbipiThreadStatus" .. style.color:sub(2) .. (style.bold and "Bold" or "")
	vim.api.nvim_set_hl(0, name, { fg = style.color, bold = style.bold == true })
	return name
end

return M
