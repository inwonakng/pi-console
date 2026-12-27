import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parseDocument } from "yaml";

const mapping = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = (value) => createHash("sha256").update(value).digest("hex");
function load(path, privateState) {
	const inspect = privateState ? lstatSync : statSync;
	let file;
	try { file = inspect(path); }
	catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
	const directory = inspect(dirname(path));
	const privateMode = (stat) => stat.uid === process.getuid?.() && !(stat.mode & 0o077);
	if (!file.isFile() || !directory.isDirectory()
		|| privateState && (!privateMode(file) || !privateMode(directory))) {
		throw new Error("Frontend store has invalid ownership or permissions: " + path);
	}
	return readFileSync(path, "utf8");
}

function hostEntries(channel) {
	if (channel !== "stable" && channel !== "dev") throw new Error("Invalid frontend channel");
	const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	if (!isAbsolute(config)) throw new Error("XDG_CONFIG_HOME must be absolute");
	const source = load(join(config, "pi-console", channel === "dev" ? "hosts-dev.yaml" : "hosts.yaml"), false);
	let data = { version: 1, hosts: [] };
	if (source !== undefined) {
		const document = parseDocument(source);
		const problem = document.errors[0] ?? document.warnings[0];
		if (problem) throw problem;
		data = document.toJS();
	}
	if (!mapping(data) || data.version !== 1 || !Array.isArray(data.hosts)) throw new Error("Invalid hosts file");
	let local;
	for (const target of data.hosts) {
		if (!mapping(target)) throw new Error("Invalid host entry");
		if (target.remote === undefined && target.root === undefined) {
			if (local) throw new Error("Duplicate local host entry");
			if (target.hub !== undefined && typeof target.hub !== "boolean") throw new Error("Local host hub must be a boolean");
			local = target;
		} else if (target.hub !== undefined) throw new Error("Only the built-in local host can set hub");
	}
	return { hosts: data.hosts, local };
}

/** Server startup needs the local role, not the frontend's saved identity pins. */
export function localProjectHub(channel) {
	return hostEntries(channel).local?.hub === true;
}

/** Read-only counterpart of frontend-store/service-hosts. Reload on every call. */
export function readHostRegistry(channel, includeLocal = false) {
	const { hosts, local } = hostEntries(channel);
	const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	if (!isAbsolute(state)) throw new Error("XDG_STATE_HOME must be absolute");
	const pinsSource = load(join(state, "pi-console", "frontend", channel, "host-identities.json"), true);
	const pins = pinsSource === undefined ? {} : JSON.parse(pinsSource);
	if (!mapping(pins) || Object.values(pins).some((identity) => typeof identity !== "string" || !identity)) {
		throw new Error("Invalid saved host identities");
	}
	if (includeLocal && !local) hosts.unshift({});
	const seen = new Set();
	return hosts.map((target) => {
		if (target.remote !== undefined && (typeof target.remote !== "string" || !target.remote.trim())
			|| target.root !== undefined && (typeof target.root !== "string" || !isAbsolute(target.root) || target.root.includes("\0"))
			|| target.remote !== undefined && target.root !== undefined
			|| target.alias !== undefined && (typeof target.alias !== "string" || /[\x00-\x1f\x7f]/.test(target.alias))
			|| target.enabled !== undefined && typeof target.enabled !== "boolean"
			|| target.host_id !== undefined && (typeof target.host_id !== "string" || !target.host_id)) {
			throw new Error("Invalid host entry");
		}
		if (target.remote !== undefined) {
			const url = new URL(target.remote);
			if (url.protocol !== "http:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
				throw new Error("Remote endpoint must be an HTTP origin without user info, path, query or fragment");
			}
		}
		const pinKey = target.remote === undefined && target.root === undefined ? "local"
			: "endpoint:" + digest(JSON.stringify([target.remote || "", target.root || ""]));
		if (seen.has(pinKey)) throw new Error("Duplicate configured endpoint");
		seen.add(pinKey);
		return {
			key: "host-" + digest(pinKey),
			alias: target.alias?.trim() ? target.alias : target.remote || target.root || "localhost",
			enabled: target.enabled !== false,
			hostId: Object.hasOwn(pins, pinKey) ? pins[pinKey] : target.host_id,
			remote: target.remote,
			root: target.root,
		};
	});
}
