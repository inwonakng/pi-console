local buffer = require("ubipi.utils.buffer")
local build_info = require("ubipi.build-info")

local M = {}

local status_ns = vim.api.nvim_create_namespace("ubipi-status-bars")
-- Each bar has one buffer row and one native statusline row. Text highlights
-- leave the background unset so they stack on the bar's own highlight.
local footer = { buf = "status_buf", win = "status_win", name = "ubipi://status", split = "below", hl = "UbipiStatusFooter" }
local header = { buf = "header_buf", win = "header_win", name = "ubipi://header", split = "above", hl = "UbipiStatusHeader" }
local service_bars = { header, footer }

local icons = require("ubipi.status-icons")
local project_colors = require("ubipi.project-colors")
local local_activity = require("ubipi.local-activity")
local activity_spinner_frames = icons.working_frames

local function non_null(value)
	return value ~= nil and value ~= vim.NIL
end

local function format_count(value)
	value = tonumber(value) or 0
	if value >= 1000000 then
		return string.format("%.1fM", value / 1000000)
	elseif value >= 1000 then
		return string.format("%.1fk", value / 1000)
	end
	return tostring(value)
end

local function statusline_escape(text)
	return tostring(text or ""):gsub("%%", "%%%%")
end

local function statusline_text(text, highlight)
	local style = "%#" .. highlight .. "#"
	return style .. statusline_escape(text):gsub("·", function()
		return "%#UbipiStatusSeparator#·" .. style
	end)
end

local function format_stat_parts(parts)
	local plain_parts = {}
	local statusline_parts = {}
	for _, part in ipairs(parts) do
		table.insert(plain_parts, part.text)
		table.insert(statusline_parts, statusline_text(part.text, part.highlight))
	end
	return table.concat(plain_parts, "·"), table.concat(statusline_parts, "%#UbipiStatusSeparator#·")
end

local function format_thread_stats(state)
	local stats = state.thread_stats
	if not stats and not state.workspace_diff then
		return "tokens: --", statusline_escape("tokens: --"), "", ""
	end

	stats = stats or {}
	local tokens = stats.tokens or {}
	-- Thread stats contain finalized entries only. Add provider-reported usage
	-- for the current response without modifying the authoritative totals.
	local streaming = state.streaming_usage or {}
	local function total(kind)
		return (tonumber(tokens[kind]) or 0) + (tonumber(streaming[kind]) or 0)
	end
	local primary_parts = {
		{ text = "↑" .. format_count(total("input")), highlight = "UbipiUsageInput" },
		{ text = "↓" .. format_count(total("output")), highlight = "UbipiUsageOutput" },
	}
	local secondary_parts = {}

	local context = stats.contextUsage
	if context then
		local reported_input = (tonumber(streaming.input) or 0) + (tonumber(streaming.cacheRead) or 0) + (tonumber(streaming.cacheWrite) or 0)
		local context_tokens = reported_input > 0 and format_count(reported_input + (tonumber(streaming.output) or 0))
			or non_null(context.tokens) and format_count(context.tokens) or "?"
		local context_window = non_null(context.contextWindow) and format_count(context.contextWindow) or "?"
		table.insert(primary_parts, { text = "ctx " .. context_tokens .. "/" .. context_window, highlight = "UbipiUsageContext" })
	end

	local diff = state.workspace_diff
	if diff then
		table.insert(secondary_parts, { text = string.format("+%d", diff.added), highlight = "UbipiDiffAdded" })
		table.insert(secondary_parts, { text = string.format("-%d", diff.removed), highlight = "UbipiDiffRemoved" })
		table.insert(secondary_parts, {
			text = string.format("%d %s", diff.files, diff.files == 1 and "file" or "files"),
			highlight = "UbipiDiffStats",
		})
	end

	local cache_read = total("cacheRead")
	local cache_write = total("cacheWrite")
	if cache_read > 0 or cache_write > 0 then
		table.insert(secondary_parts, { text = "R" .. format_count(cache_read), highlight = "UbipiUsageStats" })
		table.insert(secondary_parts, { text = "W" .. format_count(cache_write), highlight = "UbipiUsageStats" })
	end

	if non_null(stats.cost) then
		table.insert(secondary_parts, { text = string.format("$%.2f", stats.cost + (streaming.cost and tonumber(streaming.cost.total) or 0)), highlight = "UbipiUsageCost" })
	end

	local primary_text, primary_statusline = format_stat_parts(primary_parts)
	if not state.thread_stats then
		primary_text, primary_statusline = "tokens: --", statusline_escape("tokens: --")
	end
	local secondary_text, secondary_statusline = format_stat_parts(secondary_parts)
	return primary_text, primary_statusline, secondary_text, secondary_statusline, secondary_parts
