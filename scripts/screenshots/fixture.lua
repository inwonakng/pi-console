-- Load the bundled frontend configuration except for its service bootstrap.
package.loaded["config.pi"] = true
if vim.env.PI_CONSOLE_CHANNEL == "dev" then vim.env.PI_CONSOLE_BUILD_COMMIT = "demo" end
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

local hero = vim.iter(scenario.sessions):find(function(row) return row.slug == "hero-redesign" end)
local read, result = read_file("styles/hero.css", ".hero { display: grid; grid-template-columns: 1fr 1fr; height: 520px; gap: 2rem; }")
local diagnosis = [[The hero keeps two columns and a fixed height even on narrow screens. At 375px the headline wraps to five lines and pushes the button below the fold.

I would switch to a single column below `720px` and let the content set the height.]]
local answer = reply(diagnosis)
local conversation = { user(hero.prompt), read, result, answer }
local reasoning = [[The layout needs to fit the text, rather than a particular phone.

## Width budget

At 375px, the current 6rem padding on each side leaves only 183px. Subtract the 32px gap and each column gets about 76px. Even a short headline will wrap at that width.

At 720px a single column with 24px gutters has 672px available. That gives the headline room to wrap without forcing the call to action off screen.

## Reading order

The markup already puts the heading and button before the illustration. Keeping that order in the grid also keeps keyboard navigation consistent with the visual order.

## Checks

- Compare the layout at 320px, 375px and 720px.
- Check a longer translated headline at 200% zoom.
- Leave the desktop grid alone above the breakpoint.]]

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
	local event = { method = "select", id = "hero-layout", title = vim.json.encode({
		kind = "pi_compact_select", prompt = "Where should the illustration go on mobile?",
		previews = {
			["Below the button"] = "Keep the **headline and call to action** together. The illustration follows the button in the normal reading order.",
			["Above the headline"] = "Show the illustration first, with a shorter crop on smaller phones.",
			["Hide it on mobile"] = "Use the space for the headline and button only.",
		},
	}), options = { "Below the button", "Above the headline", "Hide it on mobile", "Write a custom response" } }
	state.pending_ui_requests[event.id] = { label = event.method }
	state.active_ui_request_id = event.id
	require("pi-integration.events").open_dialog(ctx, event, function() end)
	return "Write a custom response"
end
views["reasoning-view"] = function()
	require("pi-integration.thinking-output").open_float(ctx, state.next_thinking_output_id)
	return "Width budget"
end
views["subagent-transcript"] = function()
	local inspect, markup = read_file("templates/home.html", "<div class='hero'><section>...</section><img alt='' /></div>")
	local child = { user("Review the mobile hero for accessibility. Check reading order, zoom and keyboard navigation."),
		inspect, markup, reply([[The source order already works for screen readers. The headline and link come before the decorative image.

## Mobile review

- Keep the illustration below the button. That matches the source order without a CSS `order` override.
- Keep `alt=""` on the image so it is skipped by screen readers.
- Replace the fixed height with `height: auto` to prevent clipping at 200% zoom.

The call to action is a native link with a visible focus ring. No keyboard changes are needed.]]) }
	-- The transcript includes a wall-clock timestamp in its front matter.
	local date = os.date
	os.date = function(format, time) return date(format, time or 1738591200) end
	require("pi-integration.spawn-transcript").open(ctx, "runs/mobile-review/transcript.jsonl",
		"Accessibility review", nil, records(child), true)
	os.date = date
	return "Mobile review"
end
views["session-picker"] = function()
	local owners = {}
	for index, row in ipairs(scenario.sessions) do
		row.id = row.slug
		row.timestamp = string.format("2025-02-03 %02d:00 UTC", 15 - index)
		local turns = row == hero and conversation or { user(row.prompt), reply(row.reply) }
		owners[row] = {
			host = { host_id = "local", hello = { capabilities = { "host.history" } } },
			current = function() return true end,
			connection = { request = function(_, _, done) done(true, { version = "1", text = records(turns) }) end },
		}
	end
	require("pi-integration.history-picker").pick("local", scenario.sessions, owners, function(row)
		return row.timestamp .. " | " .. row.title .. " | ~/projects/" .. row.dir .. " | " .. row.id .. " (Stopped)"
	end, function() end, { on_archive = function() end, on_delete = function() end, on_toggle_view = function() end })
	return "Sessions on local", "two columns"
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
	local start = turn(nil, hero.prompt, diagnosis)
	local crop = turn(start, "Try a smaller illustration above the headline.", "A shallow crop keeps the logo visible at 375px.")
	turn(crop, "How does it look on smaller phones?", "The button still falls below the fold at 320px.")
	turn(start, "What if we hide the illustration?", "The button fits, but the page loses its main visual cue.")
	local stack = turn(start, "Put the illustration below the button instead.", "The mobile layout now follows the source order.")
	turn(stack, "Check the tablet breakpoint too.", "The original two-column layout still fits at 768px.")
	local leaf = turn(stack, "Check the layout at 200% zoom.", "The headline wraps without clipping. The button stays above the illustration at every tested size.")
	ctx.messages = require("pi-integration.utils.message")
	ctx.tree = { writable = function() return true end, read = function(done) done({ entries = entries, leafId = leaf }) end }
	require("pi-integration.tree").show(ctx)
	return "Pi Tree"
end

local function show()
	state.session_id, state.session_name, state.session_cwd = hero.slug, hero.title, "~/projects/" .. hero.dir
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
	elseif view ~= "question-picker" then
		answer.content[1].text = diagnosis .. [[


Add this after the desktop layout in `styles/hero.css`:

```css
@media (max-width: 720px) {
  .hero {
    grid-template-columns: 1fr;
    height: auto;
    padding: 2rem 1.5rem;
  }
}
```

The illustration already follows the button in the markup, so no HTML changes are needed.]]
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
