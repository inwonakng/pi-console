-- Hosts store group colors; this module only turns them into highlights.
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
	group = vim.api.nvim_create_augroup("PiGroupColors", { clear = true }),
	callback = function() defined = {} end,
})

function M.color(name)
	if not name or name == "Ungrouped" then return nil end
	return require("pi-integration.service-hosts").group_color(name)
end

local function define(color, title)
	local hl = (title and "PiGroupTitle_" or "PiGroup_") .. color:sub(2)
	if not defined[hl] then
		vim.api.nvim_set_hl(0, hl, { fg = color, bold = title or nil })
		defined[hl] = true
	end
	return hl
end

-- Ungrouped is gray. Groups from hosts without colors return nil.
function M.highlight(name, color, title)
	if not name or name == "Ungrouped" then return title and "PiUngroupedTitle" or "PiUngrouped" end
	color = color or M.color(name)
	if type(color) ~= "string" or not color:match("^#%x%x%x%x%x%x$") then return nil end
	return define(color:lower(), title)
end

-- A side bar in column 0, which the overview and sidebar leave blank.
function M.stripe(buf, ns, row, group)
	local hl = M.highlight(group)
	if hl then
		vim.api.nvim_buf_set_extmark(buf, ns, row, 0, { virt_text = { { "▎", hl } }, virt_text_pos = "overlay" })
	end
end

local function swatch(color)
	local r, g, b = tonumber(color:sub(2, 3), 16), tonumber(color:sub(4, 5), 16), tonumber(color:sub(6, 7), 16)
	return string.format("\27[38;2;%d;%d;%dm██\27[0m", r, g, b)
end

function M.pick(name, report)
	if not name then return report(nil, "Select a group or conversation first") end
	if name == "Ungrouped" then return report(nil, "Ungrouped has no color") end
	local current = M.color(name)
	local choices = vim.deepcopy(M.palette)
	table.insert(choices, { name = "Custom hex…", custom = true })
	vim.ui.select(choices, {
		prompt = "Color for " .. name,
		format_item = function(choice)
			if choice.custom then return "   " .. choice.name end
			return swatch(choice.color) .. " " .. choice.name .. "  " .. choice.color .. (choice.color == current and " (current)" or "")
		end,
		pi_select_layout = "compact",
	}, function(choice)
		if not choice then return end
		local function apply(color) report(require("pi-integration.service-hosts").set_group_color(name, color)) end
		if not choice.custom then return apply(choice.color) end
		vim.ui.input({ prompt = "Hex color (#rrggbb): ", default = current }, function(value)
			if not value then return end
			value = vim.trim(value):lower()
			if not value:match("^#%x%x%x%x%x%x$") then return report(nil, "Use a hex color like #ca9ee6") end
			apply(value)
		end)
	end)
end

return M
