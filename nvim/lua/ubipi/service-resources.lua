-- Bound read adapters for the existing inspectors. Never interpret owner paths locally.
local M = {}
local buffers, completion_cache, completion_pending = {}, {}, {}
local viewer_sequence, buffer_sequence = 0, 0
local MAX_VIEW_BYTES = 4 * 1024 * 1024

function M.invalidate()
	completion_cache, completion_pending = {}, {}
	viewer_sequence = viewer_sequence + 1
	local cmp = package.loaded["blink.cmp"]
	if cmp then
		cmp.cancel()
		-- cancel() alone leaves hidden, pending provider requests cached.
		require("blink.cmp.completion.trigger").hide()
	end
end

function M.for_buffer(buf) return buffers[buf or vim.api.nvim_get_current_buf()] end

-- Filename-only mapping. Native filetype detectors can consult frontend files.
function M.filetype(path)
	local extension = tostring(path or ""):match("%.([%w]+)$")
	return ({ md = "markdown", markdown = "markdown", json = "json", jsonl = "json", lua = "lua",
		py = "python", js = "javascript", ts = "typescript", sh = "sh", rs = "rust", go = "go",
		c = "c", h = "c", cpp = "cpp", yaml = "yaml", yml = "yaml", toml = "toml", diff = "diff", patch = "diff" })[extension] or "text"
end

function M.new(options)
	viewer_sequence = viewer_sequence + 1
	local captured = options.stamp()
	local resource = { label = options.label, context = options.key }
	local function alive() return options.current(captured) end
	function resource.select() viewer_sequence = viewer_sequence + 1 end
	function resource.current() return alive() end
	function resource.bind(buf, path)
		buffers[buf] = { resource = resource, path = path }
		vim.api.nvim_create_autocmd("BufWipeout", { buffer = buf, once = true, callback = function() buffers[buf] = nil end })
	end
	function resource.qualify(buf, title, path)
		buffer_sequence = buffer_sequence + 1
		vim.api.nvim_buf_set_name(buf, "ubipi://owner/" .. buffer_sequence .. "/" .. (title or "resource"):gsub("[^%w._-]", "-"))
		vim.bo[buf].buftype, vim.bo[buf].swapfile, vim.bo[buf].modeline = "nofile", false, false
		vim.bo[buf].modifiable, vim.bo[buf].readonly = false, true
		resource.bind(buf, path)
	end
	function resource.read(query, callback)
		if not alive() then options.notify("Thread context changed; reopen the resource."); return end
		viewer_sequence = viewer_sequence + 1
		local ticket = viewer_sequence
		local function fetch(payload)
			options.request("resource.read", vim.tbl_extend("force", payload, { runtimeRevision = captured.revision }), function(ok, result)
				if not alive() or ticket ~= viewer_sequence then return end
				if not ok then options.notify(result.message or "Could not read resource"); return end
				callback(result.data)
			end)
		end
		fetch(query)
	end
	-- Small complete documents preserve existing renderers. Large text uses explicit pages.
	function resource.document(query, callback, on_error)
		if not alive() then options.notify("Thread context changed; reopen the resource."); return end
		viewer_sequence = viewer_sequence + 1
		local ticket, parts, bytes = viewer_sequence, {}, 0
		local function fetch(payload)
			options.request("resource.read", vim.tbl_extend("force", payload, { runtimeRevision = captured.revision }), function(ok, result)
				if not alive() or ticket ~= viewer_sequence then return end
				if not ok then
					if on_error then on_error(result.message or "Could not read resource")
					else options.notify(result.message or "Could not read resource") end
					return
				end
				local page = result.data
				bytes = bytes + #page.text
				if bytes > MAX_VIEW_BYTES then
					options.notify("Document exceeds the 4 MiB rendered-view limit; opening paged text instead.")
					resource.open(query, "Large document", "text")
					return
				end
				table.insert(parts, page.text)
				if page.nextOffset and page.nextOffset ~= vim.NIL then
					fetch(vim.tbl_extend("force", query, { offset = page.nextOffset, version = page.version }))
				else callback(table.concat(parts), page) end
			end)
		end
		fetch(query)
	end
	function resource.open_readonly(query, title, filetype, anchor, on_dismiss)
		resource.read(query, function(page)
			require("ubipi.resource-viewer").open({ state = options.state, ui = { notify = options.notify },
				window = { parent = options.state.transcript_win }, resources = resource, on_dismiss = on_dismiss }, query, title, filetype, page, anchor)
		end)
	end
	function resource.open(query, title, filetype, anchor, on_dismiss)
		if query.kind == "file" and query.offset == nil and query.version == nil and resource.edit then
			resource.edit(query, title, filetype, anchor)
		else resource.open_readonly(query, title, filetype, anchor, on_dismiss) end
	end
	function resource.follow(destination, base)
		resource.select()
		if not alive() then options.notify("Thread context changed; reopen the resource."); return true end
		local scheme = destination:match("^(%a[%w+.-]*):")
		if scheme and scheme ~= "file" then
			if scheme == "https" or scheme == "http" or scheme == "mailto" or scheme == "zotero" then
				local _, err = vim.ui.open(destination)
				if err then options.notify(tostring(err)) end
			else options.notify("Unsupported link scheme: " .. scheme) end
			return true
		end
		if destination:sub(1, 2) == "//" then
			local _, err = vim.ui.open("https:" .. destination)
			if err then options.notify(tostring(err)) end
			return true
		end
		if scheme == "file" then
			-- Only an empty authority is a path on this owner. Never invoke the OS file opener.
			if not destination:match("^file:///") then options.notify("File links with a host name are not supported."); return true end
			destination = destination:sub(8)
		end
		local path, anchor = destination:match("^([^#]*)#(.*)$")
		path = path or destination
		path = path:gsub("%%(%x%x)", function(hex) return string.char(tonumber(hex, 16)) end)
		if path == "" then return false end
		if base and path:sub(1, 1) ~= "/" then path = (base:match("^(.*)/[^/]*$") or "") .. "/" .. path end
		path = vim.fs.normalize(path, { expand_env = false })
		resource.open({ kind = "file", path = path }, "File " .. path, M.filetype(path), anchor)
		return true
	end
	return resource
