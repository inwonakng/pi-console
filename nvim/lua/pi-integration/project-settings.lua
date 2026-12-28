-- A settings buffer is a form until the user asks for YAML. Both views use
-- the same draft, revision checks and :w handler in projects.lua.
local hosts = require("pi-integration.service-hosts")
local colors = require("pi-integration.project-colors")
local ns = vim.api.nvim_create_namespace("pi-project-settings")
local M = {}

local function pick(prompt, items, callback)
	vim.ui.select(items, { prompt = prompt, pi_select_layout = "compact",
		format_item = function(item) return item.label or item end }, function(item)
		if item then callback(item) end
	end)
end

local function input(label, default, callback)
	vim.ui.input({ prompt = label .. ": ", default = default }, function(value)
		if value then callback(vim.trim(value)) end
	end)
end

local function alias(id)
	local host = id and hosts.find(id)
	return host and host.alias or id or "Default"
end

local function pick_host(label, optional, callback)
	local choices = optional and { { label = "Default" } } or {}
	for _, host in ipairs(hosts.identified()) do
		table.insert(choices, { label = host.alias .. "  " .. host.host_id:sub(1, 8), host = host })
	end
	pick(label, choices, function(item) callback(item.host) end)
end

local function checkout(host, repo, current, changed)
	local id = host.host_id
	local function set(path, origin)
		if not current() then return end
		repo.paths[id] = path
		if repo.remote == "" and origin then repo.remote = origin end
		changed()
	end
	if not host.connected then return input("Absolute path on " .. host.alias, repo.paths[id] or "", set) end
	local connection, epoch = host.connection, host.hello.serviceEpoch
	local function connected() return current() and host.connected and host.connection == connection and host.hello.serviceEpoch == epoch end
	require("pi-integration.directory-history").owner_input({ label = host.alias,
		key = (vim.env.PI_CONSOLE_CHANNEL or "stable") .. "/" .. id, default = repo.paths[id] or "~/",
		current = connected, request = function(query, callback)
			connection.request("host.directories", vim.tbl_extend("force", query, { serviceEpoch = epoch }), callback)
		end }, function(path)
		if repo.remote ~= "" then return set(path) end
		connection.request("host.directories", { serviceEpoch = epoch, path = path, origin = true }, function(ok, page)
			if connected() then set(path, ok and page.origin) end
		end)
	end)
end

function M.open(buf, project, raw, notify)
	local draft = vim.deepcopy(project)
	local actions, render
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
			table.insert(highlights, { hl or (value and "Identifier" or "Title"), #prefix })
		end
		row("Name", draft.name, function() input("Project name", draft.name, function(value) draft.name = value; changed() end) end)
		row("Color", draft.color, function()
			colors.pick(draft.name, draft.color, function(_, err) notify(err) end, function(value) draft.color = value; changed() end)
		end, colors.highlight(draft.color))
		row("Merge", draft.merge, function()
			pick("Integration for coordinator threads", { "ask", "allowed", "allowed-push" }, function(value) draft.merge = value; changed() end)
		end)
		row("Tools", #draft.tools == 0 and "Defaults" or table.concat(draft.tools, ", "), edit_tools)
		for index, repo in ipairs(draft.repos) do
			row("Repository " .. index, nil, nil, "Title")
			row("Remote", repo.remote ~= "" and repo.remote or "Enter URL or add a checkout", function()
				input("Git remote", repo.remote, function(value) repo.remote = value; changed() end)
			end)
			for _, key in ipairs({ "host", "checks" }) do
				local label = key == "host" and "Thread host" or "Checks host"
				row(label, alias(repo[key]), function()
					pick_host(label, true, function(host) repo[key] = host and host.host_id; changed() end)
				end)
			end
			for _, id in ipairs(vim.fn.sort(vim.tbl_keys(repo.paths))) do
				row(alias(id), repo.paths[id], function()
					pick(alias(id), { "Change checkout", "Remove checkout" }, function(choice)
						if choice == "Remove checkout" then repo.paths[id] = nil; changed()
						else checkout(hosts.find(id) or { host_id = id, alias = id }, repo, current, changed) end
					end)
				end)
			end
			row("+ Add checkout", nil, function()
				pick_host("Checkout host", false, function(host) checkout(host, repo, current, changed) end)
			end)
			row("Remove repository", nil, function() table.remove(draft.repos, index); changed() end, "WarningMsg")
		end
		row("+ Add repository", nil, function()
			table.insert(draft.repos, { remote = "", paths = vim.empty_dict() }); changed()
		end)
		row("Edit as YAML", nil, raw)
		vim.bo[buf].modifiable = true
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
		vim.bo[buf].modifiable = false
		vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
		for i, mark in ipairs(highlights) do
			vim.api.nvim_buf_set_extmark(buf, ns, i - 1, 0, { end_col = mark[2], hl_group = mark[1] })
		end
	end
	vim.bo[buf].filetype = "pi-project-settings"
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
