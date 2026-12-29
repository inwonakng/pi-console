import { publishServiceMove } from "./service-ui";
import { executionCwd, setExecutionCwd, withExecutionCwd } from "./execution-cwd";
import { join } from "node:path";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { assertManagedResources } from "../../scripts/managed-process.mjs";
import { assertHistoryWorkspaceAvailable, beginWorkspaceContinuation, clearWorkspaceContinuation, getWorkspaceContinuation, getWorkspaceTransitionError, getPendingWorkspaceId, isWorkspaceFinalized, loadWorkspace, workspaceForContext, setExpectedWorkspaceMissing, setPendingWorkspace, setWorkspaceTransitionError, sameSessionFile, workspaceDisplayState, WORKSPACE_CONTINUATION_STATUS, type WorkspaceRecord } from "./workspace";
import { hasRunningSubagents, resumeSubagentEvents, subagentHistoryBlockReason, withSubagentWorkspaceRestore } from "./subagent-state";
import { prepareProjectTrust, projectTrustReady } from "./project-trust";
import { modelReady, preserveModelForSwitch } from "./model-readiness";
import { assertBashTransitionAllowed, withBashTransition } from "./bash-jobs";

const LOCATION_ENTRY = "ubipi-workspace-location";
const CURSOR_ENTRY = "ubipi-workspace-cursor";

export function workspaceCwdNotice(ctx: ExtensionContext): string {
  const cwd = executionCwd(ctx);
  if (cwd !== ctx.cwd) {
    const record = workspaceForContext(cwd);
    if (!record) throw new Error("Workspace is unavailable.");
    if (!record.externalProject) return `Current working directory: ${JSON.stringify(cwd)}`;
    const file = join(record.worktreePath, "AGENTS.md");
    const instructions = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, "utf8") : "";
    return [`Current working directory: ${JSON.stringify(cwd)}`,
      `External workspace for ${JSON.stringify(record.destinationRoot)}. Home project instructions apply only to home project files.`,
      instructions && `AGENTS.md applies only within this worktree:\n${instructions}`].filter(Boolean).join("\n");
  }
  return `Current working directory: ${JSON.stringify(cwd)}`;
}

type Location = { cwd: string; workspace?: WorkspaceRecord };
type MoveContext = ExtensionCommandContext & {
  sendMessage(message: { customType: string; content: string; display: boolean }, options: { triggerTurn: boolean }): Promise<void>;
};

export function appendWorkspaceLocation(manager: SessionManager, cwd: string, workspaceId?: string, label = "Origin checkout") {
  manager.appendCustomEntry(LOCATION_ENTRY, { workspaceId: workspaceId ?? null, label, cwd });
}

export function locationForEntry(ctx: { sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch" | "getHeader" | "getSessionFile"> }, entryId: string | null): Location {
  const branch = entryId === null ? [] : ctx.sessionManager.getBranch(entryId);
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type !== "custom" || entry.customType !== LOCATION_ENTRY) continue;
    const data = entry.data as { workspaceId?: string } | undefined;
    if (data?.workspaceId) {
      const workspace = loadWorkspace(data.workspaceId);
      if (!workspace || !workspace.retained || !existsSync(workspace.worktreePath)) {
        throw new Error(`Workspace ${data.workspaceId} is no longer available. Its history can be viewed, but not resumed there.`);
      }
      if (workspace.kind === "task" && !sameSessionFile(workspace.sourceSessionFile, ctx.sessionManager.getSessionFile())) {
        throw new Error(`Workspace ${workspace.id} belongs to another thread. Its history can be viewed, but not resumed there.`);
      }
      return { cwd: workspace.workspaceCwd, workspace };
    }
    break;
  }
  const cwd = ctx.sessionManager.getHeader()?.cwd;
  if (!cwd || !existsSync(cwd)) throw new Error(`Original checkout is unavailable: ${cwd ?? "unknown"}`);
  return { cwd };
}