end

local function truncate_plain_to_width(text, width)
	if vim.fn.strdisplaywidth(text) <= width then
		return text
	end

	local result = ""
	for _, char in ipairs(vim.fn.split(text, "\\zs")) do
		local next_result = result .. char
		if vim.fn.strdisplaywidth(next_result) > width then
			break
		end
		result = next_result
	end
	return result
end

local function mode_highlight_group(mode)
	if mode == "full" then
		return "UbipiModeFull"
	elseif mode == "auto" then
		return "UbipiModeAuto"
	elseif mode == "edit" then
		return "UbipiModeEdit"
	elseif mode == "ask" then
		return "UbipiModeAsk"
	elseif mode == "readonly" then
		return "UbipiModeReadonly"
	end
	return "UbipiModeUnknown"
end

local function mode_statusline_highlight(mode)
	return "%#" .. mode_highlight_group(mode) .. "#"
end

local function mode_statusline_label(mode)
	if mode == "full" then
		return "󱓞 "
	elseif mode == "auto" then
		return "󰚩 "
	elseif mode == "edit" then
		return "󱇧 "
	elseif mode == "ask" then
		return "󰋗 "
	elseif mode == "readonly" then
		return " "
	end
	return tostring(mode or "--")
end

local function shorten(text, width)
	if width <= 0 then return "" end
	if vim.fn.strdisplaywidth(text) <= width then return text end
	return truncate_plain_to_width(text, width - 1):gsub("[-_/.]+$", "") .. "…"
end

local function managed_branch_label(branch)
	local name = branch:gsub("^task/", "")
	-- Older checkouts are named only by their thread's UUID.
	if name:match("^%x+%-%x+%-%x+%-%x+%-%x+$") and #name == 36 then return name:sub(-8) end
	return (name:gsub("%-%x%x%x%x%x%x%x%x$", ""))
end

