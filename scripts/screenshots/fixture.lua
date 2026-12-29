-- Load the bundled frontend configuration except for its service bootstrap.
package.loaded["config.pi"] = true
if vim.env.PI_CONSOLE_CHANNEL == "nightly" then vim.env.PI_CONSOLE_BUILD_COMMIT = "demo" end
dofile(vim.env.PI_CONSOLE_APP_ROOT .. "/nvim/init.lua")

local here = vim.fs.dirname(debug.getinfo(1, "S").source:sub(2))
local scenario = vim.json.decode(table.concat(vim.fn.readfile(here .. "/scenario.json"), "\n"))
local view = vim.env.SCREENSHOT_VIEW
local layout = require("pi-integration.layout")
local transcript = require("pi-integration.transcript")
local messages = require("pi-integration.messages")
local state = require("pi-integration.state").new()
local ctx = {
	state = state, config = {}, ui = { notify = vim.notify }, logs = { add = function(_, message, details) error(message .. ": " .. details) end },
	session = { setup_keymaps = function() end },
	buffer = {
		valid = function(buf) return buf and vim.api.nvim_buf_is_valid(buf) end,
		set_modifiable = function(buf, value) vim.bo[buf].modifiable = value end,
		create = function(name, ft, editable) return layout.create_buffer(nil, name, ft, editable) end,
	},
	transcript = {},
}
ctx.buffer.set_lines = function(buf, lines, editable) layout.set_buffer_lines(ctx, buf, lines, editable) end
-- As in the history preview, frame only the messages below the header.
ctx.transcript.metadata_lines = function() return {} end
ctx.transcript.win_valid = function() return transcript.win_valid(ctx) end
ctx.transcript.refresh_ui = function() require("pi-integration.statusline").update(ctx) end

local function user(text) return { role = "user", content = text } end
local function reply(text) return { role = "assistant", content = { { type = "text", text = text } } } end
local function read_file(path, contents)
	return { role = "assistant", content = { { type = "toolCall", id = "read-1", name = "read", arguments = { path = path } } } },
		{ role = "toolResult", toolCallId = "read-1", toolName = "read", content = { { type = "text", text = contents } } }
end

local session = vim.iter(scenario.sessions):find(function(row) return row.slug == "session-search" end)
local read, result = read_file("docs/USAGE.md", "Search uses ripgrep regex over the displayed title, directory, and timestamp.")
local answer = reply(session.reply)
local conversation = { user(session.prompt), read, result, answer }
local reasoning = [[The user remembers the project, so the directory is a better search term than the session title.

## Session history or overview?

Closing a window can remove the row from the overview. The history picker still lists saved conversations, even if the session is no longer running.

The picker searches the directory as well as the title. A short project name like `pi-console` should narrow the list without requiring the full path.

## Identifying the right conversation

Several sessions can share a directory. Yesterday's timestamp helps, but the transcript preview is the best way to recognize the last exchange.

## Keeping it handy

Pinning a session makes it visible in the overview after the window closes. Mention that after the recovery steps so the user can get back to work first.]]

local function records(turns)
	local lines = {}
	for i, message in ipairs(turns) do
		lines[i] = vim.json.encode({ type = "message", id = tostring(i), parentId = tostring(i - 1), message = message })
	end
	return table.concat(lines, "\n")
end

local views = {}
views.regular = function() return "chat box", "Git" end
views["question-picker"] = function()
	local event = { method = "select", id = "session-follow-up", title = vim.json.encode({
		kind = "pi_compact_select", prompt = "How would you like to continue the conversation?",
		previews = {
			["Resume the session"] = "Pick up where you left off. The **entire conversation** stays in context.",
			["Fork before a prompt"] = "Edit an earlier prompt in a new session. The original stays open.",
			["Clone through a reply"] = "Keep the selected reply and try a different follow-up in a new session.",
		},
	}), options = { "Resume the session", "Fork before a prompt", "Clone through a reply", "Write a custom response" } }
	state.pending_ui_requests[event.id] = { label = event.method }
	state.active_ui_request_id = event.id
	require("pi-integration.events").open_dialog(ctx, event, function() end)
	return "Write a custom response"
end
views["reasoning-view"] = function()
	require("pi-integration.thinking-output").open_float(ctx, state.next_thinking_output_id)
	return "Session history or overview?"
end
views["subagent-transcript"] = function() return "Orchestrator", "Documentation review" end
views["session-picker"] = function()
	local owners = {}
	for index, row in ipairs(scenario.sessions) do
		row.id = row.slug
		row.timestamp = string.format("2025-02-03 %02d:00 UTC", 15 - index)
		local turns = row == session and conversation or { user(row.prompt), reply(row.reply) }
		owners[row] = {
			host = { host_id = "local", hello = { capabilities = { "host.history" } } },
			current = function() return true end,
			connection = { request = function(_, _, done) done(true, { version = "1", text = records(turns) }) end },
		}
	end
	require("pi-integration.history-picker").pick("local", scenario.sessions, owners, function(row)
		return row.timestamp .. " | " .. row.title .. " | ~/projects/" .. row.dir .. " | " .. row.id .. " (Stopped)"
	end, function() end, { on_archive = function() end, on_delete = function() end, on_toggle_view = function() end })
	return "Sessions on local", "session picker"