end

-- Owner saves are reconciled only by their original request ID. `pending` holds it
-- until a terminal receipt; edits made meanwhile stay unsaved.
-- `settles` optionally drops direct responses that arrive for a stale context.
function M.saver(options, captured, page, settles)
	local saver = { resource_id = page.resourceId }
	local version, submitted, tick, buf = page.version, nil, nil, nil
	local function contents()
		return table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") .. (vim.bo[buf].endofline and "\n" or "")
	end
	local function status(receipt)
		if not receipt or receipt.id ~= saver.pending or receipt.status == "accepted" then return end
		if receipt.status == "completed" and receipt.result and receipt.result.resourceId then
			version, saver.resource_id = receipt.result.resourceVersion, receipt.result.resourceId
			saver.pending = nil
			local open = vim.api.nvim_buf_is_valid(buf)
			if open and (vim.api.nvim_buf_get_changedtick(buf) ~= tick or contents() ~= submitted) then
				options.notify("An earlier version of the workspace file is saved. Newer edits are not saved; use :w again.")
			else
				if open then vim.bo[buf].modified = false end
				options.notify("Workspace file saved.")
			end
		elseif receipt.status == "failed" then
			saver.pending = nil
		end
	end
	function saver.lookup()
		local id, waiting = saver.pending, true
		local sent = options.request("command.status", { commandId = id, serviceEpoch = captured.epoch }, function(ok, receipt)
			if settles and not settles() then return end
			if ok then status(receipt)
			else waiting = false; options.notify("Save status unavailable.") end
		end)
		if sent then return function() return waiting and saver.pending == id and options.current(captured) end end
	end
	function saver.send(target)
		buf = target
		submitted, tick = contents(), vim.api.nvim_buf_get_changedtick(buf)
		local failed, not_sent
		local id = options.command("workspace.review.save", { resourceId = saver.resource_id, expectedVersion = version, text = submitted }, function(ok, receipt)
			if settles and not settles() then return end
			if ok then status(receipt)
			else
				failed, not_sent = true, receipt.delivery == "not_sent"
				if not_sent then saver.pending = nil end
			end
		end, options.control_stamp(), status)
		if not id or not_sent then return end
		saver.pending = id
		vim.b[buf].ubipi_review_command_id, vim.b[buf].ubipi_review_command_epoch = id, captured.epoch
		return function() return not failed and saver.pending == id and options.current(captured) end
	end
	return saver
end

