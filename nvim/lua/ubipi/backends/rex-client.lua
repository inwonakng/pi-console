local M = {}

function M.apps(result)
	local apps = {}
	for _, client in ipairs(result.clients or {}) do
		if client.connection_state == "connected" and client.info and client.info.kind == "app" then
			table.insert(apps, client)
		end
	end
	return apps
end

function M.attached(client, session)
	return type(client.session_ids) == "table" and vim.tbl_contains(client.session_ids, session)
end

local function select_app(apps, source)
	local preferred = vim.env.REX_CLIENT
	if preferred and preferred ~= "" then
		for _, client in ipairs(apps) do
			if client.client_id == preferred then return client end
		end
		local matches = vim.tbl_filter(function(client)
			return (client.info.label or ""):lower() == preferred:lower()
		end, apps)
		if #matches == 1 then return matches[1] end
	end
	if #apps > 1 then
		apps = vim.tbl_filter(function(client) return M.attached(client, source) end, apps)
	end
	if #apps == 1 then return apps[1] end
end

function M.perform(api, source, action, args, callback)
	local function perform(clients, err)
		if clients then
			local app = select_app(M.apps(clients), source)
			if app then
				return api("client.perform", { client_id = app.client_id, action = action, args = args, timeout_ms = 1500 }, callback)
			end
			err = "Cannot identify a unique connected Rex app client"
		end
		if callback then return callback(nil, err) end
		return nil, err
	end
	if callback then return api("client.list", nil, perform) end
	return perform(api("client.list"))
end

return M
