import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parseDocument } from "yaml";

const mapping = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = (value) => createHash("sha256").update(value).digest("hex");
function load(path, privateState) {
	const inspect = privateState ? lstatSync : statSync;
	let file;
	try {
		if (!privateState) path = realpathSync(path); // Config symlinks are allowed; check the actual authority file.
		file = inspect(path);
	} catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
	const directory = inspect(dirname(path));
	const ownedMode = (stat) => stat.uid === process.getuid?.() && !(stat.mode & (privateState ? 0o077 : 0o022));
	if (!file.isFile() || !directory.isDirectory() || !ownedMode(file) || !ownedMode(directory)) {
		throw new Error("Frontend store has invalid ownership or permissions: " + path);
	}
	return readFileSync(path, "utf8");
}

/** Legacy HTTP entries keep their host and port, but are only ever dialed using TLS. */
export function peerEndpoint(value) {
	if (typeof value !== "string" || !/^https?:\/\/[^/?#@\s]+\/?$/i.test(value) || /[\\\x00-\x20\x7f]/.test(value)) {
		throw new Error("Remote endpoint must be an HTTPS origin (legacy HTTP entries are accepted)");
	}
	const url = new URL(value);
	if (url.protocol === "http:") {
		const port = url.port || "80";
		url.protocol = "https:";
		url.port = port;
	}
	return url.origin;
}

function registryPath() {
	const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	if (!isAbsolute(config)) throw new Error("XDG_CONFIG_HOME must be absolute");
	return join(config, "ubipi", "hosts.yaml");
}

function pinsPath() {
	const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	if (!isAbsolute(state)) throw new Error("XDG_STATE_HOME must be absolute");
	return join(state, "ubipi", "frontend", "host-identities.json");
}
const pinKeyFor = (remote, root) => remote === undefined && root === undefined ? "local"
	: "endpoint:" + digest(JSON.stringify([remote || "", root || ""]));
function peerPinKeys(endpoint, spelling) {
	const url = new URL(endpoint);
	const old = `http://${url.hostname}:${url.port || "443"}`;
	return [spelling, endpoint, `${endpoint}/`, old, `${old}/`,
		...(!url.port ? [`${endpoint}:443`, `${endpoint}:443/`] : []),
		...(url.port === "80" ? [`http://${url.hostname}`, `http://${url.hostname}/`] : [])]
		.map((remote) => pinKeyFor(remote));
}

function registryDocument(source) {
	const document = parseDocument(source);
	const problem = document.errors[0] ?? document.warnings[0];
	if (problem) throw problem;
	const data = document.toJS();
	const hosts = Array.isArray(data) ? data : data?.hosts;
	if (!Array.isArray(hosts) || (data.version !== undefined && data.version !== 1)) throw new Error("Invalid hosts file");
	return { document, hosts, path: Array.isArray(data) ? [] : ["hosts"] };
}

function hostEntries() {
	const source = load(registryPath(), false);
	const hosts = source === undefined ? [] : registryDocument(source).hosts;
	let local, hub;
	for (const target of hosts) {
		if (!mapping(target)) throw new Error("Invalid host entry");
		if (target.remote === undefined && target.root === undefined) {
			if (local) throw new Error("Duplicate local host entry");
			local = target;
		}
		if (target.hub !== undefined && (typeof target.hub !== "boolean" || target.root !== undefined)) throw new Error("Invalid host hub setting");
		if (target.hub) {
			if (hub) throw new Error("Only one host can be the project hub");
			hub = target;
		}
	}
	return { hosts, local, hub };
}

/** Server startup needs the local role, not the frontend's saved identity pins. */
export function localProjectHub(localOrigins = []) {
	const { local, hub } = hostEntries();
	return !!hub && (hub === local || localOrigins.includes(hub.remote));
}

/** Read-only counterpart of frontend-store/service-hosts. Reload on every call. */
export function readHostRegistry(includeLocal = false, localOrigins = []) {
	const { hosts, local } = hostEntries();
	const pinsSource = load(pinsPath(), true);
	const pins = pinsSource === undefined ? {} : JSON.parse(pinsSource);
	if (!mapping(pins) || Object.entries(pins).some(([key, identity]) => !/^(local|endpoint:[a-f0-9]{64})$/.test(key)
		|| typeof identity !== "string" || !/^[\w-]{1,128}$/.test(identity))) {
		throw new Error("Invalid saved host identities");
	}
	const self = hosts.find(target => target.enabled !== false && target.remote && localOrigins.includes(target.remote));
	if ((includeLocal || self) && !local) hosts.unshift({});
	const seen = new Set(), remoteIds = new Set();
	const entries = hosts.map((target) => {
		if (target.remote !== undefined && (typeof target.remote !== "string" || !target.remote.trim())
			|| target.root !== undefined && (typeof target.root !== "string" || !isAbsolute(target.root) || target.root.includes("\0"))
			|| target.remote !== undefined && target.root !== undefined
			|| target.alias !== undefined && (typeof target.alias !== "string" || /[\x00-\x1f\x7f]/.test(target.alias))
			|| target.enabled !== undefined && typeof target.enabled !== "boolean"
			|| target.host_id !== undefined && (typeof target.host_id !== "string" || !/^[\w-]{1,128}$/.test(target.host_id))) {
			throw new Error("Invalid host entry");
		}
		const endpoint = target.remote === undefined ? undefined : peerEndpoint(target.remote);
		const pinKey = pinKeyFor(target.remote, target.root);
		const endpointKey = endpoint ?? pinKey;
		if (seen.has(endpointKey)) throw new Error("Duplicate configured endpoint");
		seen.add(endpointKey);
		const ids = new Set([target.host_id, pins[pinKey]].filter(Boolean));
		if (endpoint) {
			for (const key of peerPinKeys(endpoint, target.remote)) {
				const saved = pins[key];
				if (saved) ids.add(saved);
			}
		}
		// Local profiles already have an explicit identity replacement workflow.
		if (endpoint && ids.size > 1) throw new Error("Conflicting remote service identity pins");
		const hostId = pins[pinKey] ?? ids.values().next().value;
		if (endpoint && hostId) {
			if (remoteIds.has(hostId)) throw new Error("Duplicate configured remote host identity");
			remoteIds.add(hostId);
		}
		return {
			key: "host-" + digest(pinKey),
			alias: target.alias?.trim() ? target.alias : target.remote || target.root || "localhost",
			enabled: target.enabled !== false,
			hostId,
			remote: target.remote,
			root: target.root,
		};
	});
	if (!self) return entries;
	if (!local?.alias?.trim()) {
		const machine = entries.find(entry => !entry.remote && !entry.root);
		machine.alias = self.alias?.trim() ? self.alias : self.remote;
	}
	return entries.filter(entry => !entry.enabled || !entry.remote || !localOrigins.includes(entry.remote));
}

/** Explicit identity replacement only, after the owner has revoked TLS trust. */
export function clearPeerIdentity(endpoint) {
	const registry = realpathSync(registryPath());
	locked(registry, (replace) => {
		const { document, hosts: entries, path: prefix } = registryDocument(readFileSync(registry, "utf8"));
		const matches = entries.flatMap((host, index) => host.remote !== undefined && peerEndpoint(host.remote) === endpoint ? [index] : []);
		if (matches.length !== 1) throw new Error("Expected one registered remote endpoint before resetting its identity");
		const [index] = matches;
		const path = pinsPath();
		if (load(path, true) !== undefined) locked(path, (replace) => {
			const pins = JSON.parse(load(path, true));
			if (!mapping(pins)) throw new Error("Invalid saved host identities");
			let changed = false;
			for (const key of peerPinKeys(endpoint, entries[index].remote)) {
				if (Object.hasOwn(pins, key)) { delete pins[key]; changed = true; }
			}
			if (changed) replace(JSON.stringify(pins) + "\n");
		});
		if (document.deleteIn([...prefix, index, "host_id"])) {
			if (prefix.length) document.delete("version");
			replace(String(document));
		}
	});
}

function locked(path, update) {
	const lock = path + ".lock", temporary = `${path}.${process.pid}.peer.tmp`;
	const fd = openSync(lock, "wx", 0o600);
	let created = false;
	try {
		update((text) => {
			const output = openSync(temporary, "wx", 0o600);
			created = true;
			try { writeFileSync(output, text); fsyncSync(output); } finally { closeSync(output); }
			renameSync(temporary, path);
		});
	} finally {
		if (created) rmSync(temporary, { force: true });
		closeSync(fd);
		rmSync(lock);
	}
}
