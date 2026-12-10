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

function M.perform(api, source, action, args)
	local clients, err = api("client.list")
	if not clients then return nil, err end
	local app = select_app(M.apps(clients), source)
	if not app then return nil, "Cannot identify a unique connected Rex app client" end
	return api("client.perform", { client_id = app.client_id, action = action, args = args, timeout_ms = 1500 })
end

return M
