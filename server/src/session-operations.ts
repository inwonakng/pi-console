import type { RpcCommand } from "@earendil-works/pi-coding-agent";
import { object } from "./pi-records.js";

/** Application operations, not client-selected RPC types or command names. */
export type NativeOperation =
  | { operation: "model.set"; payload: { provider: string; modelId: string } }
  | { operation: "thinking.set"; payload: { level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" } }
  | { operation: "followUp.submit"; payload: { text: string } };

export const NATIVE_OPERATIONS = ["model.set", "thinking.set", "followUp.submit"] as const;
const exact = (p: Record<string, unknown>, keys: string[]) => Object.keys(p).length === keys.length && keys.every((key) => key in p);
const string = (v: unknown, max = 4096): v is string => typeof v === "string" && !!v.trim() && Buffer.byteLength(v) <= max;
export function validNative(operation: unknown, p: Record<string, unknown>): boolean {
  switch (operation) {
    case "model.set": return exact(p, ["provider", "modelId"]) && string(p.provider) && string(p.modelId);
    case "thinking.set": return exact(p, ["level"]) && typeof p.level === "string" && ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(p.level);
    case "followUp.submit": return exact(p, ["text"]) && string(p.text, 1024 * 1024) && !p.text.trimStart().startsWith("/");
    default: return false;
  }
}
export function nativeCommand(command: NativeOperation): RpcCommand {
  switch (command.operation) {
    case "model.set": return { type: "set_model", ...command.payload };
    case "thinking.set": return { type: "set_thinking_level", ...command.payload };
    case "followUp.submit": return { type: "follow_up", message: command.payload.text };
  }
}
export function isNative(value: { operation: string }): value is NativeOperation { return (NATIVE_OPERATIONS as readonly string[]).includes(value.operation); }
export const SESSION_READS = ["models", "thinking", "entries", "tree", "treeEntries", "commands"] as const;
export type SessionRead = typeof SESSION_READS[number];
export function readCommand(kind: Exclude<SessionRead, "entries" | "tree" | "treeEntries">): RpcCommand {
  switch (kind) {
    case "models": return { type: "get_available_models" };
    case "thinking": return { type: "get_available_thinking_levels" };
    case "commands": return { type: "get_commands" };
  }
}
export function validRead(value: unknown): value is { kind: SessionRead; runtimeRevision: number; since?: string } {
  return object(value) && (SESSION_READS as readonly unknown[]).includes(value.kind)
    && (exact(value, ["kind", "runtimeRevision"])
      || (value.kind === "entries" || value.kind === "treeEntries") && exact(value, ["kind", "runtimeRevision", "since"]) && string(value.since))
    && Number.isSafeInteger(value.runtimeRevision) && Number(value.runtimeRevision) >= 0;
}
