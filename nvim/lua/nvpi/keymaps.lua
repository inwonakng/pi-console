local M = {}

local which_key = require("which-key")
local kill_spec = { lhs = "<leader>ck", action = "kill_session", desc = "Stop session" }

M.specs = {
	input = {
		{ modes = { "n", "i" }, lhs = "<C-CR>", action = "submit_prompt", desc = "Submit prompt" },
		{ modes = { "n", "i" }, lhs = "<C-s>", action = "submit_prompt", desc = "Submit prompt" },
	},
	shared = {
		{ lhs = "<leader>a", action = "cycle_access_mode", desc = "Cycle access mode" },
		{ lhs = "<leader>i", action = "cycle_integration_mode", desc = "Cycle integration mode" },
		{ lhs = "<leader>?", action = "show_help", desc = "Session help" },
		{ lhs = "<leader>ch", action = "pick_hosts", desc = "Hosts" },
		{ lhs = "<leader>pa", action = "move_to_project", desc = "Move session to a project or to none" },
		{ lhs = "<leader>pp", action = "open_project", desc = "Open the project's coordinator" },
		{ lhs = "<leader>pr", action = "report_to_project", desc = "Report this thread to its project now" },
		{ lhs = "<leader>ps", action = "pick_project_session", desc = "Search project sessions (including stopped)" },
		{ lhs = "<leader>/", action = "pick_command", desc = "Pick nvpi command" },
		{ lhs = "<leader>ci", action = "show_input", desc = "Show nvpi input" },
		{ lhs = "<leader>cc", action = "take_control", desc = "Take control" },
		{ lhs = "<leader>cH", action = "handoff", desc = "Hand off to a new session" },
		{ lhs = "<leader>cD", action = "change_cwd", desc = "Choose directory on current host" },
		{ lhs = "<leader>cd", action = "show_workspace_diff", desc = "Diff" },
		{ lhs = "<leader>cr", action = "restart_console", desc = "Restart frontend" },
		{ lhs = "<leader>cR", action = "restart", desc = "Restart conversation worker" },
		{ lhs = "<leader>ct", action = "show_transcript", desc = "Show nvpi transcript" },
		{ lhs = "<leader>cT", action = "retitle", desc = "Generate session title" },
		{ lhs = "<leader>cl", action = "show_logs", desc = "Show nvpi logs" },
		{ lhs = "<leader>cL", action = "reset_layout", desc = "Reset nvpi layout in current tab" },
		{ lhs = "<leader>cB", action = "show_team", desc = "Team board" },
		{ lhs = "<leader>cS", action = "pick_spawn", desc = "Workers" },
		{ lhs = "<leader>cy", action = "retry_turn", desc = "Retry interrupted turn" },
		{ lhs = "<leader>cw", action = "manage_schedules", desc = "Scheduled actions" },
		{ lhs = "<leader>cj", action = "pick_jobs", desc = "Show Bash jobs" },
		{ lhs = "<leader>cs", action = "toggle_side", desc = "Open/hide side chat" },
		{ lhs = "<leader>cq", action = "pick_queue", desc = "View/edit queued messages" },
		{ lhs = "<leader>cp", action = "toggle_pin", desc = "Pin/unpin session" },
		{ lhs = "<leader>A", action = "pick_access_mode", desc = "Pick access mode" },
		{ lhs = "<leader>I", action = "pick_integration_mode", desc = "Pick integration mode" },
		{ lhs = "<leader>m", action = "pick_model", desc = "Pick model" },
		{ lhs = "<leader>t", action = "pick_thinking", desc = "Pick thinking level" },
		{ lhs = "<leader>s", action = "pick_session", desc = "Pick session" },
		{ lhs = "<leader>h", action = "show_tree", desc = "Conversation history tree" },
		{ lhs = "<leader>cn", action = "new_session", desc = "New conversation in original directory" },
		{ lhs = "<leader>cN", action = "new_session_window", desc = "New conversation window in original directory" },
		{ lhs = "<leader>n", action = "toggle_notifications", desc = "Toggle notifications" },
		{ lhs = "<leader>r", action = "refresh_messages", desc = "Refresh transcript" },
		{ lhs = "<leader>R", action = "rename_session", desc = "Rename session" },
	},
	transcript = {
		{ lhs = "<Esc><Esc>", action = "abort", desc = "Abort Pi" },
		{
			lhs = "<CR>",
			action = "open_transcript_item",
			desc = "Toggle html source or activity, follow link, or open output",
		},
	},
}

