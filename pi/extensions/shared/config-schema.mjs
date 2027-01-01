// Defaults are documentation, not values to inject. Missing settings inherit
// runtime defaults and saved thread choices still take priority.
const section = (description, properties) => ({ type: "object", description, properties, additionalProperties: false });
const toggle = (description, fallback) => ({ type: "boolean", description, default: fallback });
const path = { type: "string", pattern: "^(?:/|~(?:/|$))[^*?\\[\\]\\x00]*$", description: "Absolute or home-relative path without wildcards." };
const model = { type: "string", pattern: "\\S" };
const providerModels = description => section(description, {
	"provider-models": {
		type: "object", description: "Map provider IDs to a model ID or an ordered list of fallback IDs.",
		propertyNames: { pattern: "^\\S(?:[\\s\\S]*\\S)?$" },
		additionalProperties: { anyOf: [model, { type: "array", minItems: 1, items: model }] },
	},
});

export const configSchema = section("Local ubipi settings", {
	server: section("Local service. Restart the service after changes.", {
		port: { type: "integer", minimum: 1, maximum: 65535, default: 8443, description: "Shared HTTPS/WSS port for paired hosts and the web frontend." },
		webui: section("Browser access", { enabled: toggle("Enable the web frontend. Browsers still need enrollment.", false) }),
	}),
	notifications: section("Desktop notifications", {
		default: { enum: ["enabled", "disabled"], default: "enabled", description: "Notification preference for new threads." },
	}),
	"integration-mode": section("Workspace integration permissions", {
		default: { enum: ["ask", "allowed", "allowed-push"], default: "ask", description: "Ask before integration, allow local integration, or also allow PR merges and permitted upstream pushes." },
	}),
	"review-mode": section("Independent review of changes", {
		default: { enum: ["off", "auto", "required"], default: "auto", description: "Review only on request, when a change warrants it, or for every change." },
	}),
	workspace: section("Task workspaces", {
		"github-delivery": { enum: ["pr", "direct"], default: "pr", description: "Require pull requests for GitHub default branches, or allow direct workspace pushes." },
		"auto-pull": toggle("Fetch and fast-forward before creating a task workspace.", true),
		"auto-commit": toggle("Commit each top-level integration. Allowed-push always commits.", false),
	}),
	"access-mode": section("Tool access and sandbox settings", {
		default: { enum: ["readonly", "ask", "edit", "auto", "full"], default: "auto", description: "Default tool access. Auto falls back to edit without an auto-permission model." },
		"read-paths": { type: "array", items: path, default: ["/"], description: "Additional readable paths. An empty list restricts reads." },
		"write-paths": { type: "array", items: path, default: ["/tmp"], description: "Additional writable paths. An empty list removes the /tmp default." },
		"temp-dir-prefix": { ...path, not: { pattern: "/$" }, description: "Scratch directory prefix, e.g. /tmp/ubipi-. Takes effect next session." },
		"macos-denial-monitor": toggle("Monitor macOS sandbox denials. Restart the thread after changing this.", false),
	}),
	"thread-picker": section("Thread list preferences", {
		"archive-after-days": { type: "integer", minimum: 1, default: 180, description: "Days of inactivity before suggesting archival." },
	}),
	subagents: section("Defaults for newly spawned subagents", {
		models: {
			type: "object", description: "Model selection by profile name or role.", propertyNames: { pattern: "^\\S+$" },
			additionalProperties: {
				...section("Use exact registry IDs.", {
					provider: { type: "string", pattern: "^[^/\\s\\x00]+$", description: "Provider ID without slashes." },
					model: { type: "string", pattern: "^[^\\s\\x00]+$", description: "Model ID for this provider." },
				}),
				required: ["provider", "model"],
			},
		},
	}),
	"auto-title": providerModels("Automatic thread title models"),
	"auto-permission": providerModels("Permission classifier models for auto access mode"),
	"thread-report": providerModels("Project thread summary models"),
});