// Return to the most recently visited unfinished task on this branch. Never
// use the integration destination as the session's fallback directory.
export function returnLocation(ctx: ExtensionContext, departing: string): Location {
  for (const entry of ctx.sessionManager.getBranch().toReversed()) {
    if (entry.type !== "custom" || entry.customType !== LOCATION_ENTRY) continue;
    const id = (entry.data as { workspaceId?: string })?.workspaceId;
    if (!id) break;
    if (id === departing) continue;
    const workspace = loadWorkspace(id);
    if (workspace?.kind === "task" && workspace.retained && !isWorkspaceFinalized(workspace)
      && (workspace.lifecycle === "active" || workspace.lifecycle === "retained")
      && sameSessionFile(workspace.sourceSessionFile, ctx.sessionManager.getSessionFile()) && existsSync(workspace.workspaceCwd)) {
      return { cwd: workspace.workspaceCwd, workspace };
    }
  }
  return locationForEntry(ctx, null);
}

export function activeLocation(ctx: ExtensionContext): Location {
  return locationForEntry(ctx, ctx.sessionManager.getLeafId());
}

export function publishWorkspaceState(ctx: ExtensionContext): void {
  const state = {
    ...workspaceDisplayState(executionCwd(ctx), ctx.sessionManager.getSessionFile()),
    transitionPending: getPendingWorkspaceId() !== undefined,
    transitionError: getWorkspaceTransitionError(ctx.sessionManager.getSessionFile()),
  };
  const branch = state.branch ? ` (${state.branch})` : "";
  ctx.ui.setStatus(
    "ubipi-workspace",
    ctx.mode === "rpc" ? JSON.stringify(state) : `Workspace: ${state.name}${branch}`,
  );
  if (ctx.mode === "rpc") {
    ctx.ui.setStatus(WORKSPACE_CONTINUATION_STATUS, getWorkspaceContinuation(ctx.sessionManager.getSessionFile())?.phase);
  }
}

