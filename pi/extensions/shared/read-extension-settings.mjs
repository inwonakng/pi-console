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
	// Retired settings cannot enable direct pushes or turn local-only permission into merge approval.
	if (settings && Object.hasOwn(settings, "integration-mode")) {
		const old = settings["integration-mode"];
		if (!Object.hasOwn(settings, "merge-mode")) {
			if (old?.default === "allowed") old.default = "ask";
			if (old?.default === "allowed-push") old.default = "auto";
			settings["merge-mode"] = old;
		}
		delete settings["integration-mode"];
	}
	if (settings?.workspace) delete settings.workspace["github-delivery"];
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
	const roles = settings.subagents?.models ?? {};
	for (const [role, value] of Object.entries(roles)) roles[role] = [value].flat();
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
