import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiProcess, type PiProcessOptions } from "./pi-process.js";
import { object } from "./pi-records.js";
import type { ThreadBranch } from "./project-thread-branches.js";

export class SavedHelperUnresolved extends Error {}

export type SavedPreview = { success: true; version: string; archiveBlocked: boolean; mode: "trash" | "permanent";
  workspaces: { id: string; label: string; retained: boolean; worktreePath: string; resultPatchPath: string }[];
  /** Added by the service: the thread's branches that stay on their remotes. */
  branches?: ThreadBranch[] };
type SavedFailure = { success: false; mutated: boolean; error: string };
/** Removes the thread's worktrees and keeps the thread. */
type DiscardPayload = { action: "discard"; threadId: string; expectedVersion: string };
export type SavedResult = SavedPreview | { success: true; deleted: true; mode: "trash" | "permanent" } | SavedFailure;
export type SavedBatchResult = { success: true; threads: { threadId: string; result: SavedPreview | SavedFailure }[] } | SavedFailure;

type HelperOptions = Omit<PiProcessOptions, "onEvent" | "onExit" | "cwd" | "session">;
type SavedPayload = { action: "preview" | "delete"; threadId: string; expectedVersion?: string; mode?: string; confirmed?: true };
type BatchPayload = { action: "previews"; threadIds: string[] };
type CleanupPayload = { action: "cleanup"; cutoff: number; protectedThreads: string[]; protectedCwds: string[] };
export type CleanupResult = { success: true; workspaces: number; runs: number; failed: number } | SavedFailure;
export type SavedThreadRequest = {
  (payload: SavedPayload): Promise<SavedResult>;
  (payload: BatchPayload): Promise<SavedBatchResult>;
  (payload: CleanupPayload): Promise<CleanupResult>;
  (payload: DiscardPayload): Promise<{ success: true } | SavedFailure>;
};

function validFailure(data: Record<string, unknown>): boolean {
  return data.success === false && typeof data.error === "string" && typeof data.mutated === "boolean";
}
function validPreview(data: Record<string, unknown>): boolean {
  return data.success === true && (data.mode === "trash" || data.mode === "permanent")
    && typeof data.version === "string" && /^[a-f0-9]{64}$/.test(data.version)
    && typeof data.archiveBlocked === "boolean" && Array.isArray(data.workspaces) && data.workspaces.length <= 128
    && data.workspaces.every(workspace => object(workspace) && typeof workspace.retained === "boolean"
      && ["id", "label", "worktreePath", "resultPatchPath"].every(key => typeof workspace[key] === "string"));
}

/** One bounded operation owns the helper, including its drained managed cleanup.
 * Requests are sequential; no helper survives its operation or admission lane. */
export async function withSavedThreadHelper<T>(options: HelperOptions, run: (request: SavedThreadRequest) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "ubipi-saved-"));
  let child: PiProcess | undefined;
  let pending: SavedPayload | BatchPayload | CleanupPayload | DiscardPayload | undefined;
  let result: SavedResult | SavedBatchResult | CleanupResult | undefined;
  try {
    const helper = child = new PiProcess({ ...options, cwd: directory, session: { id: "saved-thread-helper" }, savedThreadHelper: true,
      environment: { ...options.environment, PI_CODING_AGENT_DIR: directory, UBIPI_SAVED_THREAD_DIR: options.sessionDirectory },
      onExit: () => {}, onEvent: event => {
        if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "ubipi-saved-thread-result") {
          if (!pending || result) throw new Error("Unexpected or duplicate saved-thread result");
          const data: unknown = JSON.parse(event.statusText ?? "null");
          if (!object(data) || !(validFailure(data) || data.success === true && (pending.action === "cleanup"
            ? ["workspaces", "runs", "failed"].every(key => Number.isSafeInteger(data[key]) && Number(data[key]) >= 0)
            : pending.action === "previews"
              ? Array.isArray(data.threads) && data.threads.length === pending.threadIds.length
                && data.threads.every((entry, index) => object(entry) && pending?.action === "previews"
                  && entry.threadId === pending.threadIds[index] && object(entry.result) && (validPreview(entry.result) || validFailure(entry.result)))
              : pending.action === "discard" ? true : pending.action === "preview" ? validPreview(data)
                : data.deleted === true && (data.mode === "trash" || data.mode === "permanent")))) throw new Error("Invalid saved-thread result");
          result = data as SavedResult | SavedBatchResult | CleanupResult;
        }
      } });
    const commands = await helper.request({ type: "get_commands" });
    if (commands.command !== "get_commands" || !commands.data.commands.some(command => command.name === "ubipi-saved-thread"
      && command.source === "extension" && command.sourceInfo?.path === join(options.appRoot, "pi", "scripts", "saved-threads.ts"))) throw new Error("Missing fixed saved-thread helper capability");
    const request = async (payload: SavedPayload | BatchPayload | CleanupPayload | DiscardPayload) => {
      if (pending) throw new Error("Saved-thread helper requests must be sequential");
      pending = payload;
      result = undefined;
      try {
        const response = await helper.request({ type: "prompt", message: "/ubipi-saved-thread " + JSON.stringify(payload) });
        if (response.command !== "prompt" || response.data?.disposition !== "handled" || !result) throw new Error("Saved-thread helper outcome is unproven; inspect before any new request");
        return result;
      } finally { pending = undefined; }
    };
    return await run(request as SavedThreadRequest);
  } finally {
    if (child) {
      try {
        const exit = await child.stop();
        if (exit.descendantsUnresolved) throw new SavedHelperUnresolved("Saved-thread helper cleanup is unresolved; retain the service lock and explicitly reconcile before further execution");
      } catch (error) { throw new SavedHelperUnresolved("Saved-thread helper execution/cleanup is unresolved", { cause: error }); }
    }
    await rm(directory, { recursive: true, force: true });
  }
}
