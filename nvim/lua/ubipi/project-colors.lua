-- The hub stores project colors; this module only turns them into highlights.
local M = {}

-- Matches the host palette (server/src/catalog-storage.ts).
M.palette = {
	{ name = "Rosewater", color = "#f2d5cf" }, { name = "Flamingo", color = "#eebebe" },
	{ name = "Pink", color = "#f4b8e4" }, { name = "Mauve", color = "#ca9ee6" },
	{ name = "Maroon", color = "#ea999c" }, { name = "Peach", color = "#ef9f76" },
	{ name = "Yellow", color = "#e5c890" }, { name = "Green", color = "#a6d189" },
	{ name = "Teal", color = "#81c8be" }, { name = "Sky", color = "#99d1db" },
	{ name = "Sapphire", color = "#85c1dc" }, { name = "Blue", color = "#8caaee" },
	{ name = "Lavender", color = "#babbf1" },
}

local defined = {}
vim.api.nvim_create_autocmd("ColorScheme", {
	group = vim.api.nvim_create_augroup("UbipiProjectColors", { clear = true }),
	callback = function() defined = {} end,
})

-- Threads without a project, and malformed projects, are gray.
function M.highlight(color, title)
	if type(color) ~= "string" or not color:match("^#%x%x%x%x%x%x$") then return title and "UbipiNoProjectTitle" or "UbipiNoProject" end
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

local function swatch(color)
	local r, g, b = tonumber(color:sub(2, 3), 16), tonumber(color:sub(4, 5), 16), tonumber(color:sub(6, 7), 16)
	return string.format("\27[38;2;%d;%d;%dm██\27[0m", r, g, b)
end

function M.pick(name, current, report, callback)
	local choices = vim.deepcopy(M.palette)
	table.insert(choices, { name = "Custom hex…", custom = true })
	vim.ui.select(choices, {
		prompt = "Color for " .. name,
		format_item = function(choice)
			if choice.custom then return "   " .. choice.name end
			return swatch(choice.color) .. " " .. choice.name .. "  " .. choice.color .. (choice.color == current and " (current)" or "")
		end,
		ubipi_select_layout = "compact",
	}, function(choice)
		if not choice then return end
		if not choice.custom then return callback(choice.color) end
		vim.ui.input({ prompt = "Hex color (#rrggbb): ", default = current }, function(value)
			if not value then return end
			value = vim.trim(value):lower()
			if not value:match("^#%x%x%x%x%x%x$") then return report(nil, "Use a hex color like #ca9ee6") end
			callback(value)
		end)
	end)
end

return M
