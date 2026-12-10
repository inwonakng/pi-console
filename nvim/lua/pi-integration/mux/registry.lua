-- One private directory per server generation, shared by frontends and launchers.
local uv = vim.uv
local json = require("pi-integration.utils.json")
local Registry = {}
Registry.__index = Registry
local roles = { conversation = true, overview = true, sidebar = true }

local function valid_pid(pid)
	return type(pid) == "number" and pid > 0 and pid <= 2147483647 and pid == math.floor(pid)
end

function Registry.open(kind, identity, generation)
	assert(kind:match("^%l+$") and identity and identity ~= "" and generation, "Missing multiplexer server identity")
	-- tmux jobs inherit the server's environment, not the editor's.
	local user = uv.os_get_passwd()
	local state = vim.fs.joinpath(user.homedir, ".local", "state")
	local private = vim.fs.joinpath(state, "pi-console")
	local parent = vim.fs.joinpath(private, "registry")
	local server = vim.fs.joinpath(parent, kind .. "-" .. vim.fn.sha256(identity))
	local path = vim.fs.joinpath(server, vim.fn.sha256(generation))
	return setmetatable({ path = path, server = server, state = state,
		dirs = { private, parent, server, path }, uid = user.uid }, Registry)
end

function Registry:check_dirs(create, stop_at)
	if create and not uv.fs_stat(self.state) then
		local ok, err = pcall(vim.fn.mkdir, self.state, "p", 448)
		if not ok then return nil, err end
	end
	for _, dir in ipairs(self.dirs) do
		local stat, err, code = uv.fs_lstat(dir)
		if not stat and code == "ENOENT" and create then
			local created, mkdir_err, mkdir_code = uv.fs_mkdir(dir, 448) -- 0700
			if not created and mkdir_code ~= "EEXIST" then return nil, mkdir_err, mkdir_code end
			stat, err, code = uv.fs_lstat(dir)
		end
		if not stat then return nil, err, code end
		if stat.type ~= "directory" or stat.uid ~= self.uid or stat.mode % 512 ~= 448 then
			return nil, "Not a private registry directory: " .. dir
		end
		if dir == stop_at then break end
	end
	return true
end

local function filename(pane, pid)
	return vim.fn.sha256(pane) .. "." .. pid .. ".json"
end

local function read(path)
	local fd = uv.fs_open(path, "r", 0)
	if not fd then return end
	local stat = uv.fs_fstat(fd)
	local raw = stat and stat.type == "file" and uv.fs_read(fd, stat.size, 0)
	uv.fs_close(fd)
	local entry = raw and json.decode_object(raw)
	if entry and entry.version == 1 and type(entry.pane) == "string" and roles[entry.role]
		and valid_pid(entry.pid) and type(entry.updated) == "number" then return entry end
end

local function write_file(self, name, payload)
	local ok, err = self:check_dirs(true)
	if not ok then return nil, err end
	local fd, temporary = uv.fs_mkstemp(vim.fs.joinpath(self.path, ".tmp-XXXXXX"))
	if not fd then return nil, temporary end
	local written, write_err = uv.fs_write(fd, payload, 0)
	local closed, close_err = uv.fs_close(fd)
	local published, publish_err
	if written == #payload and closed then
		published, publish_err = uv.fs_rename(temporary, vim.fs.joinpath(self.path, name))
	end
	if published then return true end
	uv.fs_unlink(temporary)
	return nil, write_err or close_err or publish_err or "Incomplete registry write"
end

local function write(self, pane, pid, snapshot)
	assert(type(pane) == "string" and pane ~= "" and valid_pid(pid) and roles[snapshot.role], "Invalid registry entry")
	return write_file(self, filename(pane, pid), json.encode(vim.tbl_extend("force", snapshot, {
		version = 1, pane = pane, pid = pid, updated = os.time(),
	})))
end

local function label_file(window)
	return "window-" .. vim.fn.sha256(window) .. ".label"
end

function Registry:window_label(window)
	if not self:check_dirs() then return end
	local path = vim.fs.joinpath(self.path, label_file(window))
	local stat = uv.fs_lstat(path)
	if not stat or stat.type ~= "file" then return end
	local fd = uv.fs_open(path, "r", 0)
	if not fd then return end
	local label = uv.fs_read(fd, stat.size, 0)
	uv.fs_close(fd)
	return label
end

function Registry:write_window_label(window, label)
	return write_file(self, label_file(window), label)
end

function Registry:consume_reservations(pane)
	for _, entry in ipairs(self:snapshot(pane) or {}) do
		if entry.reservation == true then self:clear(pane, entry.pid) end
	end
end

function Registry:write(pane, pid, snapshot)
	local written, err = write(self, pane, pid, snapshot)
	if not written then return nil, err end
	self:consume_reservations(pane)
	return true
end

