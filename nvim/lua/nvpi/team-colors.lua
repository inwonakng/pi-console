-- One color per team member, shared by the board, overview and transcripts.
-- Workers are colored by spawn order, so a team's colors stay stable.
local M = {}

M.count = 6

function M.worker(index)
	return "NvpiTeam" .. ((index - 1) % M.count + 1)
end

function M.group(id, members)
	if id == "orchestrator" then return "NvpiTeamOrchestrator" end
	if id == "user" then return "NvpiTeamUser" end
	for _, member in ipairs(members or {}) do
		if member.runId == id then return member.color end
	end
end

return M
