vim.api.nvim_create_autocmd("FileType", {
	group = vim.api.nvim_create_augroup("PiMarkdownLinks", { clear = true }),
	pattern = "markdown",
	callback = function(args)
		vim.keymap.set("n", "<CR>", function()
			if not require("pi-integration").follow_markdown_link() then
				vim.cmd("normal! " .. vim.v.count1 .. vim.keycode("<CR>"))
			end
		end, { buffer = args.buf, silent = true, desc = "Follow Markdown link" })
		vim.b[args.buf].undo_ftplugin = (vim.b[args.buf].undo_ftplugin or "") .. "|silent! nunmap <buffer> <CR>"
	end,
})

-- Show [text] literally. Neovim's markdown_inline query treats it as a shortcut
-- reference link: it conceals the brackets and highlights the text as a label.
do
	local source = {}
	for _, path in ipairs(vim.treesitter.query.get_files("markdown_inline", "highlights")) do
		source[#source + 1] = table.concat(vim.fn.readfile(path), "\n")
	end
	local query = table.concat(source, "\n")
	local conceal_count, label_count
	query, conceal_count = query:gsub('%(shortcut_link%s*%[%s*"%["%s*"%]"%s*%]%s*@markup%.link%s*%(#set! conceal ""%)%)', "")
	query, label_count = query:gsub("(%[%s*%(link_label%)%s*%(link_text%)[^%]]*%]%s*@markup%.link%.label)",
		"(%1 (#not-has-parent? @markup.link.label shortcut_link))")
	if conceal_count == 1 and label_count == 1 then
		vim.treesitter.query.set("markdown_inline", "highlights", query)
	else
		vim.notify("pi-console: markdown_inline highlights changed; [text] stays concealed", vim.log.levels.WARN)
	end
end

-- Rex supports Kitty graphics, but terminal_image only detects kitty and Ghostty.
if (vim.env.REX_BLOCK or "") ~= "" then
	require("terminal_image").setup({ enabled = true })
end

require("latex_renderer").setup({
	scale = 0.8,
})

require("render-markdown").setup({
	debounce = 0,
	on = {
		render = function(ctx)
			require("pi-integration").on_transcript_rendered(ctx.buf)
		end,
	},
	pipe_table = {
		enabled = false,
	},
	quote = {
		enabled = false,
	},
	ignore = function(buf)
		return vim.api.nvim_buf_get_name(buf):match("pi://input$") ~= nil
	end,
	overrides = {
		buftype = {
			nofile = {
				render_modes = true,
			},
		},
	},
	heading = {
		sign = false,
		setext = false,
		custom = {
			pi_user_you = {
				pattern = "You%s*$",
				icon = "󰭹 ",
				background = "PiUserHeader",
				foreground = "PiUserHeader",
			},
			pi_user_user = {
				pattern = "User%s*$",
				icon = "󰭹 ",
				background = "PiUserHeader",
				foreground = "PiUserHeader",
			},
			pi_task = {
				pattern = "Task%s*$",
				icon = "󰭹 ",
				background = "PiUserHeader",
				foreground = "PiUserHeader",
			},
			pi_prompt = {
				pattern = "Prompt%s*$",
				icon = "󰭹 ",
				background = "PiUserHeader",
				foreground = "PiUserHeader",
			},
			pi_assignment = {
				pattern = "Assignment%s*$",
				icon = "󰭹 ",
				background = "PiUserHeader",
				foreground = "PiUserHeader",
			},
			pi_orchestrator = {
				pattern = "Orchestrator%s*$",
				icon = "󰚩 ",
				background = "PiOrchestratorHeader",
				foreground = "PiOrchestratorHeader",
			},
			pi_coordinator = {
				pattern = "Coordinator%s*$",
				icon = "󰚩 ",
				background = "PiOrchestratorHeader",
				foreground = "PiOrchestratorHeader",
			},
			pi_thread_report = {
				pattern = "Report from .+ · .+ · %a+%s*$",
				icon = "󰚩 ",
				background = "PiOrchestratorHeader",
				foreground = "PiOrchestratorHeader",
			},
			pi_thread_summary = {
				pattern = "Summary of your conversation in .+ · .+$",
				icon = "󰚩 ",
				background = "PiOrchestratorHeader",
				foreground = "PiOrchestratorHeader",
			},
			pi_instructions = {
				pattern = "Instructions%s*$",
				background = "PiInstructionHeader",
				foreground = "PiInstructionHeader",
			},
			pi_error = {
				pattern = "Error%s*$",
				background = "PiErrorHeader",
				foreground = "PiErrorHeader",
			},
			pi_aborted = {
				pattern = "Aborted%s*$",
				background = "PiErrorHeader",
				foreground = "PiErrorHeader",
			},
			pi_assistant = {
				pattern = "Assistant%s*$",
				icon = "󰚩 ",
				background = "PiAssistantHeader",
				foreground = "PiAssistantHeader",
			},
		},
	},
	latex = {
		enabled = false,
	},
	win_options = {
		conceallevel = {
			default = vim.o.conceallevel,
			rendered = 2,
		},
	},
})

require("markdown_table_renderer").setup({
	max_width_ratio = 0.95,
	min_col_width = 6,
	max_col_width = 40,
})