local function has_editor(records)
	for _, entry in ipairs(records) do
		if not entry.reservation and uv.kill(entry.pid, 0) ~= nil then return true end
	end
	return false
end

function Registry:reserve(pane, pid, role, fields)
	local records, scan_err = self:snapshot(pane)
	if not records then return nil, scan_err end
	if has_editor(records) then return true end
	-- The pane launcher remains alive while the editor runs as a separate PID.
	local snapshot = vim.tbl_extend("force", fields or {}, { role = role, reservation = true })
	if role == "conversation" then
		snapshot = vim.tbl_extend("keep", snapshot, {
			build = require("pi-integration.build-info").snapshot(), frontend_attachment = true,
			title = "Conversation", status = "Starting", is_starting = true, activity = "Starting pi-console",
		})
	end
	local written, err = write(self, pane, pid, snapshot)
	if not written then return nil, err end
	-- The editor may have published between the check and our rename.
	if has_editor(self:snapshot(pane) or {}) then self:clear(pane, pid) end
	return true
end

function Registry:clear(pane, pid)
	if self:check_dirs() then uv.fs_unlink(vim.fs.joinpath(self.path, filename(pane, pid))) end
end

local function scan_records(path, prefix)
	local scan, scan_err = uv.fs_scandir(path)
	if not scan then return nil, scan_err end
	local records = {}
	while true do
		local name, kind = uv.fs_scandir_next(scan)
		if not name then break end
		if kind == "file" and (not prefix or name:sub(1, #prefix) == prefix) and name:match("^%x+%.%d+%.json$") then
			local entry = read(vim.fs.joinpath(path, name))
			if entry and filename(entry.pane, entry.pid) == name then table.insert(records, entry) end
		end
	end
	return records
end

-- Take the snapshot before a full pane query so pruning cannot mistake a
-- newly created pane for a dead one.
function Registry:snapshot(pane)
	local ok, err, code = self:check_dirs()
	if not ok then
		if code == "ENOENT" then return {} end
		return nil, err
	end
	return scan_records(self.path, pane and vim.fn.sha256(pane) .. ".")
end

local function has_live_writer(records)
	for _, entry in ipairs(records) do
		local alive, _, code = uv.kill(entry.pid, 0)
		if alive ~= nil or code == "EPERM" then return true end
	end
	return false
end

local function has_live_lock(path)
	local scan = uv.fs_scandir(path)
	if not scan then return true end -- Don't prune a directory we couldn't check.
	local now = os.time()
	while true do
		local name = uv.fs_scandir_next(scan)
		if not name then return false end
		if name:sub(1, 5) == "lock-" then
			local stat = uv.fs_lstat(vim.fs.joinpath(path, name))
			-- Match the stale-lock cutoff in rex/scripts/action.lua.
			if stat and stat.type == "directory" and now - stat.mtime.sec <= 10 then return true end
		end
	end
end

-- Returns true if the caller's verification hook was invoked.
function Registry:prune_generations(verify)
	if not self:check_dirs(false, self.server) then return end
	local scan = uv.fs_scandir(self.server)
	if not scan then return end
	local siblings = {}
	while true do
		local name, kind = uv.fs_scandir_next(scan)
		if not name then break end
		local path = vim.fs.joinpath(self.server, name)
		if kind == "directory" and #name == 64 and name:match("^%x+$") and path ~= self.path then
			table.insert(siblings, path)
		end
	end
	if #siblings == 0 then return end
	-- Verify the current generation after scanning. Siblings can belong to
	-- other live local servers, so check their writers just before deletion.
	verify(function()
		for _, path in ipairs(siblings) do
			if not has_live_lock(path) then
				local records = scan_records(path)
				if records and not has_live_writer(records) then vim.fn.delete(path, "rf") end
			end
		end
	end)
	return true
end

local function preferred(entry, other)
	if not other then return true end
	local reservation, other_reservation = entry.reservation == true, other.reservation == true
	if reservation ~= other_reservation then return not reservation end
	if entry.updated ~= other.updated then return entry.updated > other.updated end
	return entry.pid > other.pid
end

-- Pass live only for a successful full-server pane query: only then may a
-- reader prune. For a window/session query, callers intersect locally.
function Registry:entries(records, live)
	if not records then
		local err
		records, err = self:snapshot()
		if not records then return nil, err end
	end
	local entries, now = {}, os.time()
	for _, entry in ipairs(records) do
		if (not live or live[entry.pane]) and uv.kill(entry.pid, 0) ~= nil then
			if preferred(entry, entries[entry.pane]) then
				if entry.role == "conversation" and type(entry.status) == "string" and now - entry.updated > 10 then
					entry.status = "Unresponsive"
				end
				entries[entry.pane] = entry
			end
		elseif live then
			-- The pane and writer PID are both in the path; a replacement
			-- publishes elsewhere and cannot be unlinked here.
			self:clear(entry.pane, entry.pid)
		end
	end
	return entries
end

return Registry
