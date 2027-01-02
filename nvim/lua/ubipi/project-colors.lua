-- The hub stores project colors; this module shows them and lets the user pick one.
local M = {}

-- Matches the host palette (server/src/project-store.ts).
local palette = {
	{ name = "Rosewater", color = "#f2d5cf" }, { name = "Flamingo", color = "#eebebe" },
	{ name = "Pink", color = "#f4b8e4" }, { name = "Mauve", color = "#ca9ee6" },
	{ name = "Maroon", color = "#ea999c" }, { name = "Peach", color = "#ef9f76" },
	{ name = "Yellow", color = "#e5c890" }, { name = "Green", color = "#a6d189" },
	{ name = "Teal", color = "#81c8be" }, { name = "Sky", color = "#99d1db" },
	{ name = "Sapphire", color = "#85c1dc" }, { name = "Blue", color = "#8caaee" },
	{ name = "Lavender", color = "#babbf1" },
}

function M.valid(color) return type(color) == "string" and color:match("^#%x%x%x%x%x%x$") ~= nil end

local defined = {}
vim.api.nvim_create_autocmd("ColorScheme", {
	group = vim.api.nvim_create_augroup("UbipiProjectColors", { clear = true }),
	callback = function() defined = {} end,
})

-- Threads without a project, and malformed projects, are gray.
function M.highlight(color, title)
	if not M.valid(color) then return title and "UbipiNoProjectTitle" or "UbipiNoProject" end
	color = color:lower()
	local hl = (title and "UbipiProjectTitle_" or "UbipiProject_") .. color:sub(2)
	if not defined[hl] then
		vim.api.nvim_set_hl(0, hl, { fg = color, bold = title or nil })
		defined[hl] = true
	end
	return hl
end

-- A side bar in column 0, which the overview and sidebar leave blank.
function M.stripe(buf, ns, row, color)
	vim.api.nvim_buf_set_extmark(buf, ns, row, 0, { virt_text = { { "▎", M.highlight(color) } }, virt_text_pos = "overlay" })
end

local function ansi_swatch(color)
	local r, g, b = color:match("^#(%x%x)(%x%x)(%x%x)$")
	return ("\27[38;2;%d;%d;%dm██\27[0m"):format(tonumber(r, 16), tonumber(g, 16), tonumber(b, 16))
end

-- Calls apply(color) with a lowercase #rrggbb unless the user cancels.
function M.pick(current, apply)
	local choices = vim.list_extend({}, palette)
	table.insert(choices, { name = "Custom hex…" })
	vim.ui.select(choices, {
		prompt = "Project color",
		format_item = function(choice)
			if not choice.color then return "   " .. choice.name end
			return ("%s %-9s  %s%s"):format(ansi_swatch(choice.color), choice.name, choice.color, choice.color == current and " (current)" or "")
		end,
	}, function(choice)
		if not choice then return end
		if choice.color then return apply(choice.color) end
		vim.ui.input({ prompt = "Hex color (#rrggbb): ", default = current }, function(value)
			if not value then return end
			value = vim.trim(value):lower()
			if not M.valid(value) then return vim.notify("Use a hex color like #ca9ee6", vim.log.levels.WARN) end
			apply(value)
		end)
	end)
end

return M
