-- Machine-local stores.
local M = {}
local uv = vim.uv
function M.root(kind)
	local base
	if kind == "config" then base = vim.env.XDG_CONFIG_HOME else base = vim.env.XDG_STATE_HOME end
	if not base or base == "" then
		base = kind == "config" and vim.fs.joinpath(vim.fn.expand("~"), ".config") or vim.fs.joinpath(vim.fn.expand("~"), ".local", "state")
	end
	assert(base:sub(1, 1) == "/", "Frontend XDG roots must be absolute")
	if kind == "config" then return vim.fs.joinpath(base, "ubipi") end
	return vim.fs.joinpath(base, "ubipi", "frontend")
end
local function check_permissions(stat, kind)
	return kind == "config" or stat.uid == uv.getuid() and bit.band(stat.mode, 63) == 0
end
function M.prepare(directory, kind)
	vim.fn.mkdir(directory, "p", 448)
	local stat = assert((kind == "config" and uv.fs_stat or uv.fs_lstat)(directory))
	assert(stat.type == "directory" and check_permissions(stat, kind),
		"Frontend directory has invalid ownership or permissions: " .. directory)
end
function M.path(name, kind)
	local suffix = kind == "config" and ".yaml" or ".json"
	return vim.fs.joinpath(M.root(kind), name .. suffix)
end
local decoded_yaml = {}
function M.yaml(mode, source, name)
	local result = vim.system({ "node", vim.fs.joinpath(vim.g.ubipi_root, "pi/scripts/hosts-yaml.mjs"), mode, name },
		{ stdin = source, text = true }):wait()
	if result.code ~= 0 then error(vim.trim(result.stderr), 0) end
	return result.stdout
end
function M.load(name, initial, kind)
	local path = M.path(name, kind)
	local stat, err, code = (kind == "config" and uv.fs_stat or uv.fs_lstat)(path)
	if not stat then if code == "ENOENT" then return vim.deepcopy(initial) end; error(err) end
	M.prepare(vim.fs.dirname(path), kind)
	assert(stat.type == "file" and check_permissions(stat, kind), "Frontend file has invalid ownership or permissions: " .. path)
	local source = table.concat(vim.fn.readfile(path), "\n")
	if kind ~= "config" then return vim.json.decode(source) end
	local cached = decoded_yaml[path]
	if not cached or cached.source ~= source then
		local value = vim.json.decode(M.yaml("decode", source, name))
		cached = { source = source, value = value }
		decoded_yaml[path] = cached
	end
	return vim.deepcopy(cached.value)
end
local function replace(path, kind, prepare)
	local ok, result, message, code = pcall(function()
		-- Save through config symlinks, preserving the links themselves.
		if kind == "config" and uv.fs_lstat(path) then path = assert(uv.fs_realpath(path)) end
		M.prepare(vim.fs.dirname(path), kind)
		local lock = path .. ".lock"
		local fd, err, open_code = uv.fs_open(lock, "wx", 384)
		if not fd then
			if open_code == "EEXIST" then return nil, "Frontend store is busy; retry shortly: " .. tostring(err), "busy" end
			return nil, tostring(err), open_code
		end
		local temporary = path .. "." .. uv.os_getpid() .. ".tmp"
		local updated, value, detail = pcall(function()
			local answer, failure, source = prepare(path)
			if not answer then return nil, failure end
			if source then
				local out = assert(uv.fs_open(temporary, "wx", 384))
				local wrote, write_error = uv.fs_write(out, source, 0)
				local synced, sync_error = uv.fs_fsync(out)
				uv.fs_close(out)
				assert(wrote, write_error); assert(synced, sync_error)
				assert(uv.fs_rename(temporary, path))
			end
			return answer
		end)
		if uv.fs_lstat(temporary) then uv.fs_unlink(temporary) end
		uv.fs_close(fd); assert(uv.fs_unlink(lock))
		if not updated then error(value) end
		return value, detail
	end)
	if not ok then return nil, tostring(result) end
	return result, message, code
end
function M.update(name, initial, callback, kind)
	return replace(M.path(name, kind), kind, function()
		local data = M.load(name, initial, kind)
		local before = vim.deepcopy(data)
		local answer, failure = callback(data)
		if not answer then return nil, failure end
		if vim.deep_equal(before, data) then return answer end
		local source = vim.json.encode(data) .. "\n"
		if kind == "config" then source = M.yaml("encode", source, name) end
		return answer, nil, source
	end)
end

-- Compare raw text under the same lock as structured updates. Preserve comments
-- and allow invalid files to be opened for repair without parsing them first.
function M.read_config_text(path)
	local stat, err, code = uv.fs_stat(path)
	if not stat then if code == "ENOENT" then return nil end; error(err) end
	assert(stat.type == "file", "Expected a file: " .. path)
	return table.concat(vim.fn.readfile(path, "b"), "\n")
end
function M.save_config_text(path, original, source)
	return replace(path, "config", function(target)
		local current = M.read_config_text(target)
		if current == source then return true end
		if current ~= original then return nil, "File changed on disk. Your edits are intact. Use :e! to discard them and reload." end
		return true, nil, source
	end)
end
return M
