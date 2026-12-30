import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import Ajv from "ajv";
import { parseDocument } from "yaml";
import { configSchema } from "./config-schema.mjs";

const validate = new Ajv({ ownProperties: true }).compile(configSchema);

export function parseExtensionSettings(source) {
	const document = parseDocument(source);
	const problem = document.errors[0] ?? document.warnings[0];
	if (problem) throw problem;
	const settings = document.contents === null ? {} : document.toJS();
	if (!validate(settings)) {
		const { instancePath, message, params } = validate.errors[0];
		const path = ["settings", ...instancePath.split("/").slice(1), params.additionalProperty].filter(Boolean).join(".");
		if (params.additionalProperty !== undefined) throw new Error("unknown setting " + path);
		throw new Error(path + " " + (params.allowedValues ? "must be one of " + params.allowedValues.join(", ") : message));
	}
	// Consumers expect an ordered list, even for a single model ID.
	for (const section of ["auto-title", "auto-permission", "thread-report"]) {
		const models = settings[section]?.["provider-models"];
		if (!models) continue;
		for (const [provider, value] of Object.entries(models)) {
			models[provider] = (Array.isArray(value) ? value : [value]).map(model => model.trim());
		}
	}
	return settings;
}

// Read on demand so every extension sees edits without a watcher or reload cache.
export function readExtensionSettings() {
	const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	if (!isAbsolute(root)) throw new Error("XDG_CONFIG_HOME must be absolute");
	const path = join(root, "ubipi", "config.yaml");
	let source;
	try {
		source = readFileSync(path, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return {};
		throw error;
	}
	try {
		return parseExtensionSettings(source);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid extension settings in ${path}: ${message}`);
	}
}
