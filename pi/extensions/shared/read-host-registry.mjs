import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseDocument, stringify } from "yaml";

export const registryYaml = hosts => stringify(hosts);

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

/** The editable projection of network.json, for the default service profile only. */
export function registryPath() {
	const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	if (!isAbsolute(config)) throw new Error("XDG_CONFIG_HOME must be absolute");
	return join(config, "ubipi", "hosts.yaml");
}

export function registryDocument(source) {
	const document = parseDocument(source);
	const problem = document.errors[0] ?? document.warnings[0];
	if (problem) throw problem;
	const hosts = document.toJS();
	if (!Array.isArray(hosts)) throw new Error("Expected a list of hosts in hosts.yaml");
	return { document, hosts };
}
