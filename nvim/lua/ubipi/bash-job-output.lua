local time_utils = require("ubipi.utils.time")

local M = {}

local function job_details(output)
	local details = output.details
	if type(details) ~= "table" then return nil end
	if output.name == "bash" then
		local launch = details.background
		if type(launch) == "table" and launch.kind == "bash_job_started" and type(launch.jobId) == "string" then
			return launch
		end
	elseif output.name == "bash_control" then
		if (details.kind == "bash_job_result" and type(details.job) == "table"
				and type(details.stdout) == "table" and type(details.stderr) == "table")
			or (details.kind == "bash_job_list" and type(details.jobs) == "table")
			or (details.kind == "bash_inspect_cancelled" and type(details.jobId) == "string") then
			return details
		end
	end
end

local function bash_command(output)
	local display = output.display
	if type(display) == "table" and display.kind == "bash" and type(display.command) == "string" then
		return display.command
	end
	local args = output.args
	return type(args) == "table" and type(args.command) == "string" and args.command or nil
end

local function single_line(text)
	return vim.trim((text:gsub("[%c%s]+", " ")))
end

local function duration(job)
	local first = time_utils.parse_timestamp(job.startedAt) or time_utils.parse_timestamp(job.createdAt)
	local last = time_utils.parse_timestamp(job.endedAt)
	if not first or not last then return nil end
	local seconds = math.max(0, math.floor(last - first))
	return seconds >= 60 and ("%dm %ds"):format(math.floor(seconds / 60), seconds % 60) or (seconds .. "s")
end

-- Unresolved covers both an unconfirmed exit and a final state that was not saved.
function M.state_label(job)
	if job.state ~= "unresolved" then return job.state end
	return job.cleanup == "unresolved" and "may still be running" or "final state not saved"
end

local function failure(job, is_error)
	if job.sandboxBlocked == true then return "sandbox blocked" end
	if job.cleanup == "unresolved" then return "may still be running" end
	if job.stopReason == "deadline" then return "deadline" end
	if job.stopReason == "owner_shutdown" then return "owner shutdown" end
	if type(job.error) == "string" then return "error" end
	if job.state == "unresolved" then return M.state_label(job) end
	if job.stopReason == "stop" then return nil end
	if type(job.signal) == "string" then return job.signal end
	if type(job.exitCode) == "number" and job.exitCode ~= 0 then return "exit " .. job.exitCode end
	if is_error then return "failed" end
end

function M.failed(output)
	local details = job_details(output)
	if details and details.kind == "bash_job_result" then
		return failure(details.job, output.is_error) ~= nil
	end
end

local function args_for_control(output)
	return type(output.args) == "table" and output.args or {}
end

local function cancelled_status(output)
	return args_for_control(output).action == "stop" and "result wait cancelled" or "wait cancelled · still running"
end

function M.summary(output, command_label, line_count)
	local details = job_details(output)
	if not details then return nil end
	if details.kind == "bash_job_started" then
		return "Bash: " .. command_label(bash_command(output)) .. " · background job " .. details.jobId
	elseif details.kind == "bash_job_list" then
		local running = 0
		for _, job in ipairs(details.jobs) do
			if job.state == "running" or job.state == "starting" then running = running + 1 end
		end
		return ("Background jobs · %d (%d running)"):format(#details.jobs, running)
	elseif details.kind == "bash_inspect_cancelled" then
		return "Background job: " .. details.jobId .. " · " .. cancelled_status(output)
	end

	local job = details.job
	local status
	local reason = failure(job, output.is_error)
	if reason then
		status = "✗ " .. reason
	elseif job.stopReason == "stop" then
		status = "stopped" .. (type(job.signal) == "string" and (" · " .. job.signal) or "")
	elseif job.state == "terminal" and job.exitCode == 0 then
		status = "✓ exit 0"
	else
		local lines = line_count(details.stdout.text) + line_count(details.stderr.text)
		status = M.state_label(job) .. (lines > 0 and (" · " .. lines .. (lines == 1 and " line" or " lines")) or "")
	end
	local elapsed = duration(job)
	return "Background job: " .. command_label(job.command) .. " · " .. status .. (elapsed and (" · " .. elapsed) or "")
end

local function render_stream(name, stream)
	local label = name .. " · "
	if stream.totalBytes == 0 then return label .. "empty" end
	if stream.eof and stream.offset == 0 then
		label = label .. stream.totalBytes .. " bytes · complete"
	else
		label = label .. ("bytes %d–%d of %d"):format(stream.offset, stream.nextOffset, stream.totalBytes)
		label = label .. (stream.eof and " · complete" or (" · next " .. name .. "Offset=" .. stream.nextOffset))
	end
	return label .. (stream.text ~= "" and ("\n" .. stream.text) or "")
end

local function render_result(output, details)
	local job = details.job
	local args = args_for_control(output)
	local action = args.action == "stop" and "stop" or (args.wait == true and "inspect (wait)" or "inspect")
	local header = { action, "job " .. job.jobId, M.state_label(job) }
	if type(job.exitCode) == "number" then table.insert(header, "exit " .. job.exitCode) end
	if type(job.signal) == "string" then table.insert(header, job.signal) end
	local elapsed = duration(job)
	if elapsed then table.insert(header, elapsed) end
	if job.cleanup ~= "unresolved" then table.insert(header, "cleanup " .. job.cleanup) end
	if type(job.stopReason) == "string" then table.insert(header, "stop reason: " .. job.stopReason) end
	if job.sandboxBlocked == true then table.insert(header, "sandbox blocked") end
	if type(job.error) == "string" then table.insert(header, "error: " .. single_line(job.error)) end

	local stdout = render_stream("stdout", details.stdout)
	return {
		heading = { table.concat(header, " · "), "cwd: " .. single_line(job.cwd) },
		command = job.command,
		text = stdout .. (stdout:sub(-1) == "\n" and "\n" or "\n\n") .. render_stream("stderr", details.stderr),
	}
end

local function render_list(details)
	local rows = { { "STATE", "EXIT", "DURATION", "JOB", "COMMAND" } }
	for _, job in ipairs(details.jobs) do
		local exit = type(job.exitCode) == "number" and tostring(job.exitCode)
			or type(job.signal) == "string" and job.signal or "-"
		table.insert(rows, { M.state_label(job), exit, duration(job) or "-", job.jobId, single_line(job.command) })
	end
	local widths = { 0, 0, 0, 0 }
	for _, row in ipairs(rows) do
		for i = 1, #widths do widths[i] = math.max(widths[i], #row[i]) end
	end
	local lines = {}
	for _, row in ipairs(rows) do
		for i = 1, #widths do row[i] = row[i] .. string.rep(" ", widths[i] - #row[i]) end
		table.insert(lines, table.concat(row, "  "))
	end
	if type(details.nextOffset) == "number" then
		vim.list_extend(lines, { "", "More jobs · next offset=" .. details.nextOffset })
	end
	return table.concat(lines, "\n")
end

function M.render(output)
	local details = job_details(output)
	if not details then return nil end
	if details.kind == "bash_job_started" then
		local time = type(details.startedAt) == "string" and time_utils.format_timestamp(details.startedAt) or nil
		return {
			command = bash_command(output),
			text = "Started in background · job " .. details.jobId .. (time and (" · " .. time) or ""),
		}
	elseif details.kind == "bash_job_list" then
		return { text = render_list(details) }
	elseif details.kind == "bash_inspect_cancelled" then
		return { text = "Job " .. details.jobId .. " · " .. cancelled_status(output) }
	end
	return render_result(output, details)
end

return M
