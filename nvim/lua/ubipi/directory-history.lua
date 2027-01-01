local M = {}
local LIMIT = 10
local active
local editors = {}

-- Never use host paths for an Ex command typed inside the history split.
function M.completion_context()
	local cmd = vim.fn.getcmdtype()
	if cmd == "@" then return active end
	if cmd == "" then return editors[vim.api.nvim_get_current_buf()] end
end

local function add_recent(directories, path)
	if type(path) ~= "string" or path:sub(1, 1) ~= "/" or path:find("[%z\r\n]") then return end
	for i = #directories, 1, -1 do
		if directories[i] == path then table.remove(directories, i) end
	end
	directories[#directories + 1] = path
	if #directories > LIMIT then table.remove(directories, 1) end
end

local function recent_directories(paths)
	local directories = {}
	for _, path in ipairs(type(paths) == "table" and paths or {}) do add_recent(directories, path) end
	return directories
end

function M.newer_thread(row, previous)
	-- Subagents can run in temporary task worktrees, and coordinators in a private directory.
	return not row.parentThreadId and row.role ~= "coordinator" and not row.archived and (not previous or row.createdAt > previous.createdAt
		or row.createdAt == previous.createdAt and row.id < previous.id)
end

function M.default_cwd(rows, project_id)
	local newest, matching
	for _, row in ipairs(rows) do
		-- A directory that ubipi made for one thread is not offered to another.
		local own = not row.place
		if own and M.newer_thread(row, newest) then newest = row end
		if own and row.projectId == project_id and M.newer_thread(row, matching) then matching = row end
	end
	return matching and matching.cwd or newest and newest.cwd or "~/"
end

local function directory_error(message)
	if message:match("^resource_missing:") then return "Directory not found" end
	if message:match("^resource_denied:") then return "Directory inaccessible" end
	if message:match("^resource_type:") then return "Not a directory" end
	return (message:gsub("^resource_%w+:%s*", ""):gsub("%c", " "))
end

-- Neovim 0.13 no longer opens the command-line window from input().
local function edit_history(opts, draft, column, submit, input)
	local history = require("ubipi.frontend-store").load("owner-directory-history", vim.empty_dict())
	local lines = {}
	for _, path in ipairs(recent_directories(history[opts.key])) do
		if path ~= draft then lines[#lines + 1] = path end
	end
	lines[#lines + 1] = draft

	local parent = vim.api.nvim_get_current_win()
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
	local win = vim.api.nvim_open_win(buf, true, { split = "below", win = -1, height = math.min(#lines, LIMIT), style = "minimal" })
	vim.wo[win].winfixheight = true
	vim.wo[win].winfixbuf = true
	vim.wo[win].statusline = " Directory on " .. opts.label:gsub("%%", "%%%%") .. "  <Enter> use  <C-c> edit prompt  <C-o> browse  :q cancel"
	vim.api.nvim_win_set_cursor(win, { #lines, column })
	editors[buf] = { request = opts.request, current = opts.current }
	vim.api.nvim_create_autocmd("BufWipeout", { buffer = buf, once = true, callback = function() editors[buf] = nil end })

	local function finish(action)
		if vim.api.nvim_get_current_buf() ~= buf then return end
		local path = vim.api.nvim_get_current_line()
		vim.cmd("stopinsert")
		vim.api.nvim_win_close(win, true)
		if vim.api.nvim_win_is_valid(parent) then vim.api.nvim_set_current_win(parent) end
		if action == "prompt" then input(path) else submit(path, action == "browse") end
	end
	-- Blink accepts a selected completion before falling back to the insert mapping.
	for key, action in pairs({ ["<CR>"] = "submit", ["<C-c>"] = "prompt", ["<C-o>"] = "browse" }) do
		vim.keymap.set({ "n", "i" }, key, function() finish(action) end, { buffer = buf })
	end
end

-- Owner directories are display strings here, never arguments to local fs helpers.
function M.owner_input(opts, on_choice)
	local store = require("ubipi.frontend-store")
	local input
	local function current()
		if opts.current() then return true end
		require("ubipi.logs").notify("Host connection changed; directory selection cancelled", vim.log.levels.WARN)
		return false
	end
	local function read_directory(path, offset, on_success)
		opts.request({ path = path, offset = offset }, function(ok, page)
			if not current() then return end
			if ok then on_success(page); return end
			local message = page.message or "Directory unavailable"
			require("ubipi.logs").add("warn", message)
			input(path, directory_error(message))
		end)
	end
	local function choose(page)
		local path = page.path
		local ok_history, history_err = store.update("owner-directory-history", vim.empty_dict(), function(data)
			local directories = recent_directories(data[opts.key])
			add_recent(directories, path)
			data[opts.key] = directories
			return true
		end)
		if not ok_history then require("ubipi.logs").notify(tostring(history_err), vim.log.levels.WARN) end
		on_choice(path)
	end
	local function browse(page)
		local choices = { { label = "Use " .. page.path, use = true }, { label = "Enter another path", input = true } }
		local parent = page.path:match("^(.*)/[^/]+$")
		if parent then table.insert(choices, { label = "Parent directory", path = parent == "" and "/" or parent }) end
		for _, directory in ipairs(page.entries) do table.insert(choices, { label = directory, path = directory }) end
		if page.nextOffset and page.nextOffset ~= vim.NIL then table.insert(choices, { label = "More directories", offset = page.nextOffset }) end
		vim.ui.select(choices, { prompt = "Directory on " .. opts.label, format_item = function(item) return item.label end }, function(choice)
			if not choice or not current() then return end
			if choice.use then choose(page)
			elseif choice.input then input(page.path)
			else read_directory(choice.path or page.path, choice.offset or 0, browse) end
		end)
	end
	local function submit(path, browsing)
		if path ~= "" and current() then read_directory(path, 0, browsing and browse or choose) end
	end
	-- Native input() blocks the bridge's stdout callback. Return from it first
	-- so the same bridge can deliver completion replies, including on retries.
	input = vim.schedule_wrap(function(default, warning)
		if not current() then return end
		local context = { request = opts.request, current = opts.current }
		active = context
		local buf = vim.api.nvim_get_current_buf()
		local previous, mappings = {}, {}
		local action, column
		local function bind(key, name)
			previous[key] = vim.fn.maparg(key, "c", false, true)
			mappings[key] = function()
				if M.completion_context() ~= context then return key end
				action, column = name, vim.fn.getcmdpos() - 1
				return "<CR>"
			end
			vim.keymap.set("c", key, mappings[key], { buffer = buf, expr = true })
		end
		local function cleanup()
			if active == context then active = nil end
			if not vim.api.nvim_buf_is_valid(buf) then return end
			vim.api.nvim_buf_call(buf, function()
				for key, callback in pairs(mappings) do
					local mapping = vim.fn.maparg(key, "c", false, true)
					if mapping.buffer == 1 and mapping.callback == callback then
						vim.keymap.del("c", key, { buffer = buf })
						if previous[key].buffer == 1 then vim.fn.mapset("c", false, previous[key]) end
					end
				end
			end)
		end
		bind("<C-o>", "browse")
		bind("<C-f>", "history")
		-- The preceding fzf picker can leave insertion pending across native input().
		vim.cmd("stopinsert")
		local prompt = "Directory on " .. opts.label .. " (Ctrl-f history, Ctrl-o browse): "
		if warning then prompt = "[" .. warning .. "] " .. prompt end
		local ok, err = pcall(vim.ui.input, { prompt = prompt, default = default }, function(path)
			cleanup()
			if not path then return end
			if action == "history" then
				if current() then edit_history(opts, path, column, submit, input) end
			else submit(path, action == "browse") end
		end)
		if not ok then cleanup(); error(err) end
	end)
	input(opts.default)
end
return M
