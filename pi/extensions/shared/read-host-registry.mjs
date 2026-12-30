import { isIPv6 } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseDocument, stringify } from "yaml";

export const registryYaml = hosts => stringify(hosts);

/** Legacy HTTP entries keep their host and port, but are only ever dialed using TLS. */
export function peerEndpoint(value) {
	if (typeof value !== "string" || !/^https?:\/\/[^/?#@\s]+\/?$/i.test(value) || /[\\\x00-\x20\x7f]/.test(value)) {
		throw new Error("Invalid host endpoint: expected an HTTPS origin");
	}
	const url = new URL(value);
	if (url.protocol === "http:") {
		const port = url.port || "80";
		url.protocol = "https:";
		url.port = port;
	}
	return url.origin;
}

// Only the editable projection uses separate fields. Stored origins, including
// legacy implicit 443/80, must never be reinterpreted as port 8443.
export const defaultHostPort = 8443;
export function endpointFields(origin) {
	const url = new URL(peerEndpoint(origin));
	const port = Number(url.port || 443);
	return { endpoint: url.hostname, ...(port === defaultHostPort ? {} : { port }) };
}

export function hostOrigin(endpoint, port = defaultHostPort) {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Host port must be an integer from 1 to 65535");
	if (typeof endpoint !== "string") throw new Error("Host endpoint must be a hostname or IP address");
	let host = endpoint.replace(/^https?:\/\//i, "").replace(/\/$/, "");
	if (isIPv6(host)) host = "[" + host + "]";
	if (!/^(?:\[[0-9a-f:.]+\]|[^:/?#@\[\]\\%\s]+)$/i.test(host)) throw new Error("Enter a hostname or IP address in endpoint and use port for the port number");
	return peerEndpoint("https://" + host + ":" + port);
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
