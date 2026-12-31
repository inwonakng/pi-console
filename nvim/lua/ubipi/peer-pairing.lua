local confirm = require("ubipi.ui").confirm
local ui = require("ubipi.network-settings")
local M = {}
-- The receiving editor whose merge is still watched after its tab closes.
local receiver

-- An open picker covers the message area and closing it clears the message, so wait. Only the latest message matters.
local queued
local function announce(message, level)
	local scheduled = queued
	queued = { message, level }
	if scheduled then return end
	local function show()
		if vim.api.nvim_get_mode().mode:match("^[ct]") then return vim.defer_fn(show, 200) end
		local item = queued
		queued = nil
		require("ubipi.logs").notify(item[1], item[2], { show = true })
	end
	show()
end

-- Use the winner's entry when a previously merged machine or project is in both lists.
local function merge_rows(preview, winner)
	local local_wins = winner == preview.candidateHubs[1].hostId
	local first, second = preview["local"], preview.peer
	if not local_wins then first, second = second, first end
	local hosts, projects, host_ids, project_ids, addresses = {}, {}, {}, {}, {}
	for _, side in ipairs({ first, second }) do
		for _, host in ipairs(side.machines) do
			if not host_ids[host.hostId] then
				host_ids[host.hostId] = true
				if host.remote then addresses[host.remote] = true end
				hosts[#hosts + 1] = { id = host.hostId, name = host.alias, side = side }
			end
		end
		for _, project in ipairs(side.projects) do
			if not project_ids[project.id] then
				project_ids[project.id] = true
				projects[#projects + 1] = { id = project.id, name = project.name, side = side }
			end
		end
	end
	for _, side in ipairs({ first, second }) do
		for _, host in ipairs(side.pending) do
			if not addresses[host.remote] then
				addresses[host.remote] = true
				hosts[#hosts + 1] = { id = "pending:" .. host.remote, name = host.alias, side = side }
			end
		end
	end
	return hosts, projects
end

-- The service reports canonical HTTPS origins. A missing URL port means 443,
-- whereas a missing YAML port means the ubipi default.
local function fields(origin)
	if not origin then return { endpoint = "" } end
	local host, port = origin:match("^https?://(.-):(%d+)/?$")
	return { endpoint = host or origin:gsub("^https?://", ""):gsub("/$", ""), port = tonumber(port) or 443 }
end

function M.open(api, status, receive, endpoint)
	local title = receive and "Receive pairing" or "Add host"
	local editor = require("ubipi.config-editor")
	local kind = receive and "receive" or "add"
	local name = "ubipi://hosts/" .. kind .. ".yaml"
	if editor.focus(name) then return end
	local host = api.local_host()
	local urls = host and host.hello and host.hello.network and host.hello.network.urls or {}
	local entries = ui.entries(status)
	local own = vim.iter(entries):find(function(entry) return entry.hostId == status.self end)
	local buf, render, pair, merge, preview, hub, busy, submitted, close_menu, poll_error
	local known_merges = {}
	for _, entry in ipairs(status.registry.lineage) do known_merges[entry.mergeId] = true end
	local here = fields(own.remote or urls[1])
	local automatic = receive and not own.remote
	local instruction = "On the new host, run: ubipi server receive-pair"
	local text = "# Pairing lets you preview a network merge. Confirm only after comparing codes.\n"
	if automatic then
		text = text .. "# Write with :w to receive. The merge will use the address entered on the other machine.\n"
	else
		local config = receive and here or fields(endpoint)
		if not receive then
			text = text .. "# " .. instruction .. "\n"
			if not own.remote then config["local"] = here end
		end
		text = text .. "# Use a hostname or IP address. HTTPS port defaults to 8443.\n" .. editor.encode(config)
	end
	local host_renames, project_renames = vim.empty_dict(), vim.empty_dict()
	local function valid() return vim.api.nvim_buf_is_valid(buf) end
	local function error_(message)
		vim.notify(message, vim.log.levels.WARN, { title = title })
	end
	local function finished()
		return merge and vim.tbl_contains({ "installed", "failed", "idle", "recovered" }, merge.state)
	end
	-- The merge no longer needs this tab. Keep reporting it after the tab closes.
	local function background()
		if finished() then return false end
		return submitted or receive and receiver == buf and pair and (pair.state == "confirmed" or pair.state == "paired")
	end
	-- Without this, the other hub stays reserved until the preview expires.
	local function abandon(attempt)
		if receive or submitted or not attempt or attempt.state == "failed" then return end
		api.request("peer.pair.cancel", { id = attempt.id }, function() end, true)
	end
	local function applied(ok, result)
		busy = false
		if ok then pair = result end
		if not valid() and not background() then return abandon(ok and result) end
		if not ok then return error_(result.message) end
		if result.preview and not preview then
			preview = result.preview
		end
		render()
	end
	local function start(value, tick)
		if busy then return error_("Pairing request in progress") end
		if merge or pair and pair.state ~= "failed" then return render(true) end
		local function begin()
			if not valid() then return end
			if vim.api.nvim_buf_get_changedtick(buf) ~= tick then
				busy = false
				return error_("Addresses changed. Check them and write again to pair.")
			end
			busy, preview, hub = true, nil, nil
			host_renames, project_renames = vim.empty_dict(), vim.empty_dict()
			local payload = receive and { receive = true } or { receive = false, endpoint = value.endpoint, port = value.port or 8443 }
			api.request("peer.pair.start", payload, function(ok, result)
				if ok and valid() and vim.api.nvim_buf_get_changedtick(buf) == tick then vim.bo[buf].modified = false end
				applied(ok, result)
			end)
		end
		if automatic then return begin() end
		local address = receive and value or value["local"]
		if not address and not own.remote and not own.endpoint then return error_("Keep the suggested local endpoint or enter a reachable one here.") end
		if not address then return begin() end
		local port = address.port or 8443
		if (own.remote or own.endpoint) and here.endpoint == address.endpoint and (here.port or 8443) == port then return begin() end
		confirm("Set this machine's endpoint to " .. address.endpoint .. " on port " .. port .. "?", "Update endpoint and pair", function()
			if not valid() or vim.api.nvim_buf_get_changedtick(buf) ~= tick then return end
			local previous = own.remote
			own.remote, own.endpoint, own.port, busy = nil, address.endpoint, port, true
			api.request("hub.edit", { base = { group = status.registry.group, generation = status.registry.generation }, hosts = entries }, function(ok, result)
				if not ok then own.remote, own.endpoint, own.port, busy = previous, nil, nil, false; return error_(result.message) end
				here = address
				status.registry.generation = result.generation
				api.refresh()
				begin()
			end)
		end, "Go back")
	end
	buf = editor.open({ name = name, title = title, hint = ":w start pairing  :Pairing actions", schema = not automatic and kind,
		load = function() return text end, save = function(_, value)
			-- BufWriteCmd restores the editor window, so open pickers after it returns.
			local tick = vim.api.nvim_buf_get_changedtick(buf)
			vim.schedule(function()
				if vim.api.nvim_get_current_buf() == buf and vim.api.nvim_buf_get_changedtick(buf) == tick then
					start(value, tick)
				end
			end)
		end })
	if automatic then vim.bo[buf].modifiable = false end
	if receive then receiver = buf end
	vim.api.nvim_create_autocmd("BufWipeout", { buffer = buf, callback = function() abandon(pair) end })
	local function cancel()
		api.request("peer.pair.cancel", { id = pair.id }, applied)
	end
	local function hub_name() return host_renames[hub.hostId] or hub.alias end
	local function merge_summary()
		return ui.merge_status(merge, hub_name()) .. (merge.state == "installed" and " Hub: " .. hub_name() or "")
	end
	local function merge_update(result)
		local changed = not merge or merge.state ~= result.state or merge.message ~= result.message
		merge = result
		if not changed then return end
		if not finished() then return announce(merge_summary() .. (valid() and " Use :Pairing for details." or ""), "info") end
		local installed = merge.state == "installed"
		if close_menu then close_menu() end
		if valid() then
			local text = installed and "Done. Hub: " .. hub_name() or merge_summary()
			for _, win in ipairs(vim.fn.win_findbuf(buf)) do
				vim.wo[win].winbar = (" %s  %%#%s#%s%%*  :q close"):format(title, installed and "DiagnosticOk" or "WarningMsg",
					(text:gsub("%c", " "):gsub("%%", "%%%%")))
			end
		end
		announce(merge_summary(), installed and "success" or merge.state == "failed" and "warn" or "info")
		if merge.state ~= "failed" then api.refresh() end
	end
	-- The other machine runs the merge. This one only sees its network change.
	local function watch_network()
		local network = api.status()
		if not network then return end
		local registry = network.registry
		if vim.iter(registry.members):any(function(member) return member.hostId == pair.hostId end)
			and vim.iter(registry.lineage):any(function(entry) return not known_merges[entry.mergeId] end) then
			hub = vim.iter(registry.members):find(function(member) return member.hub end)
			merge_update({ state = network.mergeWaiting and "waiting" or "installed", actions = {} })
		end
	end
	local function plan(row)
		if not hub then
			row("Which hub should the merged network use?")
			row("Either choice merges all machines and projects from both networks.")
			for i, candidate in ipairs(preview.candidateHubs) do
				local action = i == 1 and "Keep this network's hub" or "Follow the other network's hub"
				row(action .. " (" .. candidate.alias .. ")", function()
					hub = candidate
					render(true)
				end)
			end
			return
		end
		local winner = hub.hostId
		row("Merge all listed machines and projects? All machines in both networks can control each other. Worker threads stay on their machines.")
		for _, key in ipairs({ "local", "peer" }) do
			local side = preview[key]
			row(key == "local" and "Your network" or "Other network", nil, "Title")
			for _, host in ipairs(side.machines) do
				row({ "Host", host.alias .. (host.hub and " [Hub]" or "") .. " | " .. (host.remote or "address not set") })
			end
			for _, host in ipairs(side.pending) do row({ "Waiting", host.alias .. " | " .. host.remote }) end
			if #side.projects == 0 then row("No projects.") end
			for _, project in ipairs(side.projects) do row({ "Project", (project.name or project.id) .. (project.archived and " [Archived]" or "") }) end
		end
		for _, project in ipairs(preview.sharedProjects) do
			row("Same project ID: " .. (project.localName or project.id) .. " / " .. (project.peerName or project.id)
				.. ". The selected hub keeps its copy; the other copy is backed up.", nil, "WarningMsg")
		end
		local blocked = false
		for _, blocker in ipairs(preview.blockers) do
			local losing = winner == preview.candidateHubs[1].hostId and "peer" or "local"
			if blocker.code ~= "running_coordinators" or blocker.side == losing then
				blocked = true; row(blocker.message, nil, "WarningMsg")
			end
		end
		local hosts, projects = merge_rows(preview, winner)
		local function names(items, renames, label, normalize)
			local counts = {}
			for _, item in ipairs(items) do
				local key = normalize(renames[item.id] or item.name or "")
				counts[key] = (counts[key] or 0) + 1
			end
			for _, item in ipairs(items) do
				local name = renames[item.id] or item.name or ""
				local clash = counts[normalize(name)] > 1 or name == ""
				if clash or renames[item.id] then
					blocked = blocked or clash
					row(label .. " in " .. (item.side == preview["local"] and "your" or "the other") .. " network: " .. name
						.. (clash and " (choose a distinct name)" or ""), function()
						ui.input("New " .. label:lower(), name, function(value) renames[item.id] = value; render(true) end)
					end, clash and "WarningMsg" or nil)
				end
			end
		end
		names(hosts, host_renames, "Host alias", function(value) return value end)
		names(projects, project_renames, "Project name", vim.fn.tolower)
		if not blocked then row("Add host using " .. (host_renames[winner] or hub.alias) .. " as hub", function()
			busy, submitted = true, true
			api.request("hub.merge.start", { id = pair.id, winner = winner, localGeneration = preview["local"].generation,
				peerGeneration = preview.peer.generation, hostRenames = host_renames, projectRenames = project_renames, confirmed = true }, function(ok, result)
				busy, submitted = false, ok
				if ok then return merge_update(result) end
				error_(result.message)
				if not valid() then abandon(pair) end
			end)
		end) end
		row("Change hub", function()
			hub = nil
			host_renames, project_renames = vim.empty_dict(), vim.empty_dict()
			render(true)
		end)
	end
	-- Picker callbacks still run in terminal mode, so menus the user asked for are manual.
	render = function(manual)
		if not valid() or busy then return end
		if not manual then
			if not merge and pair and (pair.state == "waiting" or pair.state == "confirmed") then
				return announce(title .. ": waiting for the other machine. Use :Pairing to cancel.", "info")
			end
			if receive and pair and pair.state == "paired" then
				return announce(title .. ": waiting for the other machine to finish the merge.", "info")
			end
			if vim.api.nvim_get_current_buf() ~= buf or vim.fn.mode() ~= "n" then
				return announce(title .. " updated. Use :Pairing in its tab to review.", "info")
			end
		end
		close_menu = ui.menu(title, function(row)
			if merge then
				if finished() then return row(merge_summary(), nil, merge.state == "installed" and "DiagnosticOk" or "WarningMsg") end
				row("Continue in background", function() end)
				ui.merge_actions(row, api.request, merge, merge_update, error_, hub_name())
			elseif preview and pair.state ~= "failed" then
				plan(row); row("Cancel pairing", cancel)
			elseif pair and pair.state == "compare" then
				row({ "Compare this code with the other machine", pair.code }, nil, "Title")
				row({ "Presented host ID", pair.hostId })
				if receive then
					row({ "Claimed hub", pair.claimedAlias .. " | " .. pair.claimedEndpoint })
					row({ "Your network", table.concat(pair.networkNames, ", ") })
					row(pair.consequence, nil, "WarningMsg")
				else
					row({ "Dialed address", pair.endpoint })
					row("Pairing lets you preview merging both networks. Compare the code before confirming.")
				end
				local id, code = pair.id, pair.code
				row("Codes match", function()
					busy = true
					api.request("peer.pair.confirm", { id = id, code = code }, applied)
				end)
				row("Decline pairing", cancel)
			elseif pair and pair.state ~= "failed" then
				if pair.state == "paired" then
					row("Waiting for the other machine to finish the merge.")
				else
					row(pair.state == "confirmed" and "Confirmed here. Waiting for the other machine or the merge preview."
						or receive and "Ready. Choose Add host on the other machine."
						or instruction)
					row("Cancel pairing", cancel)
				end
			else
				if pair and pair.message then row(pair.message, nil, "WarningMsg") end
				if not receive then row(instruction) end
				row(automatic and "Use :w to receive pairing." or "Check the addresses, then :w to start pairing.")
			end
		end)
	end
	vim.api.nvim_buf_create_user_command(buf, "Pairing", function() render(true) end, {})
	local function poll()
		if not valid() and not busy and not background() then return end
		if busy or finished() then -- Nothing to ask.
		elseif receive and pair and pair.state == "paired" then watch_network()
		elseif merge then
			local current = merge
			api.request("hub.merge.status", { id = pair.id }, function(ok, result)
				if current ~= merge then return end
				if ok then poll_error = nil; merge_update(result)
				elseif result.message ~= poll_error then poll_error = result.message; error_(poll_error) end
			end, true)
		elseif pair and pair.state ~= "failed" then
			api.request("peer.pair.status", { id = pair.id }, function(ok, result)
				if (valid() or background()) and not busy and not merge and (not ok or not vim.deep_equal(pair, result)) then applied(ok, result) end
			end, true)
		end
		vim.defer_fn(poll, 1000)
	end
	poll()
end

return M
