local registry = require("pi-integration.mux.registry")
local generations = {}

local function query_generation(socket)
	local ok, process = pcall(vim.system, { "tmux", "-S", socket, "display-message", "-p", "#{pid}:#{start_time}" },
		{ text = true })
	if not ok then return nil, tostring(process) end
	local result = process:wait(2000)
	if result.code ~= 0 then return nil, vim.trim(result.stderr or "tmux command failed") end
	local generation = vim.trim(result.stdout or "")
	if not generation:match("^%d+:%d+$") then return nil, "Could not identify tmux server generation" end
	return generation
end

return function(socket)
	local generation = generations[socket]
	if not generation then
		local err
		generation, err = query_generation(socket)
		if not generation then return nil, err end
		generations[socket] = generation
	end
	local instance = registry.open("tmux", socket, generation)
	instance:prune_generations(function(prune)
		if query_generation(socket) == generation then prune() end
	end)
	return instance
end
