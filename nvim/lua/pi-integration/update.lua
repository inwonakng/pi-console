local update_buf
return function(relaunch)
	if update_buf and vim.api.nvim_buf_is_valid(update_buf) then
		local win = vim.fn.bufwinid(update_buf)
		if win ~= -1 then vim.api.nvim_set_current_win(win) else vim.cmd("sbuffer " .. update_buf) end
		return
	end
	vim.cmd("botright 14new")
	local buf = vim.api.nvim_get_current_buf()
	update_buf = buf
	local job = vim.fn.jobstart({ vim.fs.joinpath(vim.g.pi_console_root, "bin/pi-console"), "update" }, {
		term = true,
		on_exit = vim.schedule_wrap(function(_, code)
			update_buf = nil
			if code ~= 0 or not vim.api.nvim_buf_is_valid(buf) then return end
			vim.ui.select({ "Relaunch", "Later" }, { prompt = "Servers updated. Relaunch this frontend on the selected build?" }, function(choice)
				if choice == "Relaunch" then relaunch(true) end
			end)
		end),
	})
	if job <= 0 then update_buf = nil; vim.notify("Could not launch updater", vim.log.levels.ERROR); return end
	vim.cmd("startinsert")
end
