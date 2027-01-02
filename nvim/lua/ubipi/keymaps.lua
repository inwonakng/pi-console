local M = {}

local which_key = require("which-key")
local kill_spec = { lhs = "<leader>uk", action = "kill_thread", desc = "Stop thread" }

M.specs = {
	input = {
		{ modes = { "n", "i" }, lhs = "<C-CR>", action = "submit_prompt", desc = "Submit prompt" },
		{ modes = { "n", "i" }, lhs = "<C-s>", action = "submit_prompt", desc = "Submit prompt" },
	},
	shared = {
		{ lhs = "<leader>a", action = "cycle_access_mode", desc = "Cycle access mode" },
		{ lhs = "<leader>i", action = "cycle_integration_mode", desc = "Cycle integration mode" },
		{ lhs = "<leader>v", action = "cycle_review_mode", desc = "Cycle review mode" },
		{ lhs = "<leader>?", action = "show_help", desc = "Thread help" },
		{ lhs = "<leader>uh", action = "pick_hosts", desc = "Hosts" },
		{ lhs = "<leader>pa", action = "move_to_project", desc = "Move thread to a project or to none" },
		{ lhs = "<leader>pA", action = "assign_project", desc = "Assign to coordinator" },
		{ lhs = "<leader>pt", action = "take_over_project", desc = "Take over from coordinator" },
		{ lhs = "<leader>ub", action = "thread_board", desc = "Thread board" },
		{ lhs = "<leader>pp", action = "open_project", desc = "Open the project's coordinator" },
		{ lhs = "<leader>pr", action = "report_to_project", desc = "Report this thread to its project now" },
		{ lhs = "<leader>ps", action = "pick_project_thread", desc = "Search project threads (active first)" },
		{ lhs = "<leader>pb", action = "project_board", desc = "Project board" },
		{ lhs = "<leader>pB", action = "project_messages", desc = "Project messages" },
		{ lhs = "<leader>/", action = "pick_command", desc = "Pick ubipi command" },
		{ lhs = "<leader>uC", action = "pick_command", desc = "Pick ubipi command" },
		{ lhs = "<leader>ui", action = "show_input", desc = "Show ubipi input" },
		{ lhs = "<leader>uc", action = "take_control", desc = "Take control" },
		{ lhs = "<leader>uH", action = "handoff", desc = "Continue with fresh context" },
		{ lhs = "<leader>uD", action = "change_cwd", desc = "Choose directory on current host" },
		{ lhs = "<leader>ud", action = "show_workspace_diff", desc = "Diff" },
		{ lhs = "<leader>uw", action = "pick_workspace", desc = "Workspaces" },
		{ lhs = "<leader>ur", action = "restart_frontend", desc = "Restart frontend" },
		{ lhs = "<leader>uR", action = "restart", desc = "Restart thread process" },
		{ lhs = "<leader>ut", action = "show_transcript", desc = "Show ubipi transcript" },
		{ lhs = "<leader>uT", action = "retitle", desc = "Generate thread title" },
		{ lhs = "<leader>ul", action = "show_logs", desc = "Show ubipi logs" },
		{ lhs = "<leader>uL", action = "reset_layout", desc = "Reset ubipi layout in current tab" },
		{ lhs = "<leader>uB", action = "show_team", desc = "Team board" },
		{ lhs = "<leader>uS", action = "pick_spawn", desc = "Subagents" },
		{ lhs = "<leader>uy", action = "retry_turn", desc = "Retry interrupted turn" },
		{ lhs = "<leader>uW", action = "manage_schedules", desc = "Scheduled actions" },
		{ lhs = "<leader>uj", action = "pick_jobs", desc = "Background jobs" },
		{ lhs = "<leader>us", action = "toggle_side", desc = "Open/hide side chat" },
		{ lhs = "<leader>uq", action = "pick_queue", desc = "View/edit queued messages" },
		{ lhs = "<leader>up", action = "toggle_pin", desc = "Pin/unpin thread" },
		{ lhs = "<leader>A", action = "pick_access_mode", desc = "Pick access mode" },
		{ lhs = "<leader>I", action = "pick_integration_mode", desc = "Pick integration mode" },
		{ lhs = "<leader>V", action = "pick_review_mode", desc = "Pick review mode" },
		{ lhs = "<leader>m", action = "pick_model", desc = "Pick model" },
		{ lhs = "<leader>t", action = "pick_thinking", desc = "Pick thinking level" },
		{ lhs = "<leader>s", action = "pick_thread", desc = "Pick thread" },
		{ lhs = "<leader>h", action = "show_tree", desc = "Thread history tree" },
		{ lhs = "<leader>un", action = "new_thread", desc = "New thread in this project or directory" },
		{ lhs = "<leader>uN", action = "new_thread_window", desc = "New thread window in this project or directory" },
		{ lhs = "<leader>n", action = "toggle_notifications", desc = "Toggle notifications" },
		{ lhs = "<leader>r", action = "refresh_messages", desc = "Refresh transcript" },
		{ lhs = "<leader>R", action = "rename_thread", desc = "Rename thread" },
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
	{ lhs = "<leader>ua", action = "set_mode_preset", desc = "Auto access and review + commit and push", access = "auto", integration = "allowed-push", review = "auto" },
	{ lhs = "<leader>uA", action = "set_mode_preset", desc = "Ask for access and integration, auto review", access = "ask", integration = "ask", review = "auto" },
}
vim.list_extend(M.specs.shared, M.mode_presets)

local function action_fn(ctx, spec)
	local action = spec.action
	if action == "set_mode_preset" then
		return function() ctx.actions.set_mode_preset(spec) end
	end
	if action == "open_transcript_item" then
		return ctx.actions.open_transcript_item
	end

	return function()
		local fn = ctx.actions[action]
		if type(fn) == "function" then
			fn()
		else
			ctx.ui.notify("Missing ubipi action: " .. tostring(action), vim.log.levels.ERROR)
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
	local enabled = ctx.state.can_kill_thread == true
	for _, buf in ipairs({ ctx.state.input_buf, ctx.state.transcript_buf }) do
		if ctx.buffer.valid(buf) and vim.b[buf].ubipi_kill_enabled ~= enabled then
			if enabled then
				set_keymaps(ctx, buf, { kill_spec })
			elseif vim.b[buf].ubipi_kill_enabled then
				vim.keymap.del("n", kill_spec.lhs, { buffer = buf })
			end
			vim.b[buf].ubipi_kill_enabled = enabled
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
		"- `" .. kill_spec.lhs .. "` " .. kill_spec.desc .. " (requires control of a live thread).",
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
