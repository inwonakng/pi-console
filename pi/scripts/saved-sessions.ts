// Fixed owner-only helper. No conversation, provider calls, or host editor UI.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { constants, accessSync, lstatSync, openSync, closeSync, fstatSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import { cleanupWorkspaces, listWorkspaces, removeWorkspace, sameSessionFile, sessionWorkspacesForDeletion } from "../extensions/shared/workspace";

function trashCommand(): string[] | undefined {
  for (const [binary, args] of [["trash", []], ["gio", ["trash"]]] as const) {
    for (const directory of (process.env.PATH ?? "").split(delimiter)) {
      if (!directory) continue;
      const path = join(directory, binary);
      try { accessSync(path, constants.X_OK); return [path, ...args]; } catch { /* next host executable */ }
    }
  }
}
function linked(path: string) {
  return sessionWorkspacesForDeletion([path]);
}
function stamp(path: string): string {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid!()) || (info.mode & 0o077n) !== 0n) throw new Error("Invalid managed session file");
  return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
}
function sideStamp(path: string): string | undefined {
  try { return stamp(`${path}.side.json`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
function preview(path: string, snapshot = { all: listWorkspaces(), command: trashCommand() }) {
  const fileVersion = stamp(path);
  const sideVersion = sideStamp(path);
  const records = sessionWorkspacesForDeletion([path], snapshot.all);
  const command = snapshot.command;
  if (records.length > 128) throw new Error("Too many linked workspaces");
  const mode = command ? "trash" : "permanent";
  const version = createHash("sha256").update(JSON.stringify([fileVersion, sideVersion, records, command])).digest("hex");
  return { version, fileVersion, sideVersion, mode, command, archiveBlocked: records.some(record => record.retained && (sameSessionFile(record.sourceSessionFile, path) || record.kind === "child")), workspaces: records.map(record => ({ id: record.id, label: record.label,
    retained: record.retained, worktreePath: record.worktreePath, resultPatchPath: record.resultPatchPath })) };
}
export default function savedSessions(pi: ExtensionAPI) {
  if (process.env.NVPI_SERVICE !== "1") return;
  pi.registerCommand("nvpi-saved-session", {
    description: "Saved session preview and confirmed deletion",
    handler: async (args, ctx) => {
      let mutated = false;
      try {
        const input: unknown = JSON.parse(args);
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid saved-session request");
        const p = input as Record<string, unknown>;
        // Session paths are derived from the catalog by the owner, never forwarded from a frontend.
        const directory = process.env.NVPI_SAVED_SESSION_DIR;
        if (p.action === "cleanup") {
          if (!directory || typeof p.cutoff !== "number" || !Array.isArray(p.protectedSessions) || !Array.isArray(p.protectedCwds)
            || ![...p.protectedSessions, ...p.protectedCwds].every(path => typeof path === "string" && path.startsWith("/"))
            || Object.keys(p).some(key => !["action", "cutoff", "protectedSessions", "protectedCwds"].includes(key))) throw new Error("Invalid workspace cleanup request");
          const result = await cleanupWorkspaces(p.cutoff, p.protectedSessions, p.protectedCwds);
          ctx.ui.setStatus("nvpi-saved-session-result", JSON.stringify({ success: true, ...result }));
          return;
        }
        if (p.action === "previews") {
          if (!directory || !Array.isArray(p.sessionIds) || p.sessionIds.length < 1 || p.sessionIds.length > 128
            || !p.sessionIds.every(id => typeof id === "string" && /^[\w-]{1,128}$/.test(id))
            || new Set(p.sessionIds).size !== p.sessionIds.length
            || Object.keys(p).some(key => !["action", "sessionIds"].includes(key))) throw new Error("Invalid saved-session preview batch");
          const snapshot = { all: listWorkspaces(), command: trashCommand() };
          const sessions = p.sessionIds.map(sessionId => {
            try {
              const { command: _command, fileVersion: _fileVersion, sideVersion: _sideVersion, ...data } = preview(join(resolve(directory), sessionId + ".jsonl"), snapshot);
              return { sessionId, result: { success: true, ...data } };
            } catch (error) {
              return { sessionId, result: { success: false, mutated: false, error: error instanceof Error ? error.message : String(error) } };
            }
          });
          ctx.ui.setStatus("nvpi-saved-session-result", JSON.stringify({ success: true, sessions }));
          return;
        }
        if (!directory || typeof p.sessionId !== "string" || !/^[\w-]{1,128}$/.test(p.sessionId)
          || typeof p.action !== "string" || !["preview", "delete", "discard"].includes(p.action)
          || Object.keys(p).some(key => !["action", "sessionId", "expectedVersion", "mode", "confirmed"].includes(key))) throw new Error("Invalid saved-session request");
        const path = join(resolve(directory), p.sessionId + ".jsonl");
        const current = preview(path);
        if (p.action === "preview") {
          const { command: _command, fileVersion: _fileVersion, sideVersion: _sideVersion, ...data } = current;
          ctx.ui.setStatus("nvpi-saved-session-result", JSON.stringify({ success: true, ...data }));
          return;
        }
        const deleting = p.action === "delete";
        if (deleting && (p.confirmed !== true || p.mode !== current.mode) || p.expectedVersion !== current.version) throw new Error("Saved session or linked workspaces changed while confirming; select it again.");
        // Recovery patches remain in the workspace store, including after partial cleanup.
        // Copied/ignored files have the same explicit loss warning as the legacy picker.
        const records = linked(path);
        mutated = records.length > 0;
        if (stamp(path) !== current.fileVersion) throw new Error("Session file changed during workspace preparation; kept.");
        const ids = records.map(record => record.id).sort();
        if (JSON.stringify(linked(path).map(record => record.id).sort()) !== JSON.stringify(ids)) throw new Error("Linked workspaces changed during preparation; session file kept.");
        for (const record of records) {
          const removed = await removeWorkspace(record.id, record.integration === "applied" || record.integration === "none" ? "integrated" : "discarded", true);
          if (removed.lifecycle === "cleanup_failed") throw new Error(`Could not remove ${record.label}; session file kept. Earlier cleanup may have succeeded. ${removed.integrationReason ?? ""}`);
        }
        if (!deleting) {
          ctx.ui.setStatus("nvpi-saved-session-result", JSON.stringify({ success: true }));
          return;
        }
        if (linked(path).length || stamp(path) !== current.fileVersion || sideStamp(path) !== current.sideVersion) throw new Error("Session/side conversation/workspaces changed during cleanup; session file kept.");
        // No await between the final inode check and filesystem mutation.
        const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let sideFile: number | undefined;
        try {
          const info = fstatSync(file, { bigint: true });
          if ([info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":") !== current.fileVersion) throw new Error("Session file replaced; kept.");
          const paths = [path];
          if (current.sideVersion !== undefined) {
            sideFile = openSync(`${path}.side.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const side = fstatSync(sideFile, { bigint: true });
            if ([side.dev, side.ino, side.mode, side.size, side.mtimeNs, side.ctimeNs].join(":") !== current.sideVersion) throw new Error("Side conversation replaced; kept.");
            paths.unshift(`${path}.side.json`);
          }
          mutated = true;
          if (current.command) execFileSync(current.command[0], [...current.command.slice(1), ...paths], { stdio: "pipe", timeout: 10000 });
          else for (const target of paths) unlinkSync(target);
          for (const target of paths) {
            try { lstatSync(target); throw new Error("Trash command left session data in place"); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          }
        } finally { if (sideFile !== undefined) closeSync(sideFile); closeSync(file); }
        ctx.ui.setStatus("nvpi-saved-session-result", JSON.stringify({ success: true, deleted: true, mode: current.mode }));
      } catch (error) {
        ctx.ui.setStatus("nvpi-saved-session-result", JSON.stringify({ success: false, mutated, error: error instanceof Error ? error.message : String(error) }));
      }
    },
  });
}
