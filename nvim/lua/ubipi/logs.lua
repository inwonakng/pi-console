local floats = require("ubipi.floats")
local M = {}
local entries, keyed, grouped = {}, {}, {}
local log_buf, log_win, line_entries
local context, all_contexts, include_info = {}, false, false
local pending, scheduled
local max_entries = 1000
local display_generation = 0
local display_timeout_ms = { error = 10000, warn = 5000, info = 5000, success = 10000 }
local display_highlight = { error = "ErrorMsg", warn = "WarningMsg", success = "DiagnosticOk" }

local function valid_win(win)
	return win and vim.api.nvim_win_is_valid(win)
end

local function level_name(level)
	if type(level) == "string" then return level end
	return level == vim.log.levels.ERROR and "error" or level == vim.log.levels.WARN and "warn" or "info"
end

local function summary(entry, full)
	local owner = entry.host_label or entry.host
	local scope = { owner, entry.thread and entry.thread:sub(1, 8) or nil }
	-- A hostless entry may still have a thread identity.
	if not owner then scope = { entry.thread and entry.thread:sub(1, 8) or nil } end
	local label = #scope > 0 and (" [" .. table.concat(scope, " / ") .. "]") or ""
	return string.format("%s %-5s%s %s%s", entry.timestamp, entry.level:upper(), label,
		full and entry.message:gsub("[%c]", " ") or M.truncate(entry.message, 200),
		(entry.count or 1) > 1 and (" (x" .. entry.count .. ")") or "")
end

local function lines_for(entry)
	local lines = { summary(entry, true) }
	if entry.host then table.insert(lines, "Host: " .. entry.host) end
	if entry.thread then table.insert(lines, "Thread: " .. entry.thread) end
	if entry.count then table.insert(lines, "Occurrences: " .. entry.count .. "; last seen: " .. entry.last_timestamp) end
	local details = entry.details
	if details ~= nil and details ~= "" then
		if type(details) ~= "string" then details = vim.inspect(details) end
		for _, line in ipairs(vim.split(details, "\n", { plain = true })) do
			table.insert(lines, "  " .. line)
		end
	end
	return lines
end

