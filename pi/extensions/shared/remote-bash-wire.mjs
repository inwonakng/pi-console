// Shared by the bundled extension and service. Neither channel accepts local shell options.
export const REMOTE_BASH_REQUEST = "pi-console:remote-bash:";
export const REMOTE_BASH_CANCEL = "pi-console-remote-bash-cancel";
export const REMOTE_BASH_TIMEOUT = 60;
export const REMOTE_BASH_MAX_TIMEOUT = 300;
export const REMOTE_BASH_MAX_OUTPUT = 48 * 1024;
export const REMOTE_BASH_MAX_LINES = 2000;

export function remoteBashHost(value) {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}

export function remoteBashCommand(command, timeout) {
  return typeof command === "string" && command.trim().length > 0 && Buffer.byteLength(command) <= 16 * 1024 && !command.includes("\0")
    && typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0.01 && timeout <= REMOTE_BASH_MAX_TIMEOUT;
}

export function remoteBashResult(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 4
    && typeof value.output === "string" && Buffer.byteLength(value.output) <= REMOTE_BASH_MAX_OUTPUT
    && typeof value.truncated === "boolean" && Number.isInteger(value.exit_code) && value.exit_code >= 0 && value.exit_code <= 255
    && typeof value.wall_time_seconds === "number" && Number.isFinite(value.wall_time_seconds) && value.wall_time_seconds >= 0;
}
