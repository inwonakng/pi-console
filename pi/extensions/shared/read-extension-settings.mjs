import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { parseDocument } from "yaml";

function requireMapping(value, path) {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${path} must be a mapping`);
	}
	return value;
}

function requireKnownKeys(value, keys, path) {
	for (const key of Object.keys(value)) {
		if (!keys.includes(key)) {
			throw new Error(`unknown setting ${path}.${key}`);
		}
	}
}

function requirePath(value, path) {
	if (typeof value !== "string" || !value.trim()
		|| !(isAbsolute(value) || value === "~" || value.startsWith("~/"))
		|| /[*?\[\]\0]/.test(value)) {
		throw new Error(`${path} must be an absolute or home-relative path without wildcards`);
	}
	return value;
}

function parseProviderModels(value, section) {
	const settings = requireMapping(value, section);
	requireKnownKeys(settings, ["provider-models"], section);
	if (!Object.hasOwn(settings, "provider-models")) return {};
	const providerModels = requireMapping(settings["provider-models"], `${section}.provider-models`);
	// A single model ID or an ordered list of fallbacks; normalized to a list.
	const entries = Object.entries(providerModels).map(([provider, value]) => {
		const models = Array.isArray(value) ? value : [value];
		if (!provider.trim() || provider !== provider.trim() || models.length === 0
			|| !models.every((model) => typeof model === "string" && model.trim())) {
			throw new Error(`${section}.provider-models.${provider} must map a provider ID to a non-empty model ID or list of model IDs`);
		}
		return [provider, models.map((model) => model.trim())];
	});
	return { "provider-models": Object.fromEntries(entries) };
}

// Read on demand so every extension sees edits without a watcher or reload cache.
// Add each new extension's section and validation here as it adopts this file.
export function readExtensionSettings(channel = process.env.PI_CONSOLE_CHANNEL) {
	const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	if (!isAbsolute(root)) throw new Error("XDG_CONFIG_HOME must be absolute");
	const filename = channel === "dev" ? "config-dev.yaml" : "config.yaml";
	const path = join(root, "pi-console", filename);
	let source;
	try {
		source = readFileSync(path, "utf8");
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
			return {};
		}
		throw error;
	}

	try {
		const document = parseDocument(source);
		const problem = document.errors[0] ?? document.warnings[0];
		if (problem) throw problem;
		const value = document.toJS();
		if (value === null && document.contents === null) return {};
		const root = requireMapping(value, "settings");
		requireKnownKeys(root, ["notifications", "access-mode", "integration-mode", "workspace", "auto-title", "auto-permission", "thread-report", "session-picker", "server", "subagents"], "settings");
		const settings = {};

		if (Object.hasOwn(root, "subagents")) {
			const subagents = requireMapping(root.subagents, "subagents");
			requireKnownKeys(subagents, ["models"], "subagents");
			settings.subagents = {};
			if (Object.hasOwn(subagents, "models")) {
				const models = requireMapping(subagents.models, "subagents.models");
				settings.subagents.models = Object.fromEntries(Object.entries(models).map(([role, value]) => {
					const path = `subagents.models.${role}`;
					if (!role || role !== role.trim() || /\s/.test(role)) throw new Error(`${path} must have a non-empty role name without whitespace`);
					const model = requireMapping(value, path);
					requireKnownKeys(model, ["provider", "model"], path);
					for (const key of ["provider", "model"]) {
						if (typeof model[key] !== "string" || !model[key] || /\s|\0/.test(model[key])) {
							throw new Error(`${path}.${key} must be a non-empty ID without whitespace`);
						}
					}
					if (model.provider.includes("/")) throw new Error(`${path}.provider must be a provider ID without slashes`);
					return [role, { provider: model.provider, model: model.model }];
				}));
			}
		}

		if (Object.hasOwn(root, "server")) {
			const server = requireMapping(root.server, "server");
			requireKnownKeys(server, ["port", "webui", "projects"], "server");
			settings.server = {};
			if (Object.hasOwn(server, "port")) {
				if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
					throw new Error("server.port must be an integer between 1 and 65535");
				}
				settings.server.port = server.port;
			}
			if (Object.hasOwn(server, "webui")) {
				const webui = requireMapping(server.webui, "server.webui");
				requireKnownKeys(webui, ["enabled"], "server.webui");
				settings.server.webui = {};
				if (Object.hasOwn(webui, "enabled")) {
					if (typeof webui.enabled !== "boolean") throw new Error("server.webui.enabled must be a boolean");
					settings.server.webui.enabled = webui.enabled;
				}
			}
			if (Object.hasOwn(server, "projects")) {
				const projects = requireMapping(server.projects, "server.projects");
				requireKnownKeys(projects, ["hub"], "server.projects");
				settings.server.projects = {};
				if (Object.hasOwn(projects, "hub")) {
					if (typeof projects.hub !== "boolean") throw new Error("server.projects.hub must be a boolean");
					settings.server.projects.hub = projects.hub;
				}
			}
		}

		if (Object.hasOwn(root, "notifications")) {
			const notifications = requireMapping(root.notifications, "notifications");
			requireKnownKeys(notifications, ["default"], "notifications");
			settings.notifications = {};
			if (Object.hasOwn(notifications, "default")) {
				const value = notifications.default;
				if (value !== "enabled" && value !== "disabled") {
					throw new Error("notifications.default must be enabled or disabled");
				}
				settings.notifications.default = value;
			}
		}

		if (Object.hasOwn(root, "integration-mode")) {
			const integrationMode = requireMapping(root["integration-mode"], "integration-mode");
			requireKnownKeys(integrationMode, ["default"], "integration-mode");
			settings["integration-mode"] = {};
			if (Object.hasOwn(integrationMode, "default")) {
				const value = integrationMode.default;
				if (value !== "ask" && value !== "allowed" && value !== "allowed-push") {
					throw new Error("integration-mode.default must be ask, allowed or allowed-push");
				}
				settings["integration-mode"].default = value;
			}
		}

		if (Object.hasOwn(root, "workspace")) {
			const workspace = requireMapping(root.workspace, "workspace");
			requireKnownKeys(workspace, ["auto-commit", "auto-pull"], "workspace");
			settings.workspace = {};
			for (const key of ["auto-commit", "auto-pull"]) {
				if (!Object.hasOwn(workspace, key)) continue;
				if (typeof workspace[key] !== "boolean") throw new Error(`workspace.${key} must be a boolean`);
				settings.workspace[key] = workspace[key];
			}
		}

		if (Object.hasOwn(root, "access-mode")) {
			const accessMode = requireMapping(root["access-mode"], "access-mode");
			requireKnownKeys(accessMode, ["default", "read-paths", "write-paths", "temp-dir-prefix", "macos-denial-monitor"], "access-mode");
			const parsedAccessMode = {};
			if (Object.hasOwn(accessMode, "default")) {
				const value = accessMode.default;
				if (value !== "readonly" && value !== "ask" && value !== "edit" && value !== "auto" && value !== "full") {
					throw new Error("access-mode.default must be readonly, ask, edit, auto, or full");
				}
				parsedAccessMode.default = value;
			}
			for (const key of ["read-paths", "write-paths"]) {
				if (!Object.hasOwn(accessMode, key)) continue;
				const paths = accessMode[key];
				if (!Array.isArray(paths)) throw new Error(`access-mode.${key} must be a list of paths`);
				parsedAccessMode[key] = paths.map((value, index) => requirePath(value, `access-mode.${key}[${index}]`));
			}
			if (Object.hasOwn(accessMode, "temp-dir-prefix")) {
				const prefix = requirePath(accessMode["temp-dir-prefix"], "access-mode.temp-dir-prefix");
				if (prefix.endsWith("/")) throw new Error("access-mode.temp-dir-prefix must include a directory-name prefix, for example /tmp/pi-console-");
				parsedAccessMode["temp-dir-prefix"] = prefix;
			}
			if (Object.hasOwn(accessMode, "macos-denial-monitor")) {
				const monitor = accessMode["macos-denial-monitor"];
				if (typeof monitor !== "boolean") throw new Error("access-mode.macos-denial-monitor must be a boolean");
				parsedAccessMode["macos-denial-monitor"] = monitor;
			}
			settings["access-mode"] = parsedAccessMode;
		}

		for (const section of ["auto-title", "auto-permission", "thread-report"]) {
			if (Object.hasOwn(root, section)) settings[section] = parseProviderModels(root[section], section);
		}

		if (Object.hasOwn(root, "session-picker")) {
			const sessionPicker = requireMapping(root["session-picker"], "session-picker");
			requireKnownKeys(sessionPicker, ["archive-after-days"], "session-picker");
			const parsedSessionPicker = {};
			if (Object.hasOwn(sessionPicker, "archive-after-days")) {
				const archiveAfterDays = sessionPicker["archive-after-days"];
				if (typeof archiveAfterDays !== "number" || !Number.isInteger(archiveAfterDays) || archiveAfterDays <= 0) {
					throw new Error("session-picker.archive-after-days must be a positive integer");
				}
				parsedSessionPicker["archive-after-days"] = archiveAfterDays;
			}
			settings["session-picker"] = parsedSessionPicker;
		}

		return settings;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid extension settings in ${path}: ${message}`);
	}
}