-- Draft buffers and commands come from the frontend's existing recovery/receipt path.
-- A file path is only display/link metadata; it never names a frontend file to write.
function M.edit(options, resource, query, title, filetype, anchor)
	local captured = options.stamp()
	local function alive() return options.current(captured) end
	resource.read({ kind = "workspaceFile", path = query.path }, function(page)
		if not page.resourceId or page.resourceId == vim.NIL then
			if page.unsupported and page.unsupported ~= vim.NIL then options.notify(page.unsupported .. "; opening read-only text.") end
			resource.open_readonly(query, title, filetype, anchor)
			return
		end
		local saver = M.saver(options, captured, page, alive)
		local buf
		local function lookup()
			if not saver.pending then return end
			if not alive() then options.notify("Thread context changed; inspect the original command via :UbipiLogs / :UbipiDrafts."); return end
			return saver.lookup()
		end
		local function save()
			if saver.pending then options.notify("Unresolved save; checking the original request only."); return lookup() end
			if not alive() then options.notify("Thread context changed; cannot save."); return end
			return saver.send(buf)
		end
		buffer_sequence = buffer_sequence + 1
		buf = options.draft("ubipi://owner-file/" .. buffer_sequence .. "/" .. (title or page.path):gsub("[^%w._-]", "-"), page.text, save, nil, nil, true)
		local value = vim.split(page.text, "\n", { plain = true })
		local eol = #value > 1 and value[#value] == ""
		if eol then table.remove(value) end
		vim.bo[buf].modeline, vim.bo[buf].swapfile = false, false
		vim.bo[buf].buftype, vim.bo[buf].modifiable, vim.bo[buf].readonly = "acwrite", true, false
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, value)
		vim.bo[buf].filetype = filetype or M.filetype(page.path)
		vim.bo[buf].endofline, vim.bo[buf].fixendofline, vim.bo[buf].modified = eol, false, false
		vim.b[buf].ubipi_review_path = page.reviewPath
		vim.b[buf].ubipi_review_host, vim.b[buf].ubipi_review_thread = options.owner, captured.thread
		resource.bind(buf, page.path)
		vim.keymap.set("n", "gS", lookup, { buffer = buf, desc = "Look up original save" })
		vim.keymap.set("n", "gO", function()
			-- Separate owner view: no refresh ever replaces the user's draft.
			resource.open_readonly(query, "Saved file " .. page.path, filetype)
		end, { buffer = buf, desc = "Inspect saved file content (preserve draft)" })
		vim.keymap.set("n", "<CR>", function() require("ubipi.utils.markdown-links").follow(nil, resource) end,
			{ buffer = buf, desc = "Follow link" })
		if anchor then pcall(require("ubipi.utils.markdown-links").jump_to_heading, anchor) end
	end)
end

function M.complete(options, prefix, callback)
	local key = options.key .. ":" .. prefix
	local captured = options.stamp()
	if not options.current(captured) then callback({ entries = {} }); return end
	local cached = completion_cache[key]
	if cached and vim.uv.hrtime() - cached.time < 5000000000 then callback(cached.data); return end
	-- Typing/backspacing within the same directory shares one owner scan and page chain.
	local listener = { callback = callback }
	local cancel = function() listener.callback = nil end
	local pending = completion_pending[key]
	if pending then table.insert(pending, listener); return cancel end
	pending = { listener }
	completion_pending[key] = pending
	local entries, offset, truncated, truncation_reason = {}, nil, false, nil
	local function finish(data)
		if completion_pending[key] == pending then completion_pending[key] = nil end
		for _, subscriber in ipairs(pending) do if subscriber.callback then subscriber.callback(data) end end
	end
	local function fetch()
		local query = { runtimeRevision = captured.revision, prefix = prefix, offset = offset }
		options.request("resource.complete", query, function(ok, result)
			if not options.current(captured) then finish({ entries = {} }); return end
			local listening = false
			for _, subscriber in ipairs(pending) do if subscriber.callback then listening = true; break end end
			if not listening then finish({ entries = {} }); return end
			if not ok then finish({ entries = {}, error = result.message }); return end
			vim.list_extend(entries, result.data.entries or {})
			truncated = truncated or result.data.truncated == true
			local reason = result.data.truncationReason
			if type(reason) == "string" then truncation_reason = truncation_reason or reason end
			offset = result.data.nextOffset
			local more = offset and offset ~= vim.NIL
			if more and #entries < 50000 then fetch(); return end
			local data = { entries = entries, truncated = truncated or more == true,
				truncationReason = truncation_reason or (more and "Directory completion exceeds 50,000 entry limit" or nil) }
			completion_cache = { [key] = { data = data, time = vim.uv.hrtime() } }
			finish(data)
		end)
	end
	fetch()
	return cancel
end
return M
