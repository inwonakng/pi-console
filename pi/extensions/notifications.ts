import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { serviceManaged } from "./shared/service-ui";
import {
	notificationsEnabled,
	notifyError,
	notifyFinished,
	notifyNeedsInput,
	promptDisablesNotification,
	parseNotificationMode,
	setNotificationsEnabled,
	toggleNotificationsEnabled,
} from "./shared/notifications";
import { loadSessionSetting, saveSessionSetting } from "./shared/session-settings";
import { readExtensionSettings } from "./shared/read-extension-settings.mjs";
import { REMOTE_BASH_REQUEST } from "./shared/remote-bash-wire.mjs";
import { SUBAGENT_REQUEST } from "./shared/team.mjs";
import { getPendingWorkspaceId } from "./shared/workspace";

const NOTIFICATIONS_SETTING = "notifications";

function setStatus(ctx: ExtensionContext): void {
	ctx.ui.setStatus("ubipi-notifications", notificationsEnabled() ? "notify on" : "notify off");
}

function restoreNotifications(ctx: ExtensionContext): void {
	if (serviceManaged(ctx)) return;
	const stored = loadSessionSetting(ctx, NOTIFICATIONS_SETTING);
	setNotificationsEnabled(typeof stored === "boolean"
		? stored
		: readExtensionSettings().notifications?.default !== "disabled");
	setStatus(ctx);
}

function lastAssistantMessage(messages: unknown[]): { stopReason?: string } | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (typeof message === "object" && message !== null && "role" in message && message.role === "assistant") {
			return message as { stopReason?: string };
		}
	}
	return undefined;
}

export default function notificationsExtension(pi: ExtensionAPI) {
	let finalStopReason: string | undefined;
	let handoff = false;
	let questionNotification: { toolCallId: string; notified: boolean } | undefined;

	pi.on("session_start", (_event, ctx) => {
		questionNotification = undefined;
		restoreNotifications(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		questionNotification = undefined;
		restoreNotifications(ctx);
	});

	// Unlike execution-start events, tool_call runs after a nested call's queue
	// wait. A queued question must not absorb an earlier tool's approval prompt.
	pi.on("tool_call", (event) => {
		if (event.toolName === "question") {
			questionNotification = { toolCallId: event.toolCallId, notified: false };
		}
	});

	pi.on("tool_execution_end", (event) => {
		if (event.toolCallId === questionNotification?.toolCallId) {
			questionNotification = undefined;
		}
	});

	pi.on("before_agent_start", (event) => {
		handoff = event.messageType === "custom" && event.message.customType === "ubipi-handoff-request";
	});

	pi.on("agent_end", (event) => {
		finalStopReason = lastAssistantMessage(event.messages || [])?.stopReason;
	});

	pi.on("ui_prompt_start", (event, ctx) => {
		// The subagent and remote Bash channels use input dialogs as private transport.
		if (promptDisablesNotification(event.title) || event.title?.startsWith(SUBAGENT_REQUEST) || event.title?.startsWith(REMOTE_BASH_REQUEST)) return;
		const notified = notifyNeedsInput(ctx, undefined, !questionNotification?.notified);
		if (questionNotification && notified) questionNotification.notified = true;
	});

	pi.on("agent_settled", (_event, ctx) => {
		questionNotification = undefined;
		const stopReason = finalStopReason;
		const wasHandoff = handoff;
		finalStopReason = undefined;
		handoff = false;
		if (stopReason === "error") {
			notifyError(ctx);
			return;
		}
		if (wasHandoff || !stopReason || stopReason === "aborted" || getPendingWorkspaceId()) {
			return;
		}
		notifyFinished(ctx);
	});

	pi.registerCommand("ubipi-notify", {
		description: "Toggle desktop notifications for completion, errors and requests for user input: /ubipi-notify [on|off|toggle|test]",
		handler: async (args, ctx) => {
			if (args.trim().toLowerCase() === "test") {
				if (notifyFinished(ctx, true)) {
					ctx.ui.notify("Sent test notification", "info");
				}
				return;
			}

			if (serviceManaged(ctx)) {
				ctx.ui.notify("Change notifications in the frontend on the device that should receive them.", "info");
				return;
			}
			const mode = parseNotificationMode(args);
			if (mode === undefined) {
				ctx.ui.notify("Usage: /ubipi-notify [on|off|toggle|test]", "warning");
				return;
			}

			const wasEnabled = notificationsEnabled();
			const enabled = mode === "toggle" ? toggleNotificationsEnabled() : mode;
			if (mode !== "toggle") {
				setNotificationsEnabled(enabled);
			}
			if (enabled !== wasEnabled) saveSessionSetting(pi, NOTIFICATIONS_SETTING, enabled);
			setStatus(ctx);
			ctx.ui.notify(`Notifications: ${enabled ? "on" : "off"}`, "info");
		},
	});
}
