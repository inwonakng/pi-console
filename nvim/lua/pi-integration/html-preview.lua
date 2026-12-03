local M = {}
local api = vim.api
local uv = vim.uv
local states, failed, cursor_rows = {}, {}, {}
local running, watching, fence_query
local root = vim.fs.normalize(vim.fs.dirname(debug.getinfo(1, "S").source:sub(2)) .. "/../..")
local helper = root .. "/scripts/render-html-preview.mjs"
local cache = vim.fn.stdpath("cache") .. "/html-preview"
local image

-- Inspect only contiguous assistant text (before adding transcript headings or
-- activity rows). Markdown's parser keeps examples inside other fences inert.
function M.collect(text, lines, offset, blocks)
	if not text:find("html preview", 1, true) then return end
	local ok, parser = pcall(vim.treesitter.get_string_parser, text, "markdown")
	if not ok then return end
	fence_query = fence_query or vim.treesitter.query.parse("markdown", "(fenced_code_block) @fence")
	for _, node in fence_query:iter_captures(parser:parse()[1]:root(), text) do
		local first, last, content
		for child in node:iter_children() do
			if child:type() == "fenced_code_block_delimiter" then
				if first then last = child else first = child end
			elseif child:type() == "code_fence_content" then
				content = child
			end
		end
		if last then
			local open, col, _, after_open = first:range()
			local close, close_col = last:range()
			local indent, marker = lines[open + 1]:sub(col + 1, after_open):match("^( *)([`~]+)$")
			local closing = lines[close + 1]:sub(close_col + 1):gsub("\r$", ""):match("^ ? ? ?([`~]+) *$")
			if marker and #indent <= 3 and closing and vim.startswith(closing, marker)
				and vim.trim(lines[open + 1]:sub(after_open + 1)) == "html preview" then
				local starts = {}
				if content then
					local row, start = content:start()
					starts[row] = start
					for child in content:iter_children() do
						local continuation, finish = child:end_()
						if child:type() == "block_continuation" then starts[continuation] = finish end
					end
				end
				local body, size = {}, 0
				for row = open + 1, close - 1 do
					local line = lines[row + 1]:sub((starts[row] or 0) + 1):gsub("\r$", "")
					if marker:sub(1, 1) == "`" then line = line:gsub("^" .. indent, "", 1) end
					size = size + #line + (#body > 0 and 1 or 0)
					if size > 65536 then break end
					body[#body + 1] = line
				end
				if size <= 65536 then
					blocks[#blocks + 1] = { row = offset + open, last = offset + close, html = table.concat(body, "\n") }
				end
			end
		end
	end
end

local function browser()
	local os = uv.os_uname()
	local platform = ({ Linux = { x86_64 = "linux64", aarch64 = "linux-arm64", arm64 = "linux-arm64" },
		Darwin = { x86_64 = "mac-x64", arm64 = "mac-arm64" } })[os.sysname]
	platform = platform and platform[os.machine]
	if platform then
		local version = vim.fn.readfile(root .. "/scripts/chrome-headless-shell-version", "", 1)[1]
		local data = vim.env.XDG_DATA_HOME
		if not data or data == "" then data = vim.env.HOME .. "/.local/share" end
		local path = data .. "/pi-console-shared/chrome-headless-shell/" .. version
			.. "/chrome-headless-shell-" .. platform .. "/chrome-headless-shell"
		if vim.fn.executable(path) == 1 then return path end
	end
	for _, name in ipairs({ "chrome-headless-shell", "chromium", "chromium-browser", "google-chrome",
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" }) do
		if vim.fn.executable(name) == 1 then return vim.fn.exepath(name) end
	end
end

local function show(state)
	local buf, win = state.buf, state.win
	if not api.nvim_buf_is_loaded(buf) or api.nvim_buf_get_changedtick(buf) ~= state.tick then return end
	if not win or not api.nvim_win_is_valid(win) or api.nvim_win_get_buf(win) ~= buf then
		win = vim.fn.win_findbuf(buf)[1]
		if not win then return end
	end
	local columns = math.max(1, api.nvim_win_get_width(win) - vim.fn.getwininfo(win)[1].textoff)
	local available = image.supported()
	local width = available and math.min(800, math.max(1, math.floor(columns * image.cell_size())))
	local theme = vim.o.background == "light" and "light" or "dark"
	local pending
	for _, block in pairs(state.blocks) do
		if block.theme ~= theme or block.width ~= width or block.columns ~= columns then
			image.clear(block.handle)
			block.handle = nil
			block.theme, block.width, block.columns = theme, width, columns
			block.path = width and cache .. "/" .. vim.fn.sha256(theme .. ":" .. width .. ":" .. block.html) .. ".png"
		end
		if block.path and not block.expanded and not block.handle and not failed[block.path] then
			if uv.fs_stat(block.path) then
				vim.wo[win].conceallevel = 2
				block.handle = image.place(buf, {
					path = block.path, anchor_row = block.row, scale = 0.5, max_width = columns,
					conceal = { start_row = block.row + 1, end_row = block.last },
				})
			else
				pending = pending or block
			end
		end
	end
	return pending
end

local function refresh()
	local next_job
	for _, state in pairs(states) do
		local pending = show(state)
		next_job = next_job or pending
	end
	if not next_job or running then return end
	local chrome = browser()
	if not chrome or vim.fn.executable("node") ~= 1 then return end
	local path = next_job.path
	local temp = path .. "." .. uv.os_getpid() .. ".tmp"
	local function finish(ok)
		if not ok then
			failed[path] = true
			uv.fs_unlink(temp)
		end
		running = false
		refresh()
		vim.cmd("redraw")
	end
	running = true
	local ok = pcall(function()
		vim.fn.mkdir(cache, "p", 448)
		vim.system({ "node", helper, chrome, temp, next_job.theme, tostring(next_job.width) }, {
			stdin = next_job.html, timeout = 15000,
		}, vim.schedule_wrap(function(result)
			finish(result.code == 0 and uv.fs_rename(temp, path))
		end))
	end)
	if not ok then vim.schedule(function() finish(false) end) end
end

local function watch()
	if watching then return end
	watching = true
	local group = api.nvim_create_augroup("PiHtmlPreview", { clear = true })
	api.nvim_create_autocmd({ "WinResized", "VimResized", "BufWinEnter", "UIEnter" }, {
		group = group, callback = function() vim.schedule(refresh) end,
	})
	api.nvim_create_autocmd("OptionSet", {
		group = group, pattern = "background", callback = function() vim.schedule(refresh) end,
	})
	-- Concealed source lines are still cursor targets; jump past them in the
	-- direction of travel so the cursor never lands under the image.
	api.nvim_create_autocmd("CursorMoved", {
		group = group, callback = function(event)
			local state = states[event.buf]
			if not state then return end
			local win = api.nvim_get_current_win()
			local row = api.nvim_win_get_cursor(win)[1] - 1
			local previous = cursor_rows[win]
			cursor_rows[win] = row
			for _, block in pairs(state.blocks) do
				if block.handle and row > block.row and row <= block.last then
					local target = block.row
					if previous and previous < row and block.last + 1 < api.nvim_buf_line_count(event.buf) then
						target = block.last + 1
					end
					cursor_rows[win] = target
					api.nvim_win_set_cursor(win, { target + 1, 0 })
					return
				end
			end
		end,
	})
	api.nvim_create_autocmd("WinClosed", {
		group = group, callback = function(event) cursor_rows[tonumber(event.match)] = nil end,
	})
	api.nvim_create_autocmd({ "BufUnload", "BufWipeout" }, {
		group = group, callback = function(event)
			local state = states[event.buf]
			if not state then return end
			for _, block in pairs(state.blocks) do image.clear(block.handle) end
			states[event.buf] = nil
		end,
	})
end

function M.render(buf, win, blocks)
	local old = states[buf]
	if not old and not (blocks and #blocks > 0) then return end
	image = image or require("terminal_image")
	local current = {}
	for _, block in ipairs(blocks or {}) do
		local previous = old and old.blocks[block.row]
		if previous and previous.last == block.last and previous.html == block.html then
			current[block.row] = previous
		else
			current[block.row] = vim.deepcopy(block)
		end
	end
	for row, previous in pairs(old and old.blocks or {}) do
		if previous ~= current[row] then image.clear(previous.handle) end
	end
	states[buf] = next(current) and { buf = buf, win = win, blocks = current, tick = api.nvim_buf_get_changedtick(buf) } or nil
	watch()
	refresh()
end

function M.toggle()
	local win = api.nvim_get_current_win()
	local state = states[api.nvim_get_current_buf()]
	local block = state and state.blocks[api.nvim_win_get_cursor(win)[1] - 1]
	if not block or not (block.handle or block.expanded) then return false end
	if api.nvim_buf_get_changedtick(state.buf) ~= state.tick then return false end
	block.expanded = not block.expanded
	if block.expanded then
		image.clear(block.handle)
		block.handle = nil
	else
		refresh()
	end
	return true
end

return M
