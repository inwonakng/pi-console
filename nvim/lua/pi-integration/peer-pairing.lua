local transport = require("pi-integration.service-connection")
local M = {}
local active_win, cancel_active
local cancelling = {}

function M.open(opts)
	if active_win and vim.api.nvim_win_is_valid(active_win) then
		vim.api.nvim_set_current_win(active_win)
		return
	end

	local exe = opts.channel == "dev" and "pi-console-dev" or "pi-console"
	local target = opts.endpoint(opts.remote)
	local function direct_origin(value)
		if not vim.startswith(value:lower(), "https://") then return end
		local ok, origin = pcall(opts.endpoint, value)
		if not ok or origin == target then return end
		local host = origin:match("^https://(%b[])") or origin:match("^https://([^:]+)")
		if host then host = host:gsub("%.$", "") end
		if not host or host == "localhost" or host:match("%.localhost$") or host == "localhost.localdomain"
			or host:match("^127%.") or host == "0.0.0.0" or host == "[::]" or host == "[::1]"
			or host:match("^%[::ffff:7f%x%x:") then return end
		return origin
	end

	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].bufhidden = "wipe"
	local width = math.max(1, math.min(88, vim.o.columns - 4))
	local height = math.max(1, math.min(17, vim.o.lines - 4))
	local win = vim.api.nvim_open_win(buf, true, {
		relative = "editor", width = width, height = height,
		row = math.max(0, math.floor((vim.o.lines - height) / 2) - 1),
		col = math.max(0, math.floor((vim.o.columns - width) / 2) - 1),
		style = "minimal", border = "rounded", title = " Pair host ", footer = " q / Esc: Cancel ",
	})
	active_win = win
	vim.wo[win].wrap, vim.wo[win].linebreak = true, true

	local phase, message, origin = "ready", "", nil
	local connection, attempt, starting, dismissed, receive, code
	local function command()
		if not origin then return end
		local arg = origin:match("^[%w.:/_%-]+$") and origin or vim.fn.shellescape(origin)
		return exe .. " server receive-pair --peer " .. arg
	end
	local function render()
		if dismissed then return end
		local lines = { "Pair with " .. opts.label .. " [" .. opts.channel .. "]", "" }
		if message ~= "" then
			vim.list_extend(lines, vim.split(message, "\n", { plain = true }))
			table.insert(lines, "")
		end
		if phase == "ready" then
			vim.list_extend(lines, {
				"On the other machine, run this command or choose Receive pairing in :PiHosts:", "",
				command() or ("No local HTTPS origin available yet. Check " .. exe .. " server status, then press e to enter it."), "",
				"[e] Edit this machine's HTTPS origin" .. (origin and "   [c] Copy command" or ""),
				"Use this machine's direct HTTPS origin and listener port, as registered and enabled on the other machine in the same channel. Don't use the WebUI proxy address.", "",
				"Then [s] Start pairing, or [r] Receive pairing to wait here instead.",
			})
		elseif phase == "compare" then
			vim.list_extend(lines, {
				"Pairing code: " .. code, "",
				"Compare with the other machine before confirming on both. A paired host can run commands as your user and approve browsers.", "",
				"[gY] Confirm with the code from the other machine",
			})
		end
		vim.bo[buf].modifiable = true
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
		vim.bo[buf].modifiable = false
		vim.api.nvim_win_set_cursor(win, { 1, 0 })
	end
	local function view(next_phase, text, next_code)
		if phase == next_phase and message == text and code == next_code then return end
		phase, message, code = next_phase, text, next_code
		render()
	end
	local function suggest_origin()
		if dismissed or origin then return end
		local network = opts.local_network()
		if not network then vim.defer_fn(suggest_origin, 400); return end
		for _, url in ipairs(network.urls or {}) do
			origin = direct_origin(url)
			if origin then
				if phase == "ready" then render() end
				return
			end
		end
	end

	local function close_connection()
		local opened = connection
		connection, attempt, starting = nil, nil, false
		if opened then
			cancelling[opened] = nil
			opened.close()
		end
	end
	local function cancel_attempt()
		if attempt and not connection.closed then
			connection.request("peer.pair.cancel", { id = attempt }, close_connection, true)
		elseif not starting then close_connection() end
	end
	local function dismiss()
		if dismissed then return end
		dismissed = true
		active_win, cancel_active = nil, nil
		-- If start was sent, wait for its ID before cancelling the server-side attempt.
		if connection then cancelling[connection] = true end
		cancel_attempt()
	end
	cancel_active = dismiss
	vim.api.nvim_create_autocmd("WinClosed", { pattern = tostring(win), once = true, callback = dismiss })
	vim.api.nvim_create_autocmd("BufWipeout", { buffer = buf, once = true, callback = dismiss })

	local function failed(text)
		close_connection()
		if not dismissed then view("ready", text) end
	end
	local function status(opened, ok, result)
		if connection ~= opened then return end
		if not ok then failed(result.message or "Pairing request failed."); return end
		if result.state == "failed" then failed(result.message or "Pairing failed."); return end
		if result.state == "paired" then
			close_connection()
			view("paired", "Paired with " .. opts.label)
			vim.api.nvim_win_set_config(win, { footer = " q / Esc: Close " })
			opts.on_paired()
			return
		elseif result.state == "compare" then
			view("compare", phase == "compare" and message or "", result.code)
		elseif result.state == "confirmed" then
			view("confirmed", "Waiting for confirmation on the other machine...")
		else
			view("waiting", receive and "Ready to receive pairing. Start pairing on the other machine."
				or "Waiting for a code. Set the other machine to Receive pairing first.")
		end
		local polled_phase = phase
		local function current() return connection == opened and not dismissed and phase == polled_phase end
		vim.defer_fn(function()
			if not current() then return end
			opened.request("peer.pair.status", { id = attempt }, function(success, reply)
				if current() then status(opened, success, reply) end
			end, true)
		end, 400)
	end
	local function start(as_receiver)
		if phase ~= "ready" or connection then return end
		receive = as_receiver
		view("opening", "Connecting to the local " .. opts.channel .. " server...")
		local opened
		-- Pairing administration always uses this machine's private Unix socket.
		opened = transport.open({}, function(record)
			if connection ~= opened then return end
			if record.type == "hello" then
				starting = true
				opened.request("peer.pair.start", { endpoint = opts.remote, receive = receive }, function(ok, result)
					starting = false
					if ok then attempt = result.id end
					if dismissed then cancel_attempt() else status(opened, ok, result) end
				end, true)
			elseif record.type == "disconnected" then
				failed("Local " .. opts.channel .. " server unavailable: " .. tostring(record.message))
			end
		end)
		connection = opened
	end
	local function map(key, description, handler)
		vim.keymap.set("n", key, handler, { buffer = buf, silent = true, desc = description })
	end
	map("s", "Start pairing", function() start(false) end)
	map("r", "Receive pairing", function() start(true) end)
	map("e", "Edit local HTTPS origin", function()
		if phase ~= "ready" then return end
		vim.ui.input({ prompt = "This machine's direct HTTPS origin as registered on the other machine: ", default = origin }, function(value)
			if not value or dismissed or phase ~= "ready" then return end
			local updated = direct_origin(vim.trim(value))
			if updated then origin, message = updated, ""
			else message = "Enter this machine's reachable HTTPS origin, including the port if needed." end
			render()
		end)
	end)
	map("c", "Copy receive-pair command", function()
		local text = phase == "ready" and command()
		if not text then return end
		vim.fn.setreg('"', text, "v")
		vim.fn.setreg("+", text, "v")
	end)
	map("gY", "Confirm host pairing with matching code", function()
		if phase ~= "compare" then return end
		local opened, shown = connection, code
		local ok, entered = pcall(vim.fn.inputsecret, "Code from the other machine (Enter to go back): ")
		if not ok or entered == "" or dismissed or opened ~= connection or phase ~= "compare" then return end
		if entered ~= shown then view("compare", "Codes differ. Cancel or check the code on the other machine.", shown); return end
		view("confirming", "Confirming matching code...")
		opened.request("peer.pair.confirm", { id = attempt, code = entered }, function(success, reply)
			if not dismissed then status(opened, success, reply) end
		end, true)
	end)
	local function close() vim.api.nvim_win_close(win, true) end
	map("q", "Cancel pairing", close)
	map("<Esc>", "Cancel pairing", close)
	render()
	suggest_origin()
end

vim.api.nvim_create_autocmd("VimLeavePre", { callback = function()
	if cancel_active then cancel_active() end
	-- Let pending start and cancel replies arrive before Neovim stops the bridge.
	if next(cancelling) then vim.wait(300, function() return next(cancelling) == nil end, 10) end
end })

return M
