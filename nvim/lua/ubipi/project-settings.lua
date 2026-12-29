-- A settings buffer is a form until the user asks for YAML. Both views use
-- the same draft, revision checks and :w handler in projects.lua.
local hosts = require("ubipi.service-hosts")
local colors = require("ubipi.project-colors")
local ns = vim.api.nvim_create_namespace("ubipi-project-settings")
local M = {}

local function pick(prompt, items, callback)
	vim.ui.select(items, { prompt = prompt, ubipi_select_layout = "compact",
		format_item = function(item) return item.label or item end }, function(item)
		if item then callback(item) end
	end)
end

local function input(label, default, callback)
	vim.ui.input({ prompt = label .. ": ", default = default }, function(value)
		if value then callback(vim.trim(value)) end
	end)
end

local function detect_remote(done, current, notify)
	local choices = {}
	for _, host in ipairs(hosts.identified()) do
		if host.connected then
			table.insert(choices, { label = host.alias .. (host.remote and "" or " (local)"), host = host })
		end
	end
	if #choices == 0 then return notify("Connect to the host with your existing checkout first") end
	pick("Read Git origin on which host?", choices, function(item)
		local host = item.host
		if not host.connected then return notify("Host disconnected") end
		local connection, epoch = host.connection, host.hello.serviceEpoch
		local function connected() return current() and host.connected and host.connection == connection and host.hello.serviceEpoch == epoch end
		local function request(query, callback)
			connection.request("host.directories", vim.tbl_extend("force", query, { serviceEpoch = epoch }), callback)
		end
		require("ubipi.directory-history").owner_input({ label = host.alias,
			key = host.host_id, default = "~/",
			current = connected, request = request }, function(path)
			request({ path = path, origin = true }, function(ok, page)
				if not connected() then return end
				if not ok then return notify(page.message) end
				if not page.origin then return notify("No usable Git origin found. Enter a remote URL instead.") end
				done(page.origin)
			end)
		end)
	end)
end

function M.open(buf, project, raw, notify)
	local draft = vim.deepcopy(project)
	local actions, render
	local storage = {}
	local _, _, hub = hosts.projects()
	local function current() return vim.api.nvim_buf_is_valid(buf) and not vim.bo[buf].modifiable end
	local function changed()
		if current() then render(); vim.bo[buf].modified = true end
	end
	local function edit_tools()
		local choices = { { label = "Edit list..." }, { label = "Use default tools", reset = true } }
		local suggestions = draft.toolSuggestions or {}
		for _, name in ipairs(vim.fn.sort(vim.tbl_keys(suggestions))) do
			table.insert(choices, { name = name, label = name .. "  " .. suggestions[name] })
		end
		pick("Tools", choices, function(item)
			if item.reset then draft.tools = {}; return changed() end
			if not item.name then
				return input("Tool names or +/- adjustments", table.concat(draft.tools, " "), function(value)
					draft.tools = vim.split(value, "[,%s]+", { trimempty = true }); changed()
				end)
			end
			local modes = { "Remove entry" }
			local first = draft.tools[1]
			if not first or first:match("^[+-]") then vim.list_extend(modes, { "+" .. item.name, "-" .. item.name }) end
			if not first or not first:match("^[+-]") then table.insert(modes, item.name) end
			pick("Adjust defaults (+/-) or list only selected tools", modes, function(mode)
				draft.tools = vim.tbl_filter(function(t) return t:gsub("^[+-]", "") ~= item.name end, draft.tools)
				if mode ~= "Remove entry" then table.insert(draft.tools, mode) end
				changed()
			end)
		end)
	end
	render = function()
		local lines, highlights = {}, {}
		actions = {}
		local function row(label, value, action, hl)
			local prefix = value and ("  %-15s "):format(label) or "  " .. label
			table.insert(lines, prefix .. (value or ""))
			actions[#lines] = action
			table.insert(highlights, { hl or (action and not value and "Special" or value and "Identifier" or "Title"), #prefix })
		end
		if hub then row("Hub", hub.alias, nil, "Comment") end
		row("Name", draft.name, function() input("Project name", draft.name, function(value) draft.name = value; changed() end) end)
		row("Color", draft.color, function()
			colors.pick(draft.name, draft.color, function(_, err) notify(err) end, function(value) draft.color = value; changed() end)
		end, colors.highlight(draft.color))
		row("Integration", draft.merge, function()
			pick("Integration for coordinator threads", { "ask", "allowed", "allowed-push" }, function(value) draft.merge = value; changed() end)
		end)
		row("Tools", #draft.tools == 0 and "Defaults" or table.concat(draft.tools, ", "), edit_tools)
		row("Repositories (private checkouts)")
		for index, repo in ipairs(draft.repos) do
			row("Remote " .. index, repo.remote, function()
				input("Git remote URL", repo.remote, function(value)
					if value ~= "" and value ~= repo.remote then repo.remote = value; changed() end
				end)
			end)
			row("Remove repository", nil, function() table.remove(draft.repos, index); changed() end, "WarningMsg")
		end
		local function add(remote)
			if current() and remote ~= "" then table.insert(draft.repos, { remote = remote }); changed() end
		end
		row("+ Add remote URL", nil, function() input("Git remote URL", "", add) end)
		row("+ Read origin from local checkout", nil, function() detect_remote(add, current, notify) end)
		row("Measure project storage", nil, function()
			storage = {}
			local results = storage
			for _, host in ipairs(hosts.identified()) do
				local entry = { name = host.alias, size = host.connected and "Measuring..." or "Offline" }
				table.insert(results, entry)
				if host.connected then
					host.connection.request("project.storage", { projectId = project.projectId, serviceEpoch = host.hello.serviceEpoch }, function(ok, result)
						if results ~= storage or not current() then return end
						local function size(bytes)
							if bytes < 1024 then return bytes .. " B" end
							if bytes < 1048576 then return ("%.1f KiB"):format(bytes / 1024) end
							return ("%.1f MiB"):format(bytes / 1048576)
						end
						entry.size = ok and (result.replication or "Repositories: " .. size(result.bytes)) or "Unavailable"
						if ok and result.replication then
							entry.details = { { "Settings and instructions", size(result.settings) }, { "Memory", size(result.memory) },
								{ "Coordinator history", size(result.history) }, { "Project data", size(result.settings + result.memory + result.history) },
								{ "Managed repositories", size(result.bytes) } }
						end
						render()
					end)
				end
			end
			render()
		end)
		for _, entry in ipairs(storage) do
			row(entry.name, entry.size, nil, "Comment")
			for _, detail in ipairs(entry.details or {}) do row("  " .. detail[1], detail[2], nil, "Comment") end
		end
		row("Edit as YAML", nil, raw)
		local modified = vim.bo[buf].modified
		vim.bo[buf].modifiable = true
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
		vim.bo[buf].modifiable = false
		vim.bo[buf].modified = modified
		vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
		for i, mark in ipairs(highlights) do
			vim.api.nvim_buf_set_extmark(buf, ns, i - 1, 0, { end_col = mark[2], hl_group = mark[1] })
		end
	end
	vim.bo[buf].filetype = "ubipi-project-settings"
	vim.keymap.set("n", "<CR>", function()
		local action = actions[vim.fn.line(".")]
		if action then action() end
	end, { buffer = buf, desc = "Edit setting" })
	render()
	vim.bo[buf].modified = false
	return { draft = draft, close = function()
		vim.bo[buf].modifiable = true
		vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
		vim.keymap.del("n", "<CR>", { buffer = buf })
	end }
end

return M