local function workspace_statusline_label(state, width)
	local workspace = state.workspace or {}
	if type(workspace.repositories) == "table" then
		local names, warning = {}, false
		for _, repo in ipairs(workspace.repositories) do
			if repo.id then table.insert(names, repo.name) end
			if repo.warning then warning = true end
		end
		local label = #names > 0 and table.concat(names, ", ") or "project"
		local suffix = warning and " !" or ""
		if vim.fn.strdisplaywidth(label .. suffix) > width and #names > 1 then label = #names .. " repos" end
		if width <= #suffix then return width > 0 and "!" or "" end
		return shorten(label, width - #suffix) .. suffix
	end
	if workspace.localCheckout ~= false then
		return shorten("local", width)
	end

	local managed = type(workspace.managedBranch) == "string" and managed_branch_label(workspace.managedBranch) or nil
	local id = type(workspace.id) == "string" and workspace.id or ""
	local hash = id:match("([%x]+)$")
	if hash then
		local owner = managed or type(workspace.externalProject) == "string" and workspace.externalProject
		if not owner or width <= #hash + 1 then return truncate_plain_to_width(hash, width) end
		return shorten(owner, width - #hash - 1) .. ":" .. hash
	end
	if managed then return shorten(managed, width) end

	local name = type(workspace.name) == "string" and workspace.name ~= "" and workspace.name or "workspace"
	local branch = type(workspace.branch) == "string" and workspace.branch ~= "" and workspace.branch or nil
	-- Worktree directories are often named after their branch.
	if branch and (branch == name or vim.endswith(branch, "/" .. name) or branch:gsub("/", "-") == name) then return shorten(branch, width) end
	return shorten(branch and (name .. "@" .. branch) or name, width)
end

local function workspace_statusline_highlight(state)
	local workspace = state.workspace or {}
	if type(workspace.repositories) == "table" then
		for _, repo in ipairs(workspace.repositories) do
			if repo.warning then return "%#WarningMsg#" end
		end
		return "%#UbipiWorkspaceActive#"
	end
	if workspace.localCheckout ~= false then
		return "%#UbipiWorkspaceLocal#"
	end
	return "%#UbipiWorkspaceActive#"
end

local function current_model_statusline_label(ctx)
	local model = ctx.state.model_id or ctx.config.model
	local provider = ctx.state.provider or ctx.config.provider
	if type(model) ~= "string" or model == "" then
		local labels = { loading = "model loading", ["trust-required"] = "model needs trust",
			unavailable = "model unavailable", ["directory-required"] = "choose directory" }
		return labels[ctx.state.model_status] or "--"
	end
	if model:find("openai-codex/", 1, true) == 1 then
		return "codex/" .. model:sub(#"openai-codex/" + 1)
	end
	if provider == "openai-codex" then
		provider = "codex"
	end
	if type(provider) == "string" and provider ~= "" and not model:find("/", 1, true) then
		return provider .. "/" .. model
	end
	return model
end

local function current_thinking_level_label(state)
	local level = state.thinking_level
	if type(level) ~= "string" or level == "" then
		return nil
	end
	return level
end

local function activity_spinner_frame(state)
	local tick = tonumber(state.activity_spinner_tick) or 1
	return activity_spinner_frames[((tick - 1) % #activity_spinner_frames) + 1]
end

-- Spinner label from the same status as the mux icon: server activity, then local activity.
local function spinner_label(state)
	local status = state.thread_activity
	if status == "Compacting" then return "compacting" end
	if status == "Retrying" then return "retry" end
	if status == "Busy" then return state.busy_label or "working" end
	if state.history_operation and state.history_operation.handoff and status ~= "Waiting" then return "starting handoff" end
	if status == "Working" or state.is_streaming then return "work" end
	return local_activity.current()
end

local function activity_statusline_label(state)
	local queued, next_pending, sending = 0, nil, state.submission_sending
	for _, pending in ipairs(state.pending_user_messages or {}) do
		if pending.status == "queued" then
			queued = queued + 1
			next_pending = next_pending or pending
		elseif pending.status == "sending" then sending = true end
	end
	local suffix = queued > 0 and ("·" .. tostring(queued) .. " queued") or ""
	if state.thread_activity == "Error" then return " error" .. suffix end
	local request = state.active_ui_request_id and (state.pending_ui_requests or {})[state.active_ui_request_id]
	if request and not request.navigation and (not request.expires or request.expires > vim.uv.now()) then
		return " waiting·" .. request.label .. suffix
	end
	if state.history_send then suffix = suffix .. " · message queued" end
	local label = spinner_label(state)
	if not label then
		if next_pending and (next_pending.edit_buf or next_pending.id == state.queue_edit_item) then
			return " waiting·editing queued message" .. suffix
		end
		return (sending and " sending" or "") .. suffix
	end
	return " " .. activity_spinner_frame(state) .. " " .. label .. suffix
end

local function spawn_statusline_label(state)
	local parts = icons.job_counts(state.bash_running_count, state.bash_unresolved_count)
	local count = tonumber(state.spawn_running_count) or 0
	if count > 0 then table.insert(parts, 1, icons.subagent_icon .. " " .. count) end
	return #parts > 0 and " " .. table.concat(parts, " · ") or ""
end

local function thinking_statusline_highlight(level)
	if level == "off" then
		return "%#UbipiThinkingOff#"
	elseif level == "minimal" then
		return "%#UbipiThinkingMinimal#"
	elseif level == "low" then
		return "%#UbipiThinkingLow#"
	elseif level == "medium" then
		return "%#UbipiThinkingMedium#"
	elseif level == "high" then
		return "%#UbipiThinkingHigh#"
	elseif level == "xhigh" then
		return "%#UbipiThinkingXhigh#"
	end
	return "%#UbipiUsageStats#"
end

local function integration_statusline_label(mode)
	if mode == "allowed-push" then
		return "↑"
	elseif mode == "allowed" then
		return "✓"
	elseif mode == "ask" then
		return "?"
	end
	return "--"
end

local function integration_highlight_group(mode)
	if mode == "ask" then
		return "UbipiIntegrationAsk"
	elseif mode == "allowed" then
		return "UbipiModeEdit"
	elseif mode == "allowed-push" then
		return "UbipiIntegrationAllowed"
	end
	return "UbipiModeUnknown"
end

local function integration_statusline_highlight(mode)
	return "%#" .. integration_highlight_group(mode) .. "#"
end

local function review_statusline_label(mode)
	if mode == "off" then
		return "󰈤"
	elseif mode == "auto" then
		return "󰈞"
	elseif mode == "required" then
		return "󰈖"
	end
	return ""
end

local function review_highlight_group(mode)
	if mode == "off" then
		return "UbipiReviewModeOff"
	elseif mode == "auto" then
		return "UbipiReviewModeAuto"
	elseif mode == "required" then
		return "UbipiReviewModeRequired"
	end
	return "UbipiModeUnknown"
end

local function notification_statusline_label(status)
	if status == "notify on" then
		return "󰂞 "
	elseif status == "notify off" then
		return "󰂛 "
	end
	return tostring(status or "")
end

local function notification_highlight_group(status)
	if status == "notify on" then
		return "UbipiNotifyOn"
	elseif status == "notify off" then
		return "UbipiNotifyOff"
	end
	return "UbipiUsageStats"
end

local function notification_statusline_highlight(status)
	return "%#" .. notification_highlight_group(status) .. "#"
end

local function icon_only(label)
	return (label:gsub("%s+$", ""))
end

function M.status_indicators(state)
	local mode = state.access_mode
	local integration_mode = state.integration_mode
	local notification_status = state.notification_status
	return {
		{
			text = mode and icon_only(mode_statusline_label(mode)) or "",
			highlight = mode_highlight_group(mode),
		},
		{
			text = integration_mode and icon_only(integration_statusline_label(integration_mode)) or "",
			highlight = integration_highlight_group(integration_mode),
		},
		{
			text = review_statusline_label(state.review_mode),
			highlight = review_highlight_group(state.review_mode),
		},
		{
			text = notification_status and icon_only(notification_statusline_label(notification_status)) or "",
			highlight = notification_highlight_group(notification_status),
		},
	}
end

function M.render(ctx)
	local state = ctx.state
	local mode = state.access_mode or "--"
	local mode_text = mode_statusline_label(mode)
	local mode_prefix = " "
	local mode_suffix = ""
	local mode_label = mode_prefix .. mode_text .. mode_suffix
	local status_delimiter = "·"
	local integration_mode = state.integration_mode
	local integration_label = integration_statusline_label(integration_mode)
	local integration_segment_label = status_delimiter .. integration_label
	local review_label = review_statusline_label(state.review_mode)
	local review_segment_label = review_label ~= "" and (status_delimiter .. review_label) or ""
	local notification_label = state.notification_status and notification_statusline_label(state.notification_status) or ""
	local notification_segment_label = notification_label ~= "" and (status_delimiter .. notification_label) or ""
	local model_label = status_delimiter .. current_model_statusline_label(ctx)
	local thinking_level = current_thinking_level_label(state)
	local thinking_label = thinking_level and (" [" .. thinking_level .. "]") or ""
	local stats_text, stats_statusline = format_thread_stats(state)
	local width = vim.api.nvim_win_get_width(state.status_win)
	local mode_width = vim.fn.strdisplaywidth(mode_label)
	local integration_width = vim.fn.strdisplaywidth(integration_segment_label)
	local review_width = vim.fn.strdisplaywidth(review_segment_label)
	local notification_width = vim.fn.strdisplaywidth(notification_segment_label)
	local model_width = vim.fn.strdisplaywidth(model_label)
	local thinking_width = vim.fn.strdisplaywidth(thinking_label)
	local left_width = mode_width + integration_width + review_width + notification_width + model_width + thinking_width
	local available_right_width = width - left_width - 3
	local stats_plain = " " .. stats_text .. " "
	local right_label = ""
	if vim.fn.strdisplaywidth(stats_plain) <= available_right_width then
		right_label = "%#UbipiUsageStats# " .. stats_statusline .. "%#UbipiUsageStats# "
	end
	local mode_highlight = mode_statusline_highlight(mode)

	if width <= mode_width then
		local prefix_width = vim.fn.strdisplaywidth(mode_prefix)
		if width <= prefix_width then
			return "%#UbipiUsageStats#" .. statusline_escape(truncate_plain_to_width(mode_prefix, width)) .. "%*"
		end
		return "%#UbipiUsageStats#"
			.. statusline_escape(mode_prefix)
			.. mode_highlight
			.. statusline_escape(truncate_plain_to_width(mode_text .. mode_suffix, width - prefix_width))
			.. "%*"
	end

	local left_label = "%#UbipiUsageStats#"
		.. statusline_escape(mode_prefix)
		.. mode_highlight
		.. statusline_escape(mode_text)
		.. "%#UbipiUsageStats#"
		.. statusline_escape(mode_suffix)

	if width <= left_width then
		return left_label
			.. statusline_text(truncate_plain_to_width(integration_segment_label .. review_segment_label .. notification_segment_label .. model_label .. thinking_label, width - mode_width), "UbipiUsageStats")
			.. "%*"
	end

	left_label = left_label
		.. "%#UbipiStatusSeparator#" .. status_delimiter
		.. integration_statusline_highlight(integration_mode)
		.. statusline_escape(integration_label)
		.. "%#UbipiUsageStats#"
	if review_label ~= "" then
		left_label = left_label
			.. "%#UbipiStatusSeparator#" .. status_delimiter
			.. "%#" .. review_highlight_group(state.review_mode) .. "#"
			.. statusline_escape(review_label)
			.. "%#UbipiUsageStats#"
	end
	if notification_label ~= "" then
		left_label = left_label
			.. "%#UbipiStatusSeparator#" .. status_delimiter
			.. notification_statusline_highlight(state.notification_status)
			.. statusline_escape(notification_label)
			.. "%#UbipiUsageStats#"
	end
	left_label = left_label .. statusline_text(model_label, "UbipiUsageStats")
	if thinking_label ~= "" then
		left_label = left_label
			.. thinking_statusline_highlight(thinking_level)
			.. statusline_escape(thinking_label)
			.. "%#UbipiUsageStats#"
	end
	return left_label .. "%#UbipiUsageStats#%=" .. right_label .. "%*"
end

function M.render_secondary(ctx)
	local state = ctx.state
	local activity_label = activity_statusline_label(state)
	local side_label = state.side_activity_label
		and ((activity_label ~= "" and " ·" or "") .. " " .. activity_spinner_frame(state) .. " Side: " .. state.side_activity_label)
		or ""
	local spawn_label = spawn_statusline_label(state)
	local left_text = activity_label .. side_label .. spawn_label
	local width = vim.api.nvim_win_get_width(state.status_win)
	local build_label = build_info.statusline_label(math.max(0, width - 1)) .. " "
	local build_width = vim.fn.strdisplaywidth(build_label)
	local _, _, _, _, parts = format_thread_stats(state)
	parts = parts or {}
	local stats_text, stats_statusline = format_stat_parts(parts)
	local gap_width = 3
	local available = math.max(0, width - build_width - gap_width)
	local activity_width = vim.fn.strdisplaywidth(left_text)
	-- Project labels share a bounded slot with activity. Drop the build before diff statistics.
	local separator = left_text ~= "" and not vim.startswith(left_text, " ·") and " ·" or ""
	local label_width = available - 1 - vim.fn.strdisplaywidth(separator)
	local project = type((state.workspace or {}).repositories) == "table"
	local budget = project and math.floor(width / 4) or math.max(math.min(8, label_width), label_width - activity_width)
	local workspace = workspace_statusline_label(state, budget)
	local prefix = workspace ~= "" and (" " .. workspace .. separator) or ""
	local prefix_width = vim.fn.strdisplaywidth(prefix)
	local reserved_left = prefix_width + activity_width + gap_width
	if vim.fn.strdisplaywidth(stats_text) + 1 + build_width + reserved_left > width then
		build_label, build_width, available = "", 0, math.max(0, width - gap_width)
	end
	if project and state.workspace_diff then reserved_left = prefix_width + math.min(activity_width, 10) + gap_width end
	while #parts > 0 and vim.fn.strdisplaywidth(stats_text) + 1 + build_width + reserved_left > width do
		table.remove(parts)
		if #parts == 1 and state.workspace_diff then table.remove(parts) end
		stats_text, stats_statusline = format_stat_parts(parts)
	end
	local right_width = build_width + (stats_text ~= "" and (vim.fn.strdisplaywidth(stats_text) + 1) or 0)
	local right_label = (stats_text ~= "" and (stats_statusline .. (build_width > 0 and "%#UbipiStatusSeparator#·" or "")) or "")
		.. statusline_text(build_label, build_info.highlight() .. "Bar")

	local available_left_width = math.max(0, width - right_width - gap_width - prefix_width)
	local visible_activity = truncate_plain_to_width(activity_label, available_left_width)
	local remaining = math.max(0, available_left_width - vim.fn.strdisplaywidth(visible_activity))
	local visible_side = visible_activity == activity_label and truncate_plain_to_width(side_label, remaining) or ""
	local visible_spawn = visible_activity == activity_label and visible_side == side_label
		and truncate_plain_to_width(spawn_label, math.max(0, remaining - vim.fn.strdisplaywidth(visible_side))) or ""
	local unconfirmed = visible_spawn:find(icons.unconfirmed_job_icon, 1, true) or #visible_spawn + 1
	local left_label = workspace_statusline_highlight(state) .. statusline_escape(prefix)
		.. statusline_text(visible_activity, "UbipiActivity") .. statusline_text(visible_side, "UbipiSideActivity")
		.. statusline_text(visible_spawn:sub(1, unconfirmed - 1), "UbipiSubagentBar")
		.. statusline_text(visible_spawn:sub(unconfirmed), "UbipiUnconfirmedJob")
	return left_label .. "%#UbipiUsageStats#%=" .. right_label .. "%*"
end

-- Activity row for viewers without conversation state, such as the overview.
local function render_activity(label, width)
	local text = ""
	if label then
		local tick = math.floor(vim.uv.hrtime() / (250 * 1000000))
		text = " " .. activity_spinner_frames[(tick % #activity_spinner_frames) + 1] .. " " .. label
	end
	local build_label = build_info.statusline_label(math.max(0, width - 1)) .. " "
	local visible = truncate_plain_to_width(text, math.max(0, width - vim.fn.strdisplaywidth(build_label) - 3))
	return statusline_text(visible, "UbipiActivity") .. "%#UbipiUsageStats#%="
		.. statusline_text(build_label, build_info.highlight() .. "Bar") .. "%*"
end

local function resolve_bar(state, bar)
	state[bar.win] = buffer.find_window(state[bar.buf], state[bar.win])
	return state[bar.win]
end

local function close_bar(state, bar)
	local win = resolve_bar(state, bar)
	if win then
		pcall(vim.api.nvim_win_close, win, true)
	end
	state[bar.win] = nil
end

local function ensure_bar_buffer(state, bar)
	if buffer.valid(state[bar.buf]) then
		return state[bar.buf]
	end
	local buf = vim.api.nvim_create_buf(false, true)
	vim.api.nvim_buf_set_name(buf, bar.name)
	vim.api.nvim_set_option_value("buftype", "nofile", { buf = buf })
	vim.api.nvim_set_option_value("bufhidden", "hide", { buf = buf })
	vim.api.nvim_set_option_value("swapfile", false, { buf = buf })
	vim.api.nvim_set_option_value("modifiable", false, { buf = buf })
	-- Directional window commands can still enter a split with focusable=false.
	vim.api.nvim_create_autocmd("WinEnter", {
		buffer = buf,
		desc = "Keep focus out of the ubipi status bars",
		callback = function()
			local previous = vim.fn.win_getid(vim.fn.winnr("#"))
			if previous ~= 0 and vim.api.nvim_win_get_config(previous).focusable then
				vim.api.nvim_set_current_win(previous)
			elseif buffer.window_matches(state.transcript_win, state.transcript_buf) then
				vim.api.nvim_set_current_win(state.transcript_win)
			end
		end,
	})
	state[bar.buf] = buf
	return buf
end

local function bar_is_at_edge(state, bar)
	local tab = vim.api.nvim_win_get_tabpage(state[bar.win])
	local tab_number = vim.api.nvim_tabpage_get_number(tab)
	local layout = vim.fn.winlayout(tab_number)
	if layout[1] ~= "col" then
		return false
	end
	local children = layout[2]
	local edge = children[bar.split == "above" and 1 or #children]
	return edge and edge[1] == "leaf" and edge[2] == state[bar.win]
end

local function normalize_bar_window(state, bar)
	if not buffer.window_matches(state.transcript_win, state.transcript_buf)
		or not buffer.window_matches(state[bar.win], state[bar.buf]) then
		return
	end
	local transcript_tab = vim.api.nvim_win_get_tabpage(state.transcript_win)
	if vim.api.nvim_get_current_tabpage() == transcript_tab then
		local bar_tab = vim.api.nvim_win_get_tabpage(state[bar.win])
		if bar_tab ~= transcript_tab or not bar_is_at_edge(state, bar) then
			pcall(vim.api.nvim_win_set_config, state[bar.win], { split = bar.split, win = -1, height = 1 })
		end
	end
	if vim.api.nvim_win_get_height(state[bar.win]) ~= 1 then
		pcall(vim.api.nvim_win_set_height, state[bar.win], 1)
	end
end

local function apply_bar_window_options(win, bar)
	vim.api.nvim_set_option_value("wrap", false, { win = win })
	vim.api.nvim_set_option_value("winbar", "", { win = win })
	vim.api.nvim_set_option_value("fillchars", "stl: ,stlnc: ,eob: ", { win = win })
	vim.api.nvim_set_option_value("statusline", "", { win = win })
	vim.api.nvim_set_option_value("winfixheight", true, { win = win })
	vim.api.nvim_set_option_value("winfixbuf", true, { win = win })
	local normal = bar.hl .. "Normal"
	vim.api.nvim_set_option_value("winhl", table.concat({
		"Normal:" .. normal, "NormalNC:" .. normal, "EndOfBuffer:" .. normal,
		"StatusLine:" .. normal, "StatusLineNC:" .. normal,
	}, ","), { win = win })
end

local function ensure_bar_window(state, bar, buf)
	if resolve_bar(state, bar) then
		normalize_bar_window(state, bar)
		return state[bar.win]
	end
	if vim.api.nvim_get_current_tabpage() ~= vim.api.nvim_win_get_tabpage(state.transcript_win) then
		return nil
	end
	local opened, win = pcall(vim.api.nvim_open_win, buf, false, {
		split = bar.split,
		win = -1,
		height = 1,
		focusable = false,
		style = "minimal",
	})
	if not opened then
		return nil
	end
	apply_bar_window_options(win, bar)
	pcall(vim.api.nvim_win_set_height, win, 1)
	state[bar.win] = win
	return win
end

local function evaluate_statusline(format, win, width)
	return vim.api.nvim_eval_statusline(format, {
		winid = win,
		maxwidth = width,
		highlights = true,
		use_winbar = true,
	})
end

local function apply_evaluated_highlights(buf, row, evaluated, base)
	for index, item in ipairs(evaluated.highlights or {}) do
		local next_item = evaluated.highlights[index + 1]
		local end_col = next_item and next_item.start or #evaluated.str
		if item.start < end_col then
			vim.api.nvim_buf_set_extmark(buf, status_ns, row, item.start, {
				end_col = end_col,
				hl_group = { item.group, base },
				priority = 100,
			})
		end
	end
end

local function single_line(value)
	return tostring(value or ""):gsub("[%c]", " ")
end

local connection_highlights = { connected = "UbipiStatusGood", connecting = "UbipiStatusPending", disconnected = "UbipiStatusError" }
local client_highlights = {
	active = "UbipiStatusGood", ["view only"] = "UbipiStatusViewOnly",
	starting = "UbipiStatusPending", ["thread checking"] = "UbipiStatusPending", ["thread attaching"] = "UbipiStatusPending",
	["thread restoring"] = "UbipiStatusPending", reconnecting = "UbipiStatusPending", stopping = "UbipiStatusPending",
	["thread failed"] = "UbipiStatusError", ["thread unavailable"] = "UbipiStatusError", ["stop outcome unknown"] = "UbipiStatusError",
}

local function directory_name(state)
	local directory = state.workspace and state.workspace.project
	if type(directory) ~= "string" or directory == "" then directory = state.thread_cwd end
	if type(directory) ~= "string" or directory == "" then return "--" end
	return vim.fs.basename((directory:gsub("/+$", ""))) or directory
end

local function header_formats(state, width)
	local title = single_line(state.thread_name or "Untitled thread")
	local connection = state.connection_status or "disconnected"
	local client = state.client_status or "view only"
	local status_plain = connection .. " · " .. client
	local host = ""
	local host_width = width - vim.fn.strdisplaywidth(status_plain) - 5
	if host_width > 0 then host = truncate_plain_to_width(single_line(state.host_name), host_width) end
	local right_plain = (host ~= "" and (host .. " · ") or "") .. status_plain
	local right_width = math.max(0, width - 2)
	local right
	if vim.fn.strdisplaywidth(right_plain) <= right_width then
		right = (host ~= "" and (statusline_text(host, "UbipiUsageStats") .. "%#UbipiStatusSeparator# · ") or "")
			.. statusline_text(connection, connection_highlights[connection] or "UbipiStatusIdle")
			.. "%#UbipiStatusSeparator# · "
			.. statusline_text(client, client_highlights[client] or "UbipiStatusIdle")
	else
		right_plain = truncate_plain_to_width(right_plain, right_width)
		right = statusline_text(right_plain, "UbipiUsageStats")
	end
	local pin, pin_width = "", 0
	if state.pinned ~= nil then
		local icon, hl = icons.pin(state.pinned)
		pin, pin_width = statusline_text(" " .. icon, hl), 1 + vim.fn.strdisplaywidth(icon)
	end
	local left_width = math.max(0, width - vim.fn.strdisplaywidth(right_plain) - 4 - pin_width)
	-- A directory that ubipi chose is named after its project.
	local place = state.project and state.project.directory
	local directory = truncate_plain_to_width(single_line(place or directory_name(state)), left_width)
	local details = pin .. statusline_text(" " .. directory, place and project_colors.highlight(state.project.color) or "UbipiUsageStats")
	-- The project gives way before the directory name.
	local project_width = left_width - vim.fn.strdisplaywidth(directory) - 3
	if state.project and not place and project_width > 0 then
		local label = state.project.name or "No project"
		details = details .. "%#UbipiStatusSeparator# · "
			.. statusline_text(truncate_plain_to_width(single_line(label), project_width), project_colors.highlight(state.project.color))
	end
	details = details .. "%=" .. right .. "%#UbipiUsageStats# %*"
	return statusline_text(" " .. truncate_plain_to_width(title, math.max(0, width - 2)), "UbipiThreadTitle") .. "%*", details
end

local function write_bar_row(bar, buf, evaluated)
	vim.api.nvim_set_option_value("modifiable", true, { buf = buf })
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, { evaluated.str })
	vim.api.nvim_set_option_value("modifiable", false, { buf = buf })
	vim.api.nvim_buf_clear_namespace(buf, status_ns, 0, -1)
	apply_evaluated_highlights(buf, 0, evaluated, bar.hl)
end

function M.overview_footer(list_win, list_buf, hints)
	local state = { transcript_win = list_win, transcript_buf = list_buf }
	local last_win, last_width, last_format
	local function close()
		close_bar(state, footer)
		last_win, last_width, last_format = nil, nil, nil
	end
	local function update(label)
		if not buffer.window_matches(list_win, list_buf) then close(); return end
		local buf = ensure_bar_buffer(state, footer)
		local win = ensure_bar_window(state, footer, buf)
		if not win then return end
		local width = vim.api.nvim_win_get_width(win)
		if win ~= last_win or width ~= last_width then
			write_bar_row(footer, buf, evaluate_statusline(build_info.hints(width, hints), win, width))
		end
		local format = render_activity(label, width)
		if win ~= last_win or format ~= last_format then
			vim.wo[win].statusline = format
			vim.cmd("redrawstatus")
		end
		last_win, last_width, last_format = win, width, format
	end
	return update, close
end

local rendered_bars = {}
local function render_bar(ctx, bar, buf, width)
	local primary_format, secondary_format
	if bar == header then
		primary_format, secondary_format = header_formats(ctx.state, width)
	else
		primary_format, secondary_format = M.render(ctx), M.render_secondary(ctx)
	end
	local primary = evaluate_statusline(primary_format, ctx.state[bar.win], width)
	local previous = rendered_bars[bar]
	local changed = not previous or previous.buf ~= buf or not vim.deep_equal(previous.primary, primary)
	if changed then
		write_bar_row(bar, buf, primary)
		rendered_bars[bar] = { buf = buf, primary = primary }
	end
	if vim.api.nvim_get_option_value("statusline", { win = ctx.state[bar.win] }) ~= secondary_format then
		vim.api.nvim_set_option_value("statusline", secondary_format, { win = ctx.state[bar.win] })
		changed = true
	end
	return changed
end

function M.restore_bars(state)
	for _, bar in ipairs(service_bars) do
		if resolve_bar(state, bar) then normalize_bar_window(state, bar) end
	end
end

function M.setup(ctx)
	local update_scheduled = false
	local function schedule_update()
		if update_scheduled then
			return
		end
		update_scheduled = true
		vim.schedule(function()
			update_scheduled = false
			M.update(ctx)
		end)
	end

	local footer_group = vim.api.nvim_create_augroup("UbipiNvimStatusFooter", { clear = true })
	do
		local interval_ms = 250 -- Match the stable thread footer.
		local timer = vim.uv.new_timer()
		timer:start(interval_ms, interval_ms, vim.schedule_wrap(function()
			if not timer then return end
			local state = ctx.state
			if state.frontend_visible == false then return end
			if not spinner_label(state) and not state.side_activity_label then return end
			if not buffer.window_matches(state.status_win, state.status_buf) then return end
			state.activity_spinner_tick = math.floor(vim.uv.hrtime() / (interval_ms * 1000000)) % #activity_spinner_frames + 1
			-- Animate only the native footer row, without rebuilding bars or history.
			vim.api.nvim_set_option_value("statusline", M.render_secondary(ctx), { win = state.status_win })
			vim.cmd("redrawstatus")
		end))
		vim.api.nvim_create_autocmd("VimLeavePre", { group = footer_group, once = true, callback = function()
			timer:stop(); timer:close(); timer = nil
		end })
	end
	vim.api.nvim_create_autocmd({ "VimResized", "WinResized", "WinNew", "WinClosed", "TabEnter" }, {
		group = footer_group,
		desc = "Keep the ubipi status bars pinned",
		callback = schedule_update,
	})
	vim.api.nvim_create_autocmd("SafeState", {
		group = footer_group,
		desc = "Restore the ubipi status bars after window commands",
		callback = function()
			if ctx.transcript.win_valid() then M.restore_bars(ctx.state) end
		end,
	})
end

function M.update(ctx)
	local state = ctx.state
	if state.frontend_visible == false then return end
	local changed = false
	local bars = service_bars
	if not ctx.transcript.win_valid() then
		for _, bar in ipairs(bars) do close_bar(state, bar) end
		return
	end
	for _, bar in ipairs(bars) do
		local buf = ensure_bar_buffer(state, bar)
		local win = ensure_bar_window(state, bar, buf)
		if win then
			local width = vim.api.nvim_win_get_width(win)
			if width < 1 then
				close_bar(state, bar)
			else
				changed = render_bar(ctx, bar, buf, width) or changed
			end
		end
	end
	if changed then vim.cmd("redraw") end
end

return M
