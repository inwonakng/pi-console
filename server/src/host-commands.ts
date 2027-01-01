import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { CommandError } from "./thread-commands.js";
import { object } from "./pi-records.js";
import { validProjectId } from "./project-definition.js";
import { validNative } from "./thread-operations.js";
import type { StartupSettings } from "./thread-queue.js";
import type { ThreadBranch } from "./project-thread-branches.js";

/** The model and thinking level a new thread starts with, instead of the host's defaults. */
export type InitialSettings = Pick<StartupSettings, "model.set" | "thinking.set">;
export type HostCommand = { id: string; serviceEpoch: string } & (
  | { operation: "host.create"; payload: { cwd: string; provisional?: true; projectId?: string; settings?: InitialSettings } }
  | { operation: "host.resume"; payload: { threadId: string } }
  | { operation: "host.recover"; payload: { threadId: string } }
  | { operation: "host.archive"; payload: { threadId: string; expectedVersion: string; archived: boolean; confirmed: true } }
  | { operation: "host.delete"; payload: { threadId: string; expectedVersion: string; mode: "trash" | "permanent"; confirmed: true } }
);
export type HostReceipt = {
  id: string; serviceEpoch: string; operation: HostCommand["operation"];
  status: "accepted" | "completed" | "failed" | "uncertain";
  result?: { threadId: string; archived?: boolean; deleted?: true; mode?: "trash" | "permanent"; branches?: ThreadBranch[] }; error?: { code: string; message: string };
};
export const identifier = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,128}$/.test(value);

export type HostOrganization = { serviceEpoch: string } & (
  | { action: "project"; threadId: string; projectId: string | null }
  | { action: "manage"; threadId: string; projectId: string; membershipId: string; managed: boolean; instructions: string }
  | { action: "pin"; threadId: string; pinned: boolean }
);
export function hostOrganization(value: unknown): HostOrganization {
  if (!object(value) || !identifier(value.serviceEpoch)) throw new CommandError("invalid_command", "Invalid host organization request");
  const keys = Object.keys(value).length; // Each branch requires every key, so the count also rejects extras.
  if (value.action === "project" ? keys !== 4 || !identifier(value.threadId) || !(value.projectId === null || validProjectId(value.projectId))
    : value.action === "manage" ? keys !== 7 || !identifier(value.threadId) || !validProjectId(value.projectId) || !identifier(value.membershipId)
      || typeof value.managed !== "boolean" || typeof value.instructions !== "string" || value.instructions.length > 4096 || !value.managed && !!value.instructions
    : value.action === "pin" ? keys !== 4 || !identifier(value.threadId) || typeof value.pinned !== "boolean"
    : true) throw new CommandError("invalid_command", "Invalid host organization action");
  return value as HostOrganization;
}

export function hostCommand(value: unknown): HostCommand {
  if (!object(value) || !identifier(value.id) || !identifier(value.serviceEpoch) || !object(value.payload)
    || Object.keys(value).some((key) => !["id", "serviceEpoch", "operation", "payload"].includes(key))) {
    throw new CommandError("invalid_command", "Invalid host command");
  }
  const p = value.payload;
  if (value.operation === "host.create" ? Object.keys(p).some((key) => !["cwd", "provisional", "projectId", "settings"].includes(key))
    || typeof p.cwd !== "string" || !isAbsolute(p.cwd) || Buffer.byteLength(p.cwd) > 4096
    || p.provisional !== undefined && p.provisional !== true
    || p.projectId !== undefined && !validProjectId(p.projectId)
    // A window sends its settings with its first message instead.
    || p.settings !== undefined && (p.provisional || !object(p.settings) || !Object.entries(p.settings).every(([operation, payload]) =>
      ["model.set", "thinking.set"].includes(operation) && object(payload) && validNative(operation, payload)))
    : value.operation === "host.resume" || value.operation === "host.recover" ? Object.keys(p).length !== 1 || !identifier(p.threadId)
    : value.operation === "host.archive" || value.operation === "host.delete"
      ? Object.keys(p).length !== 4 || !identifier(p.threadId) || typeof p.expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(p.expectedVersion)
        || p.confirmed !== true || (value.operation === "host.archive" ? typeof p.archived !== "boolean" || !("archived" in p)
          : !["trash", "permanent"].includes(String(p.mode)))
    : true) {
    throw new CommandError("unsupported_command", "Invalid typed host operation or missing confirmation");
  }
  return value as HostCommand;
}
export function hostFingerprint(command: HostCommand): string {
  return createHash("sha256").update(JSON.stringify([command.serviceEpoch, command.operation,
    command.operation === "host.create" ? [command.payload.cwd, ...(command.payload.provisional ? [true] : []),
      ...(command.payload.projectId === undefined ? [] : [{ projectId: command.payload.projectId }]),
      ...(command.payload.settings === undefined ? [] : [{ settings: [command.payload.settings["model.set"] ?? null, command.payload.settings["thinking.set"] ?? null] }])]
      : command.operation === "host.resume" || command.operation === "host.recover" ? [command.payload.threadId]
      : command.operation === "host.archive" ? [command.payload.threadId, command.payload.expectedVersion, command.payload.archived, command.payload.confirmed]
      : [command.payload.threadId, command.payload.expectedVersion, command.payload.mode, command.payload.confirmed]])).digest("hex");
}