M.mode_presets = {
	{ lhs = "<leader>ca", action = "set_mode_preset", desc = "Auto access + commit and push", access = "auto", integration = "allowed-push" },
	{ lhs = "<leader>cA", action = "set_mode_preset", desc = "Ask for access and integration", access = "ask", integration = "ask" },
}
vim.list_extend(M.specs.shared, M.mode_presets)

local function action_fn(ctx, spec)
	local action = spec.action
	if action == "set_mode_preset" then
		return function() ctx.actions.set_mode_preset(spec.access, spec.integration) end
	end
	if action == "open_transcript_item" then
		return ctx.actions.open_transcript_item
	end

	return function()
		local fn = ctx.actions[action]
		if type(fn) == "function" then
			fn()
		else
			ctx.ui.notify("Missing nvpi action: " .. tostring(action), vim.log.levels.ERROR)
		end
	end
end

local function set_keymaps(ctx, buf, specs)
	if not ctx.buffer.valid(buf) then
		return
	end
	for _, spec in ipairs(specs) do
		vim.keymap.set(spec.modes or "n", spec.lhs, action_fn(ctx, spec), {
			buffer = buf,
			desc = spec.desc,
		})
	end
end

local function which_key_specs(buf, specs)
	local result = {}
	for _, spec in ipairs(specs) do
		local item = {
			spec.lhs,
			buffer = buf,
			desc = spec.desc,
		}
		if spec.modes then
			item.mode = spec.modes
		end
		table.insert(result, item)
	end
	return result
end

local function register_which_key(ctx, buf, specs)
	if not ctx.buffer.valid(buf) then
		return
	end
	which_key.add(which_key_specs(buf, specs))
end

function M.merged(context)
	local specs = vim.deepcopy(M.specs.shared)
	vim.list_extend(specs, vim.deepcopy(M.specs[context] or {}))
	return specs
end

function M.update_kill(ctx)
	local enabled = ctx.state.can_kill_session == true
	for _, buf in ipairs({ ctx.state.input_buf, ctx.state.transcript_buf }) do
		if ctx.buffer.valid(buf) and vim.b[buf].nvpi_kill_enabled ~= enabled then
			if enabled then
				set_keymaps(ctx, buf, { kill_spec })
			elseif vim.b[buf].nvpi_kill_enabled then
				vim.keymap.del("n", kill_spec.lhs, { buffer = buf })
			end
			vim.b[buf].nvpi_kill_enabled = enabled
		end
	end
end

function M.setup(ctx)
	local input_specs = M.merged("input")
	local transcript_specs = M.merged("transcript")

	set_keymaps(ctx, ctx.state.input_buf, input_specs)
	set_keymaps(ctx, ctx.state.transcript_buf, transcript_specs)
	register_which_key(ctx, ctx.state.input_buf, input_specs)
	register_which_key(ctx, ctx.state.transcript_buf, transcript_specs)
	-- which-key discovers this conditional mapping from the buffer itself.
	M.update_kill(ctx)
end

function M.help_key_lines()
	local lines = {
		"- `<C-CR>` or `<C-s>` submit the input buffer.",
		"- `<leader>qq` choose Detach, Stop or Cancel.",
		"- `" .. kill_spec.lhs .. "` " .. kill_spec.desc .. " (requires control of a live session).",
	}
	for _, spec in ipairs(M.specs.shared) do
		table.insert(lines, "- `" .. spec.lhs .. "` " .. spec.desc .. ".")
	end
	vim.list_extend(lines, {
		"- `<CR>` toggle `html source`, follow a Markdown link, expand/collapse an activity, or open a tool/thinking/skill/compaction output.",
		"- Relative transcript links resolve against the active workspace cwd.",
		"- `<Esc><Esc>` abort Pi.",
		"- `q` or `<Esc>` close this help.",
	})
	return lines
end

return M
