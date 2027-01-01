export interface SubagentModelSetting {
	provider: string;
	model: string;
}

export interface ExtensionSettings {
	subagents?: {
		models?: Record<string, SubagentModelSetting>;
	};
	server?: {
		port?: number;
		webui?: { enabled?: boolean };
	};
	notifications?: {
		default?: "enabled" | "disabled";
	};
	workspace?: {
		"github-delivery"?: "pr" | "direct";
		"auto-commit"?: boolean;
		"auto-pull"?: boolean;
	};
	"integration-mode"?: {
		default?: "ask" | "allowed" | "allowed-push";
	};
	"review-mode"?: {
		default?: "off" | "auto" | "required";
	};
	"access-mode"?: {
		default?: "readonly" | "ask" | "edit" | "auto" | "full";
		"read-paths"?: string[];
		"write-paths"?: string[];
		"temp-dir-prefix"?: string;
		"macos-denial-monitor"?: boolean;
	};
	"auto-title"?: {
		"provider-models"?: Record<string, string[]>;
	};
	"auto-permission"?: {
		"provider-models"?: Record<string, string[]>;
	};
	"thread-report"?: {
		"provider-models"?: Record<string, string[]>;
	};
	"thread-picker"?: {
		"archive-after-days"?: number;
	};
}

export function parseExtensionSettings(source: string): ExtensionSettings;
export function readExtensionSettings(): ExtensionSettings;
