local M = {}
local LIMIT = 10
local active

-- Only this prompt (including its command-line history window) uses owner paths.
function M.completion_context()
	if active and (vim.fn.getcmdtype() == "@" or vim.fn.getcmdwintype() == "@") then return active end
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

function M.default_cwd(rows, group)
	local newest, matching
	local function later(row, previous)
		return not previous or row.createdAt > previous.createdAt or row.createdAt == previous.createdAt and row.id < previous.id
	end
	for _, row in ipairs(rows) do
		if not row.archived then
			if later(row, newest) then newest = row end
			if row.group == group and later(row, matching) then matching = row end
		end
	end
	return matching and matching.cwd or newest and newest.cwd or "~/"
end

-- Owner directories are display strings here, never arguments to local fs helpers.
function M.owner_input(opts, on_choice)
	local store = require("pi-integration.frontend-store")
	local browse, input
	local function current()
		if opts.current() then return true end
		require("pi-integration.logs").notify("Host connection changed; directory selection cancelled", vim.log.levels.WARN)
		return false
	end
	local function choose(path)
		local ok_history, history_err = store.update("owner-directory-history", vim.empty_dict(), function(data)
			local directories = recent_directories(data[opts.key])
			add_recent(directories, path)
			data[opts.key] = directories
			return true
		end)
		if not ok_history then require("pi-integration.logs").notify(tostring(history_err), vim.log.levels.WARN) end
		on_choice(path)
	end
	input = function(default)
		local context = { request = opts.request, current = opts.current }
		active = context
		local buf = vim.api.nvim_get_current_buf()
		local previous = vim.fn.maparg("<C-o>", "c", false, true)
		local function browse_key()
			if active ~= context or vim.fn.getcmdtype() ~= "@" then return "<C-o>" end
			context.browse = true
			return "<CR>"
		end
		local autocmd = vim.api.nvim_create_autocmd("CmdwinEnter", {
			pattern = "@",
			callback = function(event)
				local draft = vim.api.nvim_buf_get_lines(event.buf, -2, -1, false)[1] or ""
				local history = store.load("owner-directory-history", vim.empty_dict())
				local lines = {}
				for _, path in ipairs(recent_directories(history[opts.key])) do
					if path ~= draft then lines[#lines + 1] = path end
				end
				lines[#lines + 1] = draft
				local column = vim.api.nvim_win_get_cursor(0)[2]
				vim.api.nvim_buf_set_lines(event.buf, 0, -1, false, lines)
				vim.api.nvim_win_set_cursor(0, { #lines, math.min(column, #draft) })
				vim.api.nvim_win_set_height(0, #lines)
			end,
		})
		local function cleanup()
			if active == context then active = nil end
			if autocmd then vim.api.nvim_del_autocmd(autocmd); autocmd = nil end
			if vim.api.nvim_buf_is_valid(buf) then
				vim.api.nvim_buf_call(buf, function()
					local mapping = vim.fn.maparg("<C-o>", "c", false, true)
					if mapping.buffer == 1 and mapping.callback == browse_key then
						vim.keymap.del("c", "<C-o>", { buffer = buf })
						if previous.buffer == 1 then vim.fn.mapset("c", false, previous) end
					end
				end)
			end
		end
		-- Browsing belongs to the prompt, independent of completion's mode hooks.
		vim.keymap.set("c", "<C-o>", browse_key, { buffer = buf, expr = true, desc = "Browse host directories" })
		-- The preceding fzf picker can leave insertion pending across native input().
		vim.cmd("stopinsert")
		local ok, err = pcall(vim.ui.input, {
			prompt = "Directory on " .. opts.label .. " (Ctrl-o browse): ", default = default,
		}, function(path)
			cleanup()
			if not path or path == "" or not current() then return end
			if context.browse then browse(path, 0); return end
			opts.request({ path = path, offset = 0 }, function(valid, page)
				if not current() then return end
				if valid then choose(page.path)
				else require("pi-integration.logs").notify(page.message or "Directory unavailable", vim.log.levels.WARN); input(path) end
			end)
		end)
		if not ok then cleanup(); error(err) end
	end
	browse = function(path, offset)
		if not current() then return end
		opts.request({ path = path, offset = offset }, function(ok, page)
			if not current() then return end
			if not ok then require("pi-integration.logs").notify(page.message or "Directory unavailable", vim.log.levels.WARN); input(path); return end
			local choices = { { label = "Use " .. page.path, use = true }, { label = "Enter another path", input = true } }
			if page.path ~= "/" then table.insert(choices, { label = "Parent directory", path = page.path:match("^(.*)/[^/]+$") == "" and "/" or page.path:match("^(.*)/[^/]+$") }) end
			for _, directory in ipairs(page.entries or {}) do table.insert(choices, { label = directory, path = directory }) end
			if page.nextOffset and page.nextOffset ~= vim.NIL then table.insert(choices, { label = "More directories", offset = page.nextOffset }) end
			vim.ui.select(choices, { prompt = "Directory on " .. opts.label, format_item = function(item) return item.label end }, function(choice)
				if not choice or not current() then return end
				if choice.use then
					choose(page.path)
				elseif choice.input then input(page.path)
				else browse(choice.path or page.path, choice.offset or 0) end
			end)
		end)
	end
	input(opts.default)
end
return M
