local floats = require("ubipi.floats")
local hosts = require("ubipi.service-hosts")
local M = {}
local ns = vim.api.nvim_create_namespace("ubipi-project-board")
local ranks = { ["needs input"] = 1, blocked = 2, review = 3, working = 4, discussing = 5, deferred = 6, done = 7 }
local colors = { ["needs input"] = "WarningMsg", blocked = "DiagnosticError", review = "Special", working = "Function" }
local function inline(s) return (s:gsub("%c", " ")) end

function M.open(project, messages, notify, reply)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	local width = math.max(1, math.min(106, vim.o.columns - 4))
	local height = math.max(1, math.floor(vim.o.lines * 0.78))
	local parent = vim.api.nvim_get_current_win()
	local win = vim.api.nvim_open_win(buf, true, {
		relative = "editor", width = width, height = height, style = "minimal", border = "rounded",
		row = math.floor((vim.o.lines - height) / 2), col = math.floor((vim.o.columns - width) / 2),
	})
	vim.wo[win].wrap, vim.wo[win].linebreak, vim.wo[win].cursorline = true, true, true
	local function close() floats.close_window(win) end
	floats.close_on_win_leave(buf, close, { win = win, parent = parent })
	local rows, view, topic_id, thread_id, expanded, generation = {}, messages and "Messages" or "Topics", nil, nil, false, 0
	local function selected() return rows[vim.api.nvim_win_get_cursor(win)[1]] or {} end
	local function draw(data, cursor)
		local lines, highlights, topics, links, threads = {}, {}, {}, {}, {}
		rows = {}
		for _, topic in ipairs(data.topics) do
			topics[topic.id] = topic
			for _, id in ipairs(topic.threadIds) do links[id] = topic end
		end
		for _, thread in ipairs(data.threads) do threads[thread.threadId] = thread end
		local topic = topics[topic_id]
		local function add(value, hl, thread, subject)
			for _, line in ipairs(vim.split(value, "\n", { plain = true })) do
				lines[#lines + 1] = line
				rows[#lines] = { thread = thread, topic = subject or topic }
				highlights[#lines] = hl
			end
		end
		local function section(label, value)
			if value then add("\n" .. label, "Title"); add(value) end
		end
		local function worker(thread)
			local status = thread.offline and "Offline: " .. thread.status or thread.status
			if thread.archived then status = "Archived" end
			local linked = links[thread.threadId]
			local prefix = linked and view == "Threads" and ("#" .. linked.id .. "  ") or ""
			add(("  %-12s %s%s  ·  %s"):format(status, prefix, inline(thread.name), inline(thread.hostAlias)),
				thread.status == "Waiting" and "WarningMsg" or thread.status == "Stopped" and "Comment" or nil, thread, linked)
			if thread.error then add("    " .. thread.error, "DiagnosticError", thread, linked) end
			if topic then
				for _, branch in ipairs(thread.branches or {}) do
					add("    " .. branch.ref .. (branch.merged and " (merged)" or ""), "Comment", thread, linked)
				end
			end
		end
		local footer = " Enter open | b topics | t threads | m messages | R refresh | q back "
		if view == "Messages" then
			for _, post in ipairs(data.messages) do
				local thread, linked = threads[post.threadId], links[post.threadId]
				if (not topic or linked == topic) and (not thread_id or post.threadId == thread_id) then
					local name = thread and inline(thread.name) or post.threadId
					local report = post.kind == "report"
					local route = report and (name .. " -> Coordinator") or ("Coordinator -> " .. name)
					local kind = post.summary and "summary" or post.outcome or post.kind
					add(post.time:sub(1, 19):gsub("T", " ") .. "  " .. route .. "  ·  " .. kind,
						report and "Special" or "Function", thread, linked)
					add(post.text .. "\n", nil, thread, linked)
				end
			end
			if #lines == 0 then add("No recent messages.", "Comment") end
			footer = " Enter thread | m filter thread | M all messages | b topics | R refresh | q back "
		elseif view == "Threads" then
			table.sort(data.threads, function(a, b)
				local function rank(t) return t.archived and 4 or t.status == "Stopped" and 3 or t.status == "Waiting" and 1 or 2 end
				if rank(a) ~= rank(b) then return rank(a) < rank(b) end
				return a.name < b.name
			end)
			for _, thread in ipairs(data.threads) do worker(thread) end
			if #lines == 0 then add("No project threads.", "Comment") end
		elseif topic then
			add(("#%d  %s  ·  %s"):format(topic.id, inline(topic.title), topic.status), colors[topic.status] or "Title")
			section("Goal", topic.goal)
			section("Findings", topic.findings)
			section("Next", topic.next)
			for i = #topic.decisions, 1, -1 do
				local d = topic.decisions[i]
				add("\n" .. (d.resolution and "Previous decision" or "Decision required"), d.resolution and "Title" or "WarningMsg")
				add(d.question)
				if d.options then add(d.options) end
				add("Recommendation: " .. d.recommendation, "Special")
				if d.resolution then add("Decision: " .. d.resolution, "DiagnosticOk") end
			end
			add("\nThreads", "Title")
			if #topic.threadIds == 0 then add("  No linked threads.", "Comment") end
			for _, id in ipairs(topic.threadIds) do
				if threads[id] then worker(threads[id]) else add("  Unavailable  " .. id, "Comment") end
			end
			footer = " r reply | Enter thread | m messages | R refresh | q back "
		else
			local hidden = 0
			table.sort(data.topics, function(a, b)
				if a.status ~= b.status then return ranks[a.status] < ranks[b.status] end
				return a.updated > b.updated
			end)
			for _, item in ipairs(data.topics) do
				if not expanded and ranks[item.status] >= ranks.deferred then hidden = hidden + 1
				else
					local last = item.decisions[#item.decisions]
					local summary = last and not last.resolution and last.question or item.next or item.goal or item.findings
					add(("%-12s #%d  %s"):format(item.status, item.id, inline(item.title)), colors[item.status] or "Title", nil, item)
					if summary then add("    " .. inline(summary), nil, nil, item) end
					for _, id in ipairs(item.threadIds) do
						local t = threads[id]
						if t and not t.archived and t.status ~= "Stopped" then worker(t) end
					end
					add("", nil, nil, item)
				end
			end
			if #lines == 0 then add("No open topics. Use t for project threads or M for all messages.", "Comment") end
			if hidden > 0 then add("+ " .. hidden .. " deferred or done (a to show)", "Comment") end
			footer = " Enter details | r reply | t threads | m messages | a all | R refresh | q close "
		end
		local label = topic and (" / #" .. topic.id) or ""
		if thread_id and threads[thread_id] then label = label .. " / " .. inline(threads[thread_id].name) end
		vim.api.nvim_win_set_config(win, { title = " Project board / " .. view .. label .. " ", footer = footer })
		vim.bo[buf].modifiable = true
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
		vim.bo[buf].modifiable = false
		vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
		for i, group in pairs(highlights) do vim.api.nvim_buf_set_extmark(buf, ns, i - 1, 0, { line_hl_group = group }) end
		vim.api.nvim_win_set_cursor(win, { math.min(#lines, cursor or (view == "Messages" and #lines or 1)), 0 })
	end
	local function show(next_view, id, thread, cursor)
		view, topic_id, thread_id = next_view, id, thread
		rows = {}
		generation = generation + 1
		local ticket = generation
		hosts.hub_request("project.board", { projectId = project, messages = view == "Messages" }, function(ok, data)
			if not vim.api.nvim_win_is_valid(win) or ticket ~= generation then return end
			if not ok then close(); notify(data.message); return end
			draw(data, cursor)
		end)
	end
	local function bind(key, fn) vim.keymap.set("n", key, fn, { buffer = buf, silent = true }) end
	bind("q", function()
		if view == "Messages" and topic_id then show("Topic", topic_id)
		elseif view ~= "Topics" and not (messages and view == "Messages") then show("Topics")
		else close() end
	end)
	bind("<Esc>", close)
	bind("R", function() show(view, topic_id, thread_id, vim.api.nvim_win_get_cursor(win)[1]) end)
	bind("a", function() expanded = not expanded; show("Topics") end)
	bind("b", function() show("Topics") end)
	bind("t", function() show("Threads") end)
	bind("M", function() show("Messages") end)
	bind("m", function()
		local row = selected()
		show("Messages", row.topic and row.topic.id, row.thread and row.thread.threadId)
	end)
	bind("<CR>", function()
		local row = selected()
		if view == "Topics" and row.topic then show("Topic", row.topic.id)
		elseif row.thread then
			if row.thread.status == "Waiting for host" or row.thread.status == "Failed to start" then
				return notify(row.thread.error or row.thread.status)
			end
			local ok, err = hosts.open({ host_id = row.thread.hostId, thread_id = row.thread.threadId })
			if not ok then notify(err) end
		end
	end)
	bind("r", function()
		local topic = selected().topic
		if not topic then return notify("Select a topic first.") end
		if not reply then return notify("Reply from the coordinator's board (<leader>pp, then <leader>pb).") end
		local decision = topic.status == "needs input" and #topic.decisions or nil
		vim.ui.input({ prompt = "Reply to #" .. topic.id .. ": " }, function(answer)
			if answer and vim.trim(answer) ~= "" then reply(topic.id, decision, answer) end
		end)
	end)
	show(view)
end
return M
