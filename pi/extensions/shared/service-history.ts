import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { messageKey } from "../../scripts/permission-history.mjs";
import { serviceManaged, serviceRuntimeId } from "./service-ui";

// Keep the private wire contract in step with server/src/session-history.ts.
const COMMAND = "pi-console-history-read";
const STATUS = "pi-console-history-result";
const HISTORY_BYTES = 16 * 1024 * 1024;
const RESULT_BYTES = 80 * 1024 * 1024 - 64 * 1024; // Public response envelope allowance.
const CHUNK_UNITS = 64 * 1024;
const PROJECTION_BASES = 3;
type Kind = "projection" | "entries" | "tree" | "treeEntries";
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
class ReadRefusal extends Error {
  constructor(readonly code: "session_busy" | "resource_limit" | "resource_unavailable" | "stale_runtime", message: string) { super(message); }
}

function capture(ctx: ExtensionCommandContext, kind: Kind, since?: string): string {
  const manager = ctx.sessionManager;
  if (kind === "entries" || kind === "treeEntries") {
    let entries = manager.getEntries();
    if (since !== undefined) {
      const index = entries.findIndex(entry => entry.id === since);
      if (index === -1) throw new ReadRefusal("resource_unavailable", `Entry not found: ${since}`);
      entries = entries.slice(index + 1);
    }
    return encode({ entries: kind === "treeEntries" ? entries.map(treeEntry) : entries, leafId: manager.getLeafId() });
  }
  return encode({ tree: manager.getTree(), leafId: manager.getLeafId() });
}

/** Complete topology and display text, without tool payloads or internal journals.
 * Keep every ID/parent link: hidden entries still determine forks and jump targets.
 */
export function treeEntry(entry: SessionEntry): Record<string, unknown> {
  const base = { type: entry.type, id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp };
  switch (entry.type) {
    case "message": {
      const message = entry.message;
      if (message.role === "assistant") return { ...base, messageKey: messageKey(message), message: { role: message.role, stopReason: message.stopReason,
        content: assistantContent(message.content) } };
      if (message.role === "user") return { ...base, messageKey: messageKey(message), message: { role: message.role, content: displayText(message.content) } };
      if (message.role === "toolResult") return { ...base, message: { role: message.role, toolName: message.toolName } };
      return { ...base, message: { role: message.role } };
    }
    case "custom_message": return { ...base, customType: entry.customType, display: entry.display, content: displayText(entry.content) };
    case "custom": return { ...base, customType: entry.customType,
      ...(entry.customType === "pi-workspace-location" && object(entry.data) ? { data: {
        workspaceId: entry.data.workspaceId, label: entry.data.label, cwd: entry.data.cwd } } : {}) };
    case "compaction": case "branch_summary": return { ...base, summary: entry.summary };
    case "model_change": return { ...base, provider: entry.provider, modelId: entry.modelId };
    case "thinking_level_change": return { ...base, thinkingLevel: entry.thinkingLevel };
    case "label": return { ...base, label: entry.label, targetId: entry.targetId };
    default: return base;
  }
}

function assistantContent(content: unknown): string | Record<string, unknown>[] {
  if (typeof content === "string") return content;
  // Raw legacy aborted messages may have null/missing content. Unlike the
  // canonical projection, getEntries deliberately leaves those records raw.
  if (!Array.isArray(content)) return [];
  return content.flatMap<Record<string, unknown>>(block => {
    if (typeof block === "string") return [{ type: "text", text: block }];
    if (!object(block)) return [];
    if (block.type === "text" && typeof block.text === "string") return [{ type: "text", text: block.text }];
    if (block.type === "toolCall" || block.type === "tool_call") return [{ type: "toolCall", name: block.name ?? block.toolName ?? block.tool_name }];
    return [];
  });
}

function displayText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(block => typeof block === "string" ? block : object(block)
    ? [block.text, block.content, block.delta].find(value => typeof value === "string") ?? "" : "").join("");
}

