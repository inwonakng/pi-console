import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { HostResources } from "./host-resources.js";
import { object } from "./pi-records.js";
import { CommandError } from "./thread-commands.js";
import { HelperUnresolved, runHelper } from "./unsaved-helper.js";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = typeof THINKING_LEVELS[number];
type ModelIdentity = { provider: string; id: string };
export type HostOptions = {
  commands: SlashCommandInfo[];
  models: (ModelIdentity & { contextWindow: number; thinkingLevels: ThinkingLevel[] })[];
  defaults: {
    accessMode?: "readonly" | "ask" | "edit" | "auto" | "full";
    integrationMode?: "ask" | "allowed" | "allowed-push";
    reviewMode?: "off" | "auto" | "required";
    notificationsEnabled?: boolean;
    model?: ModelIdentity;
    thinkingLevel?: ThinkingLevel;
    contextWindow?: number;
    modelStatus?: "trust-required" | "unavailable" | "directory-required";
  };
};
function modelIdentity(value: unknown): value is ModelIdentity & Record<string, unknown> {
  return object(value) && typeof value.provider === "string" && value.provider.length > 0 && Buffer.byteLength(value.provider) <= 1024
    && typeof value.id === "string" && value.id.length > 0 && Buffer.byteLength(value.id) <= 1024;
}
function validContextWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function boundedText(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= bytes
    && !/[\u0000-\u001f\u007f]/.test(value);
}
function commandInfo(value: unknown): value is SlashCommandInfo {
  if (!object(value) || Object.keys(value).some(key => !["name", "description", "source", "sourceInfo"].includes(key))
    || !boundedText(value.name, 1024) || /\s/.test(value.name)
    || value.name === "ubipi-host-options"
    || (value.description !== undefined && (typeof value.description !== "string" || Buffer.byteLength(value.description) > 16 * 1024))
    || typeof value.source !== "string" || !["extension", "prompt", "skill"].includes(value.source) || !object(value.sourceInfo)) return false;
  const info = value.sourceInfo;
  return Object.keys(info).every(key => ["path", "source", "scope", "origin", "baseDir"].includes(key))
    && boundedText(info.path, 4096) && boundedText(info.source, 1024)
    && typeof info.scope === "string" && ["user", "project", "temporary"].includes(info.scope)
    && typeof info.origin === "string" && ["top-level", "package"].includes(info.origin)
    && (info.baseDir === undefined || boundedText(info.baseDir, 4096));
}

/** Ask an unsaved Pi process. The fixed command reads metadata only; no prompt is sent to a model. */
export async function readHostOptions(resources: HostResources, environment: NodeJS.ProcessEnv,
  input: { cwd?: string; provider?: string; model?: string }, assertExecutionAllowed: () => void): Promise<HostOptions> {
  let value: unknown;
  try {
    value = await runHelper(resources, environment, { ...input, name: "host-options",
      argument: input.cwd ? "directory-selected" : "directory-required", deadlineMs: 30_000, assertExecutionAllowed });
  } catch (error) {
    if (error instanceof HelperUnresolved) throw error;
    // Never forward SDK/provider diagnostics or credential-bearing model objects.
    throw new CommandError("resource_unavailable", "Host options are unavailable");
  }
  if (!object(value) || Object.keys(value).length !== 3 || !object(value.defaults)
    || !Array.isArray(value.commands) || value.commands.length > 10_000 || !value.commands.every(commandInfo)
    || Object.keys(value.defaults).some(key => !["accessMode", "integrationMode", "reviewMode", "notificationsEnabled", "model", "thinkingLevel", "contextWindow", "modelStatus"].includes(key))
    || (value.defaults.accessMode !== undefined && (typeof value.defaults.accessMode !== "string" || !["readonly", "ask", "edit", "auto", "full"].includes(value.defaults.accessMode)))
    || (value.defaults.integrationMode !== undefined && (typeof value.defaults.integrationMode !== "string" || !["ask", "allowed", "allowed-push"].includes(value.defaults.integrationMode)))
    || (value.defaults.reviewMode !== undefined && (typeof value.defaults.reviewMode !== "string" || !["off", "auto", "required"].includes(value.defaults.reviewMode)))
    || (value.defaults.notificationsEnabled !== undefined && typeof value.defaults.notificationsEnabled !== "boolean")
    || (value.defaults.model !== undefined && (!modelIdentity(value.defaults.model) || Object.keys(value.defaults.model).length !== 2))
    || (value.defaults.thinkingLevel !== undefined && (!value.defaults.model || !THINKING_LEVELS.includes(value.defaults.thinkingLevel as ThinkingLevel)))
    || (value.defaults.contextWindow !== undefined && (!value.defaults.model || !validContextWindow(value.defaults.contextWindow)))
    || (value.defaults.modelStatus !== undefined && (typeof value.defaults.modelStatus !== "string"
      || !["trust-required", "unavailable", "directory-required"].includes(value.defaults.modelStatus)))
    || !Array.isArray(value.models) || value.models.length > 10_000
    || !value.models.every(model => modelIdentity(model) && Object.keys(model).length === 4 && validContextWindow(model.contextWindow)
      && Array.isArray(model.thinkingLevels) && model.thinkingLevels.length > 0 && model.thinkingLevels.length <= THINKING_LEVELS.length
      && model.thinkingLevels.every(level => typeof level === "string" && THINKING_LEVELS.includes(level as ThinkingLevel)))) {
    throw new CommandError("resource_unavailable", "Invalid host options");
  }
  // Project only the declared metadata fields, even from the pinned helper.
  const defaults = value.defaults as HostOptions["defaults"];
  return { commands: value.commands.map(command => ({ name: command.name, source: command.source,
      ...(command.description !== undefined && { description: command.description }),
      sourceInfo: { path: command.sourceInfo.path, source: command.sourceInfo.source,
        scope: command.sourceInfo.scope, origin: command.sourceInfo.origin,
        ...(command.sourceInfo.baseDir !== undefined && { baseDir: command.sourceInfo.baseDir }) } })),
    models: value.models.map(model => ({ provider: model.provider, id: model.id, contextWindow: model.contextWindow, thinkingLevels: model.thinkingLevels })),
    defaults: {
      ...(defaults.accessMode !== undefined && { accessMode: defaults.accessMode }),
      ...(defaults.integrationMode !== undefined && { integrationMode: defaults.integrationMode }),
      ...(defaults.reviewMode !== undefined && { reviewMode: defaults.reviewMode }),
      ...(defaults.notificationsEnabled !== undefined && { notificationsEnabled: defaults.notificationsEnabled }),
      ...(defaults.model && { model: { provider: defaults.model.provider, id: defaults.model.id } }),
      ...(defaults.thinkingLevel !== undefined && { thinkingLevel: defaults.thinkingLevel }),
      ...(defaults.contextWindow !== undefined && { contextWindow: defaults.contextWindow }),
      ...(defaults.modelStatus !== undefined && { modelStatus: defaults.modelStatus }),
    } };
}
