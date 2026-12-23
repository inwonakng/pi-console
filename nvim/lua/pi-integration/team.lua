local M = {}
local floats = require("pi-integration.floats")
local messages = require("pi-integration.utils.message")
local team_colors = require("pi-integration.team-colors")
local ns = vim.api.nvim_create_namespace("pi-team-board")

function M.label(id, members)
	for _, run in ipairs(members or {}) do
		if run.runId == id then return run.slug or messages.subagent_label(run) end
	end
	return id == "orchestrator" and "Orchestrator" or id == "user" and "You" or messages.subagent_label({ runId = id })
end

function M.open(ctx, selected)
	if not ctx.resources.current() then return end
	if #ctx.members == 0 then
		if ctx.close then ctx.close() end
		return ctx.ui.notify("No workers in this session")
	end

	local buf = vim.api.nvim_create_buf(false, true)
	ctx.resources.qualify(buf, "Team board")
	vim.bo[buf].bufhidden = "wipe"
	local width, height = math.min(104, vim.o.columns - 4), math.max(4, math.floor(vim.o.lines * 0.75))
	local parent = vim.api.nvim_get_current_win()
	local win = vim.api.nvim_open_win(buf, true, {
		relative = "editor", width = width, height = height, style = "minimal", border = "rounded",
		row = math.floor((vim.o.lines - height) / 2), col = math.floor((vim.o.columns - width) / 2),
		footer = " f filter | / search | Enter session | q back ",
	})
	vim.wo[win].wrap = true
	local posts, rows = {}, {}
	local function draw()
		if not vim.api.nvim_win_is_valid(win) then return end
		local follow = vim.api.nvim_win_get_cursor(win)[1] == vim.api.nvim_buf_line_count(buf)
		local lines, spans = {}, {}
		rows = {}
		for _, post in ipairs(posts) do
			if not selected or selected == post.from or selected == post.to then
				local time = post.time:sub(12, 19) .. " UTC  "
				local from, to = M.label(post.from, ctx.members), M.label(post.to, ctx.members)
				table.insert(lines, time .. from .. " → " .. to)
				local first = #time + #from + #" → "
				table.insert(spans, { #lines - 1, 0, #time, "Comment" })
				table.insert(spans, { #lines - 1, #time, #time + #from, team_colors.group(post.from, ctx.members) or "PiSubagent" })
				table.insert(spans, { #lines - 1, first, first + #to, team_colors.group(post.to, ctx.members) or "PiSubagent" })
				vim.list_extend(lines, vim.split(post.text, "\n", { plain = true }))
				table.insert(lines, "")
				for i = #rows + 1, #lines do rows[i] = post end
			end
		end
		vim.api.nvim_win_set_config(win, { title = " Team board / " .. (selected and M.label(selected, ctx.members) or "All messages") .. " " })
		vim.bo[buf].modifiable, vim.bo[buf].readonly = true, false
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, #lines > 0 and lines or { "No messages" })
		vim.bo[buf].modifiable, vim.bo[buf].readonly = false, true
		vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
		for _, span in ipairs(spans) do
			vim.api.nvim_buf_set_extmark(buf, ns, span[1], span[2], { end_col = span[3], hl_group = span[4] })
		end
		if follow then vim.api.nvim_win_set_cursor(win, { math.max(#lines, 1), 0 }) end
	end
	local function close() floats.close_window(win) end
	floats.close_on_win_leave(buf, close, { win = win, parent = parent })
	local function bind(key, fn) vim.keymap.set("n", key, fn, { buffer = buf, silent = true }) end
	bind("q", close)
	bind("<Esc>", close)
	bind("f", function()
		local choices = { { slug = "All messages" }, { runId = "orchestrator", slug = "Orchestrator" } }
		vim.list_extend(choices, ctx.members)
		-- The picker is a child of the board so focusing it does not close the board.
		vim.ui.select(choices, { prompt = "Filter team", format_item = function(run) return run.slug or run.runId end,
			on_create = function(event) floats.track_window(event.winid, { parent = win }) end }, function(run)
			if run then selected = run.runId; draw() end
		end)
	end)
	-- Open the worker the message involves (the sender for messages to the
	-- orchestrator) in its own window. The session already shown stays put.
	bind("<CR>", function()
		local post = rows[vim.api.nvim_win_get_cursor(win)[1]]
		if not post then return end
		local id = post.to == "orchestrator" and post.from or post.to
		if id == "orchestrator" then id = ctx.orchestrator_id end
		if not id or id == ctx.current_id then return end
		if id ~= ctx.orchestrator_id then
			local member = false
			for _, run in ipairs(ctx.members) do member = member or run.runId == id end
			if not member then return end
		end
		close()
		ctx.open(id)
	end)
	local query = { kind = "team", view = "transcript", offset = 0 }
	local function poll()
		if not vim.api.nvim_win_is_valid(win) or not ctx.resources.current() then return end
		ctx.resources.read(query, function(page)
			if not vim.api.nvim_win_is_valid(win) then return end
			for line in page.text:gmatch("[^\n]+") do table.insert(posts, vim.json.decode(line)) end
			if query.offset == 0 or page.text ~= "" then draw() end
			query.version, query.offset = page.version, page["end"]
			vim.defer_fn(poll, type(page.nextOffset) == "number" and 0 or 2500)
		end)
	end
	if ctx.close then vim.api.nvim_create_autocmd("WinClosed", { pattern = tostring(win), once = true, callback = ctx.close }) end
	draw()
	poll()
end

-- A standalone overview has no conversation attachment. Inspect with a viewer
-- connection only; never take control away from the parent's editor.
function M.from_list(entry, worker)
	local frontend = require("pi-integration.service-frontend")
	if frontend.controls_session(entry) then return frontend.show_team(worker) end
	if not entry.subagent_runs or #entry.subagent_runs == 0 then return vim.notify("No workers in this session") end
	local host = require("pi-integration.service-hosts").find(entry.host_id)
	if not host or not host.connected or not entry.live then return vim.notify("Session is unavailable") end
	local connection
	local function fail(message) connection.close(); vim.notify(message, vim.log.levels.WARN) end
	connection = require("pi-integration.service-connection").open(host, function(event)
		if event.type == "disconnected" then return fail(event.message) end
		if event.type ~= "hello" then return end
		if event.result.hostId ~= entry.host_id or event.result.serviceEpoch ~= entry.service_epoch then return fail("Host changed") end
		connection.request("attach", { sessionId = entry.session_id, label = "Team viewer" }, function(ok, result)
			if not ok then return fail(result.message) end
			local state = {}
			local resource = require("pi-integration.service-resources").new({ state = state, label = host.alias,
				key = entry.id, request = connection.request, notify = vim.notify,
				stamp = function() return { revision = result.snapshot.runtimeRevision } end,
				current = function() return not connection.closed end })
			M.open({ members = entry.subagent_runs, resources = resource, ui = { notify = vim.notify },
				orchestrator_id = entry.session_id,
				close = connection.close, open = function(id)
					local opened, err = require("pi-integration.service-hosts").open({ host_id = entry.host_id, session_id = id }, false)
					if not opened then vim.notify(err) end
				end }, worker and worker.runId)
		end)
	end)
end

return M
