vim.api.nvim_create_autocmd("FileType", {
	group = vim.api.nvim_create_augroup("UbipiMarkdownMappings", { clear = true }),
	pattern = "markdown",
	callback = function(args)
		vim.keymap.set("n", "<CR>", function()
			if not require("ubipi").follow_markdown_link() then
				vim.cmd("normal! " .. vim.v.count1 .. vim.keycode("<CR>"))
			end
		end, { buffer = args.buf, silent = true, desc = "Follow Markdown link" })
		vim.b[args.buf].undo_ftplugin = (vim.b[args.buf].undo_ftplugin or "") .. "|silent! nunmap <buffer> <CR>"
		for key, desc in pairs({ ic = "Inside code block", ac = "Around code block" }) do
			vim.keymap.set({ "o", "x" }, key, function()
				return require("ubipi.utils.markdown-code-block").select(key == "ic")
			end, { buffer = args.buf, expr = true, desc = desc })
			vim.b[args.buf].undo_ftplugin = vim.b[args.buf].undo_ftplugin
				.. ("|silent! ounmap <buffer> %s|silent! xunmap <buffer> %s"):format(key, key)
		end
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
		vim.notify("ubipi: markdown_inline highlights changed; [text] stays concealed", vim.log.levels.WARN)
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
			require("ubipi").on_transcript_rendered(ctx.buf)
		end,
	},
	pipe_table = {
		enabled = false,
	},
	quote = {
		enabled = false,
	},
	ignore = function(buf)
		return vim.api.nvim_buf_get_name(buf):match("ubipi://input$") ~= nil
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
			ubipi_user_you = {
				pattern = "You%s*$",
				icon = "󰭹 ",
				background = "UbipiUserHeader",
				foreground = "UbipiUserHeader",
			},
			ubipi_user_user = {
				pattern = "User%s*$",
				icon = "󰭹 ",
				background = "UbipiUserHeader",
				foreground = "UbipiUserHeader",
			},
			ubipi_task = {
				pattern = "Task%s*$",
				icon = "󰭹 ",
				background = "UbipiUserHeader",
				foreground = "UbipiUserHeader",
			},
			ubipi_prompt = {
				pattern = "Prompt%s*$",
				icon = "󰭹 ",
				background = "UbipiUserHeader",
				foreground = "UbipiUserHeader",
			},
			ubipi_assignment = {
				pattern = "Assignment%s*$",
				icon = "󰭹 ",
				background = "UbipiUserHeader",
				foreground = "UbipiUserHeader",
			},
			ubipi_parent = {
				pattern = "Parent%s*$",
				icon = "󰚩 ",
				background = "UbipiParentHeader",
				foreground = "UbipiParentHeader",
			},
			ubipi_coordinator = {
				pattern = "Coordinator%s*$",
				icon = "󰚩 ",
				background = "UbipiParentHeader",
				foreground = "UbipiParentHeader",
			},
			ubipi_thread_report = {
				pattern = "Report from .+ · .+ · %a+%s*$",
				icon = "󰚩 ",
				background = "UbipiParentHeader",
				foreground = "UbipiParentHeader",
			},
			ubipi_thread_summary = {
				pattern = "Summary of your conversation in .+ · .+$",
				icon = "󰚩 ",
				background = "UbipiParentHeader",
				foreground = "UbipiParentHeader",
			},
			ubipi_instructions = {
				pattern = "Instructions%s*$",
				background = "UbipiInstructionHeader",
				foreground = "UbipiInstructionHeader",
			},
			ubipi_error = {
				pattern = "Error%s*$",
				background = "UbipiErrorHeader",
				foreground = "UbipiErrorHeader",
			},
			ubipi_aborted = {
				pattern = "Aborted%s*$",
				background = "UbipiErrorHeader",
				foreground = "UbipiErrorHeader",
			},
			ubipi_assistant = {
				pattern = "Assistant%s*$",
				icon = "󰚩 ",
				background = "UbipiAssistantHeader",
				foreground = "UbipiAssistantHeader",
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