function M.refresh()
	if not log_buf or not vim.api.nvim_buf_is_valid(log_buf) then return end
	local view, following, cursor_entry, top_entry
	if valid_win(log_win) then
		view = vim.api.nvim_win_call(log_win, vim.fn.winsaveview)
		following = view.lnum == vim.api.nvim_buf_line_count(log_buf)
		cursor_entry = line_entries and line_entries[view.lnum]
		top_entry = line_entries and line_entries[view.topline]
	end
	local lines, entry_rows = {}, {}
	line_entries = {}
	for _, entry in ipairs(entries) do
		local in_scope = all_contexts or ((not entry.host or not context.host or entry.host == context.host)
			and (not entry.thread or not context.thread or entry.thread == context.thread))
		if in_scope and (include_info or entry.level == "warn" or entry.level == "error") then
			table.insert(lines, summary(entry))
			line_entries[#lines], entry_rows[entry] = entry, #lines
		end
	end
	if #lines == 0 then lines = { "No matching ubipi logs. Press i for routine entries or a for all hosts/threads." } end
	if valid_win(log_win) then
		vim.api.nvim_win_set_config(log_win, { title = " ubipi logs: " .. (all_contexts and "all hosts/threads" or "current host/thread")
			.. (include_info and " | all levels " or " | warnings/errors ") })
	end
	vim.bo[log_buf].modifiable = true
	vim.api.nvim_buf_set_lines(log_buf, 0, -1, false, lines)
	vim.bo[log_buf].modifiable = false
	if view and valid_win(log_win) then
		if following then
			vim.api.nvim_win_set_cursor(log_win, { #lines, 0 })
		else
			view.lnum = entry_rows[cursor_entry] or math.min(view.lnum, #lines)
			view.topline = entry_rows[top_entry] or math.min(view.topline, #lines)
			vim.api.nvim_win_call(log_win, function() vim.fn.winrestview(view) end)
		end
	end
end

-- A key identifies one action or queue item. Receipts update its existing entry.
function M.get(key)
	return keyed[key]
end

function M.add(level, message, details, opts)
	opts = opts or {}
	local text = vim.split(tostring(message or ""), "\n", { plain = true })
	message = table.remove(text, 1)
	if #text > 0 then details = table.concat(text, "\n") .. (details and ("\n" .. tostring(details)) or "") end
	local severity = level_name(level)
	local group = not opts.key and (severity == "warn" or severity == "error")
		and vim.json.encode({ opts.host or "", opts.thread or "", severity, message }) or nil
	local entry = opts.key and keyed[opts.key] or group and grouped[group]
	local changed = not entry or entry.message ~= message or entry.level ~= severity or not vim.deep_equal(entry.details, details)
		or opts.timestamp ~= nil and entry.timestamp ~= opts.timestamp
	local repeated = entry and group ~= nil
	if not entry then
		entry = { key = opts.key, group = group, timestamp = os.date("%Y-%m-%d %H:%M:%S") }
		table.insert(entries, entry)
		if opts.key then keyed[opts.key] = entry end
		if group then grouped[group] = entry end
	end
	if repeated then
		entry.count = (entry.count or 1) + 1
		entry.last_timestamp = os.date("%Y-%m-%d %H:%M:%S")
	end
	entry.timestamp = opts.timestamp or entry.timestamp
	entry.level, entry.message, entry.details = severity, message, details
	entry.thread, entry.inspect = opts.thread or entry.thread, opts.inspect or entry.inspect
	entry.host, entry.host_label = opts.host or entry.host, opts.host_label or entry.host_label
	while #entries > max_entries do
		local removed = table.remove(entries, 1)
		if removed.key then keyed[removed.key] = nil end
		if removed.group then grouped[removed.group] = nil end
	end
	if changed or repeated then M.refresh() end
	return entry, changed
end

function M.thread_failure(host, label, thread, failure, phase)
	if type(failure) ~= "table" or type(failure.message) ~= "string" then return end
	local key = table.concat({ "thread", host or "", thread, failure.serviceEpoch or "", tostring(failure.runtimeRevision) }, "/")
	local usable = phase == "ready"
	local availability = usable and "Thread is running again."
		or phase == "initializing" and "Thread is starting."
		or (failure.cleanupRequired or failure.exit and failure.exit.descendantsUnresolved) and "It needs recovery before you can reopen it."
		or "Thread unavailable; start it from the thread picker."
	local message = "Process failed: " .. M.truncate(failure.message, 120) .. ". " .. availability
	M.add(usable and "warn" or "error", message, failure,
		{ key = key, host = host, host_label = label, thread = thread, timestamp = failure.timestamp })
end

function M.thread_state(host, label, thread, owner)
	local failure = owner.lastFailure
	local failed = owner.error and owner.error ~= vim.NIL
	M.thread_failure(host, label, thread, failure, failed and "failed" or owner.phase)
	if failed and (type(failure) ~= "table" or failure.serviceEpoch ~= owner.serviceEpoch or failure.runtimeRevision ~= owner.runtimeRevision) then
		M.thread_failure(host, label, thread, {
			message = tostring(owner.error), serviceEpoch = owner.serviceEpoch, runtimeRevision = owner.runtimeRevision,
			phase = owner.phase, exit = owner.exit,
		}, "failed")
	end
end

function M.truncate(text, width)
	text = tostring(text):gsub("[%c]", " "):gsub("%s+", " ")
	width = math.max(0, width)
	if vim.fn.strdisplaywidth(text) <= width then return text end
	if width <= 3 then return string.rep(".", width) end
	local low, high = 0, vim.fn.strchars(text)
	while low < high do
		local middle = math.ceil((low + high) / 2)
		if vim.fn.strdisplaywidth(vim.fn.strcharpart(text, 0, middle)) <= width - 3 then low = middle else high = middle - 1 end
	end
	return vim.fn.strcharpart(text, 0, low) .. "..."
end

-- Without a command line, as in the sidebar, only answers to the user's own action are shown.
local message_win
local function show_float(message, level)
	if message_win and vim.api.nvim_win_is_valid(message_win) then vim.api.nvim_win_close(message_win, true) end
	local width = math.max(1, vim.o.columns - 2)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, vim.split(tostring(message), "\n", { plain = true }))
	local win = vim.api.nvim_open_win(buf, false, { relative = "editor", anchor = "SW", row = vim.o.lines - 1, col = 0,
		width = width, height = 1, style = "minimal", border = "rounded", focusable = false })
	vim.wo[win].wrap, vim.wo[win].linebreak = true, true
	vim.wo[win].winhighlight = "NormalFloat:" .. (display_highlight[level] or "Normal")
	vim.api.nvim_win_set_height(win, math.max(1, math.min(vim.api.nvim_win_text_height(win, {}).all, math.floor(vim.o.lines / 2))))
	message_win = win
	vim.defer_fn(function()
		if vim.api.nvim_win_is_valid(win) then vim.api.nvim_win_close(win, true) end
	end, display_timeout_ms[level] or 5000)
end

-- For messages whose later lines tell the user what to do next.
function M.display_full(message, level)
	vim.schedule(function() show_float(message, level_name(level)) end)
end

-- Coalesce bursts into the latest preview; every full message is already logged.
function M.display(message, level)
	pending = { message = message, level = level_name(level) }
	if scheduled then return end
	scheduled = true
	vim.schedule(function()
		scheduled = false
		local item = pending
		pending = nil
		local mode = vim.api.nvim_get_mode().mode
		if vim.fn.getcmdtype() ~= "" or mode:match("^[cr!]") or vim.o.cmdheight == 0 then return end
		vim.cmd("redraw")
		local width = math.max(0, math.min(vim.o.columns - 1, vim.v.echospace - 1))
		if width == 0 then return end
		local text = M.truncate(item.message, width)
		vim.api.nvim_echo({ { text, display_highlight[item.level] or "None" } }, true, {})
		display_generation = display_generation + 1
		local generation = display_generation
		-- Clear the preview after a while unless a newer message replaced it.
		vim.defer_fn(function()
			if generation ~= display_generation or vim.fn.getcmdtype() ~= "" then return end
			local ok, last = pcall(vim.api.nvim_exec2, "1messages", { output = true })
			if not ok or last.output ~= text then return end
			vim.api.nvim_echo({ { "" } }, false, {})
		end, display_timeout_ms[item.level] or 5000)
	end)
end

function M.notify(message, level, opts)
	local _, changed = M.add(level, message, nil, opts)
	if opts and (opts.full or opts.show and vim.o.cmdheight == 0) then M.display_full(message, level)
	elseif changed then M.display(message, level) end
end

local function open_float(buf, title, parent, footer, on_dismiss)
	local width = math.max(1, math.min(math.floor(vim.o.columns * 0.85), vim.o.columns - 4))
	local height = math.max(1, math.min(math.floor(vim.o.lines * 0.8), vim.o.lines - 4))
	local win = vim.api.nvim_open_win(buf, true, {
		relative = "editor", width = width, height = height,
		row = math.max(0, math.floor((vim.o.lines - height) / 2)),
		col = math.max(0, math.floor((vim.o.columns - width) / 2)),
		style = "minimal", border = "rounded", title = " " .. title .. " ",
		footer = footer or " q close ",
	})
	vim.wo[win].wrap, vim.wo[win].linebreak = true, true
	local function close() floats.close_window(win) end
	floats.close_on_win_leave(buf, close, { win = win, parent = parent, on_dismiss = on_dismiss })
	for _, key in ipairs({ "q", "<Esc>" }) do
		vim.keymap.set("n", key, function() floats.dismiss_window(win) end, { buffer = buf, silent = true, desc = "Close ubipi log" })
	end
	return win
end

function M.detail(contents, title, on_dismiss)
	local parent = vim.api.nvim_get_current_win()
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].filetype = "markdown"
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, vim.split(contents, "\n", { plain = true }))
	vim.bo[buf].modifiable = false
	return open_float(buf, title or "ubipi log details", parent, nil, on_dismiss)
end

function M.show(scope)
	context = scope or {}
	if valid_win(log_win) then M.refresh(); vim.api.nvim_set_current_win(log_win); return end
	all_contexts, include_info = false, false
	if not log_buf or not vim.api.nvim_buf_is_valid(log_buf) then
		log_buf = vim.api.nvim_create_buf(false, true)
		vim.api.nvim_buf_set_name(log_buf, "ubipi://logs")
		vim.bo[log_buf].bufhidden, vim.bo[log_buf].filetype = "hide", "log"
		vim.bo[log_buf].modifiable = false
		vim.keymap.set("n", "<CR>", function()
			local entry = line_entries[vim.api.nvim_win_get_cursor(0)[1]]
			if not entry then return end
			if entry.inspect then entry.inspect() else M.detail(table.concat(lines_for(entry), "\n")) end
		end, { buffer = log_buf, desc = "Inspect ubipi log entry" })
		vim.keymap.set("n", "a", function() all_contexts = not all_contexts; M.refresh() end,
			{ buffer = log_buf, desc = "Toggle all hosts/threads" })
		vim.keymap.set("n", "i", function() include_info = not include_info; M.refresh() end,
			{ buffer = log_buf, desc = "Toggle routine log entries" })
	end
	M.refresh()
	log_win = open_float(log_buf, "ubipi logs", vim.api.nvim_get_current_win(), " Enter details | a scope | i routine | q close ")
	vim.wo[log_win].wrap = false
	M.refresh()
	vim.api.nvim_win_set_cursor(log_win, { vim.api.nvim_buf_line_count(log_buf), 0 })
end

return M