/** Change Pi's cwd-bound runtime without forking its session. The cursor survives a later reopen. */
export async function moveToLocation(
  ctx: ExtensionCommandContext,
  cwd: string,
  leafId: string | null,
  options: { sendMessage?: ExtensionAPI["sendMessage"]; workspaceId?: string; workspaceLabel?: string; markLocation?: boolean; navigateTo?: string; reload?: boolean; saveCursor?: boolean; restore?: boolean; continueWith?: string; beforeSwitch?: () => void | Promise<void>; onArrival?: (ctx: ExtensionCommandContext) => void | Promise<void> } = {},
): Promise<boolean> {
  assertBashTransitionAllowed();
  const file = ctx.sessionManager.getSessionFile();
  if (!file) throw new Error("Workspace switching requires a persisted thread.");
  const pendingWorkspaceId = getPendingWorkspaceId();
  const previousCwd = executionCwd(ctx);
  const ownsPending = (previousCwd !== cwd || options.reload === true) && !pendingWorkspaceId;
  const inPlace = !process.env.UBIPI_SPAWN_AGENT && ctx.mode === "rpc" && ctx.cwd === ctx.sessionManager.getHeader()?.cwd;
  const target = workspaceForContext(cwd, file);
  const resourceCwd = target?.externalProject || process.env.UBIPI_SPAWN_EXECUTION_CWD ? ctx.sessionManager.getHeader()?.cwd : cwd;
  if (!resourceCwd) throw new Error("Missing thread home directory.");
  const continuation = options.continueWith ? getWorkspaceContinuation(file) ?? beginWorkspaceContinuation(file) : undefined;
  let currentCtx = ctx;
  let continueArrival: (() => Promise<void>) | undefined;
  // Captured UI methods can report closure even if runtime creation leaves no live ctx.
  const rpcUi = ctx.mode === "rpc" ? ctx.ui : undefined;
  const releaseContinuation = () => {
    if (continuation && getWorkspaceContinuation(file) === continuation) {
      clearWorkspaceContinuation(continuation);
      rpcUi?.setStatus(WORKSPACE_CONTINUATION_STATUS, undefined);
    }
  };
  const arrival = async (nextCtx: ExtensionCommandContext, sendMessage?: MoveContext["sendMessage"] | ExtensionAPI["sendMessage"]) => {
    currentCtx = nextCtx;
    const manager = nextCtx.sessionManager as SessionManager;
    try {
      // Restore only changes cwd. Replacement startup may append entries, which
      // must stay on the active branch rather than navigating to the old leaf.
      if (!options.restore && !inPlace) {
        if (options.navigateTo) {
          const result = await nextCtx.navigateTree(options.navigateTo);
          if (result.cancelled) throw new Error("Workspace navigation was cancelled.");
        } else if (leafId === null) {
          manager.resetLeaf();
        } else if (manager.getLeafId() !== leafId) {
          // Restore finalized transcript context through Pi's navigation API.
          const result = await nextCtx.navigateTree(leafId);
          if (result.cancelled) throw new Error("Workspace navigation was cancelled.");
        }
      }
      if (options.markLocation) {
        appendWorkspaceLocation(manager, cwd, options.workspaceId, options.workspaceLabel);
      } else if (options.saveCursor !== false) {
        manager.appendCustomEntry(CURSOR_ENTRY, {});
      }
      setExpectedWorkspaceMissing(undefined);
      await options.onArrival?.(nextCtx);
    } finally {
      if (ownsPending) {
        setPendingWorkspace(undefined);
        publishWorkspaceState(nextCtx);
      }
    }
    if (options.continueWith && !modelReady(nextCtx)) {
      releaseContinuation();
      nextCtx.ui.notify("Workspace switch completed, but automatic continuation stopped because the selected model is unavailable or its provider is not configured. Select a valid model (in ubipi: <leader>m), then explicitly continue. No prompt was sent or queued.", "error");
      return;
    }
    if (options.continueWith && continuation) {
      if (!sendMessage) throw new Error("The switched thread cannot resume the agent.");
      continuation.phase = "starting";
      publishWorkspaceState(nextCtx);
      const content = `${options.continueWith}\n${workspaceCwdNotice(nextCtx)}`;
      continueArrival = async () => {
        await sendMessage({ customType: "workspace-continuation", content, display: false }, { triggerTurn: true });
        // A pre-start abort can finish without agent_start. Never clear a newer handoff.
        releaseContinuation();
      };
    }
  };
  // Pi's runtime supports cwdOverride in RPC mode; the extension-context type omits it.
  const switchWithCwd = ctx.switchSession as (path: string, options: {
    cwdOverride: string;
    withSession: (nextCtx: MoveContext) => Promise<void>;
  }) => Promise<{ cancelled: boolean }>;
  if (ownsPending) setPendingWorkspace("navigation");
  let arrived = false;
  let releaseSelection: (() => void) | undefined;
  const validateRestore = () => {
    if (options.restore && (options.reload || options.navigateTo || options.markLocation
      || file !== ctx.sessionManager.getSessionFile()
      || leafId !== ctx.sessionManager.getLeafId() || cwd !== activeLocation(ctx).cwd)) {
      throw new Error("Workspace restore must preserve the current thread, leaf, and recorded workspace.");
    }
  };
  try {
    setWorkspaceTransitionError(file, undefined);
    if (previousCwd !== cwd || options.reload) assertManagedResources();
    if (leafId !== null && !options.reload && !ctx.sessionManager.getEntry(leafId)) throw new Error(`Unknown session entry: ${leafId}`);
    assertHistoryWorkspaceAvailable(cwd);
    if (!existsSync(cwd)) throw new Error(`Working directory is unavailable: ${cwd}`);
    if ((previousCwd !== cwd || options.reload) && ctx.mode !== "rpc"
      && (previousCwd !== cwd || ctx.sessionManager.getHeader()?.cwd !== previousCwd)) {
      throw new Error("Changing the workspace cwd requires Pi RPC mode; this Pi host does not forward cwdOverride.");
    }
    if (!inPlace && (previousCwd !== cwd || options.reload) && hasRunningSubagents()) {
      throw new Error("Wait for running subagents before switching workspaces; replacing Pi's runtime would abort them.");
    }
    // Restore preserves history and reloads persisted subagent ownership.
    validateRestore();
    if (!inPlace && (previousCwd !== cwd || options.reload || options.navigateTo) && !options.restore) {
      const blocked = subagentHistoryBlockReason();
      if (blocked) throw new Error(blocked);
    }
    if (!projectTrustReady()) throw new Error("Resolve project trust before switching workspaces");
    if (!inPlace && (previousCwd !== cwd || options.reload)) await prepareProjectTrust(ctx, resourceCwd);
    assertBashTransitionAllowed();
    const moved = await withBashTransition(async () => {
      publishWorkspaceState(ctx);
      if (inPlace) {
        if (options.navigateTo && (await ctx.navigateTree(options.navigateTo)).cancelled) {
          if (ownsPending) setPendingWorkspace(undefined);
          publishWorkspaceState(ctx);
          return false;
        }
        if (options.reload) {
          const manager = ctx.sessionManager as SessionManager;
          await options.beforeSwitch?.();
          manager.setSessionFile(file);
          if (!leafId || manager.getLeafId() !== leafId) throw new Error("Thread changed during deletion.");
          // Navigation to the current leaf is a no-op. Step back from the new
          // marker so Pi rebuilds both the model context and active tools.
          const parent = manager.getEntry(leafId)!.parentId;
          if (parent) manager.branch(parent); else manager.resetLeaf();
          if ((await ctx.navigateTree(leafId)).cancelled) {
            if (ownsPending) setPendingWorkspace(undefined);
            publishWorkspaceState(ctx);
            return false;
          }
        }
        if (previousCwd !== cwd) {
          setExecutionCwd(ctx, cwd);
          publishServiceMove(ctx);
          ctx.ui.setStatus("ubipi-project-trust", JSON.stringify({ state: "ready", cwd, sessionFile: file }));
        }
        arrived = true;
        await arrival(ctx, options.sendMessage);
        return true;
      }
      if (previousCwd === cwd && !options.reload) {
        await arrival(ctx);
        return true;
      }
      await options.beforeSwitch?.();
      assertBashTransitionAllowed();
      assertManagedResources();
      releaseSelection = preserveModelForSwitch(ctx);
      // Revalidate after async trust/beforeSwitch work, then carry the exemption
      // through Pi's session_before_switch hook for this replacement only.
      validateRestore();
      assertHistoryWorkspaceAvailable(cwd);
      const replace = () => switchWithCwd(file, {
        cwdOverride: resourceCwd,
        withSession: async (nextCtx) => {
          arrived = true;
          await arrival(nextCtx, nextCtx.sendMessage.bind(nextCtx));
        },
      });
      const switchRuntime = resourceCwd === cwd ? replace
        : () => withExecutionCwd({ previous: ctx.sessionManager, file, cwd }, replace);
      const result = options.restore
        ? await withSubagentWorkspaceRestore(file, leafId, switchRuntime)
        : await switchRuntime();
      if (result.cancelled) {
        if (ownsPending) setPendingWorkspace(undefined);
        releaseContinuation();
        setWorkspaceTransitionError(file, "Workspace switch was cancelled. Resolve the cause, then restart the thread to retry.");
        publishWorkspaceState(ctx);
      }
      return !result.cancelled;
    });
    // A continuation can execute tools for a full turn. It starts only after
    // destructive work has released its job-admission reservation.
    if (moved) await continueArrival?.();
    return moved;
  } catch (error) {
    const pendingContinuation = getWorkspaceContinuation(file);
    if (!pendingContinuation || pendingContinuation === continuation) {
      if ((ownsPending && !arrived) || getPendingWorkspaceId() === pendingWorkspaceId) setPendingWorkspace(undefined);
      setWorkspaceTransitionError(file, `Workspace switch failed: ${error instanceof Error ? error.message : String(error)} Resolve the cause, then restart the thread to retry.`);
      try {
        releaseContinuation();
        publishWorkspaceState(currentCtx);
      } catch {
        // Runtime creation can fail after disposing ctx, before a fresh context
        // exists. Publish failure through the captured UI so startup stops waiting.
        try {
          rpcUi?.setStatus("ubipi-workspace", JSON.stringify({
            cwd: previousCwd, sessionFile: file, transitionPending: false,
            transitionError: getWorkspaceTransitionError(file),
          }));
        } catch { /* Preserve the original switch error if the transport is gone. */ }
      }
    }
    throw error;
  } finally {
    releaseSelection?.();
    if (inPlace) resumeSubagentEvents();
    if (ownsPending && getPendingWorkspaceId() === "navigation") setPendingWorkspace(undefined);
  }
}
