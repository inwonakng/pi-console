local hosts = require("ubipi.service-hosts")
local colors = require("ubipi.project-colors")
local M = {}

local function pick(prompt, items, callback)
	vim.ui.select(items, { prompt = prompt, ubipi_select_layout = "compact",
		format_item = function(item) return item.label or item end }, function(item)
		if item then callback(item) end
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

-- Picker results go to a register so they never overwrite a YAML draft.
function M.actions(buf, project, notify)
	local function current() return vim.api.nvim_get_current_buf() == buf end
	local function copy(value)
		if not current() then return end
		vim.fn.setreg('"', value)
		notify("Copied to the unnamed register. Use p to paste.", vim.log.levels.INFO)
	end
	vim.api.nvim_buf_create_user_command(buf, "ProjectActions", function()
		local choices = { "Copy Git origin from local checkout", "Copy color", "Measure project storage" }
		if next(project.toolSuggestions or {}) then table.insert(choices, "Copy tool name") end
		pick("Project actions", choices, function(action)
			if action == "Copy Git origin from local checkout" then detect_remote(copy, current, notify)
			elseif action == "Copy color" then
				colors.pick(project.name, project.color, function(_, err) notify(err) end, function(value) copy(vim.json.encode(value)) end)
			elseif action == "Copy tool name" then
				local tools = {}
				for _, name in ipairs(vim.fn.sort(vim.tbl_keys(project.toolSuggestions))) do
					table.insert(tools, { label = name .. "  " .. project.toolSuggestions[name], name = name })
				end
				pick("Tools", tools, function(tool) copy(tool.name) end)
			else hosts.measure_storage(project) end
		end)
	end, {})
end

return M
