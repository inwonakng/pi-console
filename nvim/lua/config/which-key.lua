local which_key = require("which-key")

which_key.setup({
	win = { no_overlap = false },
})
which_key.add({
	{ "<leader><tab>", group = "tabs" },
	{ "<leader>b", group = "buffers" },
	{ "<leader>g", group = "project" },
	{ "<leader>p", group = "pi" },
	{ "<leader>u", group = "ui" },
	{ "<leader>w", group = "windows" },
	{ "<leader>y", group = "yank" },
})
