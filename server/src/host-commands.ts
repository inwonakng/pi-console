import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { CommandError } from "./session-commands.js";
import { object } from "./pi-records.js";

export type HostCommand = { id: string; serviceEpoch: string } & (
  | { operation: "host.create"; payload: { cwd: string; provisional?: true; group?: string } }
  | { operation: "host.resume"; payload: { sessionId: string } }
  | { operation: "host.recover"; payload: { sessionId: string } }
  | { operation: "host.archive"; payload: { sessionId: string; expectedVersion: string; archived: boolean; confirmed: true } }
  | { operation: "host.delete"; payload: { sessionId: string; expectedVersion: string; mode: "trash" | "permanent"; confirmed: true } }
);
export type HostReceipt = {
  id: string; serviceEpoch: string; operation: HostCommand["operation"];
  status: "accepted" | "completed" | "failed" | "uncertain";
  result?: { sessionId: string; archived?: boolean; deleted?: true; mode?: "trash" | "permanent" }; error?: { code: string; message: string };
};
export const identifier = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
const validGroupName = (value: unknown): value is string => typeof value === "string" && value.length > 0
  && value === value.trim() && value !== "Ungrouped" && Buffer.byteLength(value) <= 128 && !/[\p{Cc}\p{Cs}]/u.test(value);

export type HostOrganization = { serviceEpoch: string } & (
  | { action: "assign"; sessionId: string; group: string | null }
  | { action: "pin"; sessionId: string; pinned: boolean }
  | { action: "add" | "delete"; group: string }
  | { action: "rename"; from: string; to: string }
  | { action: "color"; group: string; color: string }
);
const validColor = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/.test(value);
export function hostOrganization(value: unknown): HostOrganization {
  if (!object(value) || !identifier(value.serviceEpoch)) throw new CommandError("invalid_command", "Invalid host organization request");
  const keys = Object.keys(value).length; // Each branch requires every key, so the count also rejects extras.
  if (value.action === "assign" ? keys !== 4 || !identifier(value.sessionId) || !(value.group === null || validGroupName(value.group))
    : value.action === "pin" ? keys !== 4 || !identifier(value.sessionId) || typeof value.pinned !== "boolean"
    : value.action === "add" || value.action === "delete" ? keys !== 3 || !validGroupName(value.group)
    : value.action === "rename" ? keys !== 4 || !validGroupName(value.from) || !validGroupName(value.to)
    : value.action === "color" ? keys !== 4 || !validGroupName(value.group) || !validColor(value.color)
    : true) throw new CommandError("invalid_command", "Invalid host organization action or group name");
  return value as HostOrganization;
}

export function hostCommand(value: unknown): HostCommand {
  if (!object(value) || !identifier(value.id) || !identifier(value.serviceEpoch) || !object(value.payload)
    || Object.keys(value).some((key) => !["id", "serviceEpoch", "operation", "payload"].includes(key))) {
    throw new CommandError("invalid_command", "Invalid host command");
  }
  const p = value.payload;
  if (value.operation === "host.create" ? Object.keys(p).some((key) => !["cwd", "provisional", "group"].includes(key))
    || typeof p.cwd !== "string" || !isAbsolute(p.cwd) || Buffer.byteLength(p.cwd) > 4096
    || p.provisional !== undefined && p.provisional !== true || p.group !== undefined && !validGroupName(p.group)
    : value.operation === "host.resume" || value.operation === "host.recover" ? Object.keys(p).length !== 1 || !identifier(p.sessionId)
    : value.operation === "host.archive" || value.operation === "host.delete"
      ? Object.keys(p).length !== 4 || !identifier(p.sessionId) || typeof p.expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(p.expectedVersion)
        || p.confirmed !== true || (value.operation === "host.archive" ? typeof p.archived !== "boolean" || !("archived" in p)
          : !["trash", "permanent"].includes(String(p.mode)))
    : true) {
    throw new CommandError("unsupported_command", "Invalid typed host operation or missing confirmation");
  }
  return value as HostCommand;
}
export function hostFingerprint(command: HostCommand): string {
  return createHash("sha256").update(JSON.stringify([command.serviceEpoch, command.operation,
    command.operation === "host.create" ? [command.payload.cwd, ...(command.payload.provisional ? [true] : []), ...(command.payload.group === undefined ? [] : [command.payload.group])]
      : command.operation === "host.resume" || command.operation === "host.recover" ? [command.payload.sessionId]
      : command.operation === "host.archive" ? [command.payload.sessionId, command.payload.expectedVersion, command.payload.archived, command.payload.confirmed]
      : [command.payload.sessionId, command.payload.expectedVersion, command.payload.mode, command.payload.confirmed]])).digest("hex");
}