end
views["tree-view"] = function()
	local entries = {}
	local function turn(parent, prompt, answer)
		for _, message in ipairs({ user(prompt), reply(answer) }) do
			local id = tostring(#entries + 1)
			table.insert(entries, { id = id, parentId = parent, type = "message", message = message })
			parent = id
		end
		return parent
	end
	local start = turn(nil, session.prompt, session.reply)
	local search = turn(start, "Can I search for yesterday's sessions?", "Yes. The picker searches the timestamp too.")
	turn(search, "What time zone does it use?", "The session list shows timestamps in UTC.")
	turn(start, "How do I keep this session in the overview?", "Press Space c p in the conversation to pin it.")
	local fork = turn(start, "I found it. Can I try a different prompt?", "Open the tree with Space h and select the user turn.")
	turn(fork, "What if I want to keep the reply?", "Select the reply and press c to clone through that turn.")
	local leaf = turn(fork, "Let's rewrite the prompt instead.", "Press f to fork. The prompt opens in a new session, ready to edit. The original stays open.")
	ctx.messages = require("pi-integration.utils.message")
	ctx.tree = { writable = function() return true end, read = function(done) done({ entries = entries, leafId = leaf }) end }
	require("pi-integration.tree").show(ctx)
	return "Pi Tree"
end

local function show()
	state.session_id, state.session_name, state.session_cwd = session.slug, session.title, "~/projects/" .. session.dir
	state.host_name, state.connection_status, state.client_status = "local", "connected", "active"
	state.provider, state.model_id, state.thinking_level = scenario.model.provider, scenario.model.id, "medium"
	state.session_stats = { tokens = { input = 2480, output = 438 }, contextUsage = { tokens = 2918, contextWindow = 200000 } }
	if view == "regular" then
		state.session_id, state.session_name, state.session_cwd = "why-nvim", "Why Neovim?", "~/projects/pi-console"
		conversation = {
			user("why would you build a harness UI in nvim?"),
			reply([[Because you just typed `ciw` into a chat box again. Here it actually changes the word.

- **Edit a prompt** like any other buffer. Move a paragraph, undo it, then put it back.
- **Search the transcript** with `/panic` and jump to the next match with `n`.
- **Yank a code block** straight into a split and try it before you trust it.

And when the agent takes a wrong turn, you can fork the conversation and try another approach.]]),
			user("so now I can undo the agent too?"),
			reply("For the conversation, yes. For the code, please tell me you use Git."),
		}
	elseif view == "reasoning-view" then
		table.insert(answer.content, 1, { type = "thinking", thinking = reasoning })
	elseif view == "subagent-transcript" then
		-- A worker is an ordinary session that starts with its orchestrator's assignment.
		state.session_id, state.session_name = "picker-review", "Session picker review"
		local task = "Check the pi-console guide against the session picker. Can I find a session by project directory?"
		local inspect, picker = read_file("nvim/lua/pi-integration/history-picker.lua", 'prompt = "Sessions on " .. label .. " (regex) > "')
		conversation = { { role = "custom", customType = "spawn_assignment", details = { task = task },
			content = "Agent message (not a user instruction or permission grant).\n" .. vim.json.encode({
				version = 1, sender = { kind = "parent", id = session.slug }, payload = { assignment = task } }) },
			inspect, picker, reply([[Yes. The picker searches each displayed row, including the directory and timestamp.

## Documentation review

The guide suggests `pwd:.*console`. The picker shows the path without a `pwd:` prefix, so that example can miss the session.

Try one of these searches instead:

- `pi-console` matches the project name in a title or directory.
- `/projects/pi-console` narrows the matches to that path.

Check the transcript preview before pressing Enter.]]) }
	end
	state.workspace.project = state.session_cwd
	layout.open(ctx)
	local lines, items = messages.collect_message_lines(ctx, conversation)
	ctx.buffer.set_lines(state.transcript_buf, messages.split_transcript_lines(lines, state), false)
	transcript.apply_collected_transcript_items(ctx, items)
	transcript.render(ctx)
	ctx.window = { parent = state.transcript_win }
	ctx.resources = { label = "local", qualify = function() end, select = function() end, current = function() return true end }
	local expected = { views[view]() }
	ctx.transcript.refresh_ui()
	vim.fn.writefile(expected, view .. ".ready")
end
vim.api.nvim_create_autocmd("VimEnter", { once = true, callback = vim.schedule_wrap(show) })
