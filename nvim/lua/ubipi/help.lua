local floats = require("ubipi.floats")
local keymaps = require("ubipi.keymaps")

local M = {}

local function buffer_valid(buf)
	return buf and vim.api.nvim_buf_is_valid(buf)
end

local function create_buffer(name)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.api.nvim_buf_set_name(buf, name)
	vim.bo[buf].bufhidden = "hide"
	vim.bo[buf].filetype = "markdown"
	vim.bo[buf].modifiable = false
	return buf
end

local function set_lines(buf, lines)
	vim.bo[buf].modifiable = true
	vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
	vim.bo[buf].modifiable = false
end

function M.toggle_window(state, options)
	if state.help_win and vim.api.nvim_win_is_valid(state.help_win) then
		floats.close_window(state.help_win)
		state.help_win = nil
		return
	end

	if not buffer_valid(state.help_buf) then
		state.help_buf = create_buffer(options.name)
	end
	set_lines(state.help_buf, options.lines)

	local width = math.min(72, math.max(48, math.floor(vim.o.columns * 0.55)))
	local height = math.min(#options.lines + 2, math.max(14, math.floor(vim.o.lines * 0.65)))
	local row = math.max(1, math.floor((vim.o.lines - height) / 2))
	local col = math.max(0, math.floor((vim.o.columns - width) / 2))

	state.help_win = vim.api.nvim_open_win(state.help_buf, true, {
		relative = "editor",
		width = width,
		height = height,
		row = row,
		col = col,
		style = "minimal",
		border = "rounded",
		title = " " .. options.title .. " ",
		title_pos = "center",
	})
	vim.wo[state.help_win].wrap = true
	vim.wo[state.help_win].linebreak = true

	local close_help_win = function()
		floats.close_window(state.help_win)
		state.help_win = nil
	end
	floats.close_on_win_leave(state.help_buf, close_help_win, { win = state.help_win, parent = options.parent })
	vim.keymap.set("n", "q", close_help_win, { buffer = state.help_buf, desc = "Close help" })
	vim.keymap.set("n", "<Esc>", close_help_win, { buffer = state.help_buf, desc = "Close help" })
end

function M.toggle(ctx)
	local lines = { "# Thread help", "", "## Keybindings", "" }
	vim.list_extend(lines, keymaps.help_key_lines())
	vim.list_extend(lines, {
		"",
		"## Commands",
		"",
		"- `:UbipiControl` acquire control; confirm before replacing another controller.",
		"- `:UbipiCd [directory]` start in another directory on the current host. Existing threads prompt to stop (controllers only), detach, open a new tab, or cancel; unused new windows switch directly.",
		"- `:UbipiCommand` (<leader>uC) run an extension command, or insert a template or skill into the input. Input / completion offers templates and skills.",
		"- Pending questions/approvals use the input pane. Ctrl-h/j/k/l navigates; Esc leaves terminal-input mode; Ctrl-q cancels.",
		"- `:UbipiPending` focuses the pending action; viewers inspect only. Esc Esc in the transcript aborts Pi and clears its pending action.",
		"- `:UbipiQueue` inspect, edit, or remove queued messages. Ctrl+Enter saves an edit; editing pauses dispatch while connected.",
		"- `:UbipiFollowUp` sends to the native follow-up queue.",
		"- `:UbipiHandoff` (<leader>uH) continue with fresh context; requires an idle thread.",
		"- `:UbipiThreadBoard` (<leader>ub) edit persistent tasks and notes.",
		"- `:UbipiAssign` (<leader>pA) assign to the coordinator; `:UbipiTakeOver` (<leader>pt) make independent.",
		"- `:UbipiSide` toggle the side chat; hiding preserves its draft and thread.",
		"- `:UbipiSidePrompt` / `:UbipiSideNew` / `:UbipiSideAbort` prompt, replace, or stop side work.",
		"- `:UbipiWorkspace` enter, integrate, or discard a task workspace with the configured confirmations.",
		"- `:UbipiWorkspaceReview` / `:UbipiWorkspaceReviews` inspect current or saved workspace diffs. Each review pane has its own `<leader>?` help.",
		"- `:UbipiRetitle` generate a thread title.",
		"- `:UbipiLogs` shows warnings/errors for the current host/thread. Enter opens details; `i` includes routine entries; `a` includes all hosts/threads. Repeated warnings are grouped; process failures survive reopening.",
		"- `:UbipiHostRequest` inspect unresolved thread creation or resume requests.",
		"- `:UbipiThreads` browse threads and archive, unarchive, or delete them with workspace warnings.",
		"- `:UbipiSavedOperations` inspect original saved-thread outcomes without repeating operations.",
		"- `:UbipiOffers` / `:UbipiDrafts` inspect effect offers and local drafts.",
		"- `:UbipiDetach` / `:UbipiReconnect` detach or reconnect this frontend.",
		"- `:UbipiKill` confirm stopping the thread and closing its frontend; preserves history and local drafts.",
		"- `:UbipiUpdate` check all enabled hosts, then confirm once to update them. Progress stays in one float; `q` hides it without cancelling and `:UbipiUpdate` reopens it. Open frontends restart into the new build when their host does. Dev hosts follow remote `main`. You get a warning before replacing a local build. Stable hosts follow the latest release.",
		"- `:UbipiRestart` restart the frontend using the latest installed build.",
		"- `:UbipiRestartThread` restart this thread process using the running server build; interrupts active work.",
		"- `:UbipiHosts` choose Edit hosts for hosts.yaml or Edit host to jump to that machine in the same buffer. Use a hostname or IP in `endpoint`; `port` defaults to 8443. Save with `:w`. In Add host or Receive pairing, `:w` starts pairing and `:Pairing` shows actions. Pair browser approves a web UI from its four-digit code, whichever connected host serves it; select a `[browser]` entry to remove it. Network actions includes unfinished merges. Set as hub moves the hub; Leave network makes this machine its own hub again. Host actions attach or reconnect a host. Disable host closes its connections across the network and keeps the pairing; Enable host restores them. Restart server applies the installed build on a chosen host; force interruption requires separate confirmation. Threads that were open come back idle. Last server restart inspects the latest outcome.",
		"- `:UbipiManagement` inspect overview management outcomes.",
		"- `:UbipiNew` create a thread in the same project, or outside a project in the original directory. Its process starts immediately; unused windows are cleaned up on close.",
		"- `:UbipiRefreshOptions` refresh cached pre-start models, defaults, and commands; otherwise they expire after 60 seconds.",
		"- `:UbipiTranscript` inspect thread history across all branches, read-only.",
		"",
		"## Thread views",
		"",
		"- Settings, model, thinking, and history apply to the attached thread.",
		"- Transcript Enter inspects thinking, tools, skills, and file links; @ completion uses the thread directory.",
		"- History, side chat, and workspace review views use `<leader>?` for their own help.",
		"- Paged text: n next, p first, r reload. Skill f reads the current skill file.",
		"- Extension commands run on the thread host through the shared prompt queue. TUI-only built-ins are unavailable through Pi RPC.",
		"- Excluded resource actions never use a local or raw RPC fallback.",
		"- Restart one service in Hosts, or all enabled hosts with `<leader>uR` in the overview. This does not install updates or restart the frontend. To stop the service, run ubipi server stop [--force].",
	})
	M.toggle_window(ctx.state, {
		name = "ubipi://help",
		title = "Thread help",
		lines = lines,
		parent = vim.api.nvim_get_current_win(),
	})
end

return M