const escapes = /["\\\u0000-\u001f\ud800-\udfff]/g;
function stringBytes(value: string): number {
  let bytes = Buffer.byteLength(value) + 2;
  escapes.lastIndex = 0;
  for (let match; (match = escapes.exec(value));) {
    const code = value.charCodeAt(match.index);
    if (code >= 0xd800 && code <= 0xdbff && value.charCodeAt(match.index + 1) >= 0xdc00 && value.charCodeAt(match.index + 1) <= 0xdfff) {
      escapes.lastIndex++; // A valid surrogate pair is encoded as UTF-8, not escaped.
    } else bytes += code >= 0xd800 ? 3 : code < 32 && ![8, 9, 10, 12, 13].includes(code) ? 5 : 1;
  }
  return bytes;
}

function encode(value: unknown): string {
  // Match the conservative traversal budget without serializing every key and
  // scalar again. Charge escaped bytes before constructing the result string.
  let charged = 0;
  return JSON.stringify(value, (key, part: unknown) => {
    charged += stringBytes(key) + 1;
    charged += typeof part === "string" ? stringBytes(part)
      : part === null || typeof part === "undefined" ? 4
      : typeof part === "object" ? 2 : typeof part === "number" && !Number.isFinite(part) ? 4 : String(part).length;
    if (charged > RESULT_BYTES) throw new ReadRefusal("resource_limit", "History read exceeds public response budget");
    return part;
  });
}

/** Fixed observational command: no messages, entries, model calls or async capture. */
export function registerServiceHistory(pi: ExtensionAPI): void {
  if (process.env.PI_CONSOLE_SERVICE !== "1") return;
  const projections = new Map<string, string[]>();
  let scope: string | undefined;
  pi.registerCommand(COMMAND, { description: "Internal bounded service history read", handler: async (args, ctx) => {
    const v: unknown = JSON.parse(args);
    if (!serviceManaged(ctx) || !object(v) || v.version !== 1
      || Object.keys(v).some(key => !["version", "invocationId", "runtimeId", "sessionId", "sessionFile", "kind", "since", "base"].includes(key))
      || ![v.invocationId, v.runtimeId, v.sessionId, v.sessionFile].every(part => typeof part === "string" && !!part && Buffer.byteLength(part) <= 4096)
      || typeof v.kind !== "string" || !["projection", "entries", "tree", "treeEntries"].includes(v.kind)
      || (v.since !== undefined && (!["entries", "treeEntries"].includes(v.kind) || typeof v.since !== "string" || !v.since || Buffer.byteLength(v.since) > 4096))
      || (v.base !== undefined && (v.kind !== "projection" || typeof v.base !== "string" || !v.base || Buffer.byteLength(v.base) > 4096))) {
      throw new Error("Invalid managed history read");
    }
    const identity = { version: 1, invocationId: v.invocationId, runtimeId: v.runtimeId,
      sessionId: v.sessionId, sessionFile: v.sessionFile, kind: v.kind };
    const reply = (data: Record<string, unknown>) => {
      const statusText = JSON.stringify({ ...identity, ...data });
      // Account for JSON nested in the actual RPC record, not only raw data.
      // JSON text has no literal control characters. Each byte can at most
      // double when escaped in the outer RPC string, plus its fixed envelope.
      if (Buffer.byteLength(statusText) * 2 + 256 > 1024 * 1024) throw new Error("History record limit exceeded");
      ctx.ui.setStatus(STATUS, statusText);
    };
    let index = 0;
    const chunks = (text: string, message = false) => {
      for (let offset = 0; offset < text.length; offset += CHUNK_UNITS) {
        reply({ index: index++, text: text.slice(offset, offset + CHUNK_UNITS),
          ...(message && offset + CHUNK_UNITS >= text.length ? { messageEnd: true } : {}) });
      }
    };
    try {
      if (serviceRuntimeId(ctx) !== v.runtimeId || ctx.sessionManager.getSessionId() !== v.sessionId
        || ctx.sessionManager.getSessionFile() !== v.sessionFile) throw new ReadRefusal("stale_runtime", "History context changed");
      // Capture and encode in one synchronous interval. Never yield while the
      // session projection/entries/tree can still change underneath this read.
      if (v.kind === "projection") {
        if (!ctx.isIdle()) throw new ReadRefusal("session_busy", "Projected history requires an idle session");
        const currentScope = JSON.stringify([v.runtimeId, v.sessionId, v.sessionFile]);
        if (currentScope !== scope) { projections.clear(); scope = currentScope; }
        const { messages } = ctx.sessionManager.buildSessionProjection();
        const base = typeof v.base === "string" ? projections.get(v.base) : undefined;
        const texts: string[] = [];
        let keep = 0;
        // Compare JSON rather than entry identity: Pi can retain mutable
        // message details and content supplied by extensions.
        for (const message of messages) {
          const i = texts.length;
          const text = JSON.stringify(message);
          const previous = base?.[i];
          if (previous !== undefined && previous === text) {
            texts.push(previous);
            if (keep === i) { keep++; continue; } // Already checked and served.
          } else texts.push(text);
          if (Buffer.byteLength(text) > HISTORY_BYTES) throw new ReadRefusal("resource_limit", "Pi conversation message exceeds 16 MiB");
          chunks(text, true);
        }
        reply({ index, status: "completed", messages: messages.length - keep, ...(base ? { keep } : {}) });
        projections.set(v.invocationId as string, texts);
        if (projections.size > PROJECTION_BASES) projections.delete(projections.keys().next().value!);
      } else {
        const text = capture(ctx, v.kind as Kind, v.since as string | undefined);
        if (Buffer.byteLength(text) > RESULT_BYTES) throw new ReadRefusal("resource_limit", "History read exceeds public response budget");
        chunks(text);
        reply({ index, status: "completed", bytes: Buffer.byteLength(text) });
      }
    } catch (error) {
      reply({ index, status: "failed", code: error instanceof ReadRefusal ? error.code
        : error instanceof RangeError ? "resource_limit" : "resource_unavailable",
        error: error instanceof ReadRefusal ? error.message : error instanceof RangeError
          ? "History read exceeds serialization limits" : "Unable to capture session history" });
      return;
    }
  } });
}
