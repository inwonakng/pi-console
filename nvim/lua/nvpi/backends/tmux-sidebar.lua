local M = { hook = "window-resized[7310]" }

function M.recorded_pane(target, run)
	local hooks = run({ "show-hooks", "-w", "-t", target })
	-- Match the pane ID in the resize hook's --reflow WINDOW PANE arguments.
	return hooks and ("\n" .. hooks):match("\nwindow%-resized%[7310%][^\n]*%-%-reflow @%d+ (%%%d+)")
end

function M.is_companion(pane, recorded, entry)
	return pane == recorded or entry and entry.role == "sidebar" and entry.companion == true
end

return M
