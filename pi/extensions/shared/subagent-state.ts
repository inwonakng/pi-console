import { AsyncLocalStorage } from "node:async_hooks";
import { pathInside } from "./paths";
import { assertBashMutationAllowed } from "./bash-jobs";

export type HandoffContribution = {
  runId: string;
  assignmentId: string;
  workspaceId: string;
  label: string;
  blockReason(): string | undefined;
  discard(): Promise<void>;
  transfer(sessionFile: string, sessionId: string, ownerEntryId: string): void;
};

type SubagentRuntime = {
  handoff?: (runId: string, workspaceId: string) => HandoffContribution | undefined;
  owner: symbol;
  hasRunning: () => boolean;
  historyBlockReason: (changedIds?: ReadonlySet<string>) => string | undefined;
  workspaceBlockReason?: (paths: string[]) => string | undefined;
  flush?: () => void;
  protectedRoots: () => string[];
};

const STATE_KEY = Symbol.for("pi.agent.extensions.subagent-state");
const globalState = globalThis as typeof globalThis & Record<symbol, SubagentRuntime | undefined>;

// Entrypoints are evaluated independently by Pi's cache-disabled loader.
export function registerSubagentRuntime(owner: symbol, hasRunning: () => boolean, historyBlockReason: SubagentRuntime["historyBlockReason"],
  protectedRoots: () => string[], workspaceBlockReason?: SubagentRuntime["workspaceBlockReason"], flush?: () => void, handoff?: SubagentRuntime["handoff"]): void {
  globalState[STATE_KEY] = { owner, hasRunning, historyBlockReason, protectedRoots, workspaceBlockReason, flush, handoff };
}

export function handoffContribution(runId: string, workspaceId: string): HandoffContribution | undefined {
  return globalState[STATE_KEY]?.handoff?.(runId, workspaceId);
}

export function retireSubagentRuntime(owner: symbol): boolean {
  if (globalState[STATE_KEY]?.owner !== owner) return false;
  delete globalState[STATE_KEY];
  return true;
}

export function hasRunningSubagents(): boolean {
  return globalState[STATE_KEY]?.hasRunning() ?? false;
}

// Share the scope across independently loaded extension entrypoints, but not
// across unrelated async operations. Only workspace restore establishes it.
const RESTORE_KEY = Symbol.for("pi.agent.extensions.subagent-workspace-restore");
type RestoreScope = { sessionFile: string; leafId: string | null; active: boolean };
const restoreGlobal = globalThis as typeof globalThis & { [RESTORE_KEY]?: AsyncLocalStorage<RestoreScope> };
const restores = restoreGlobal[RESTORE_KEY] ??= new AsyncLocalStorage<RestoreScope>();

export async function withSubagentWorkspaceRestore<T>(sessionFile: string, leafId: string | null, execute: () => Promise<T>): Promise<T> {
  const scope = { sessionFile, leafId, active: true };
  try { return await restores.run(scope, execute); }
  finally { scope.active = false; }
}

export function isSubagentWorkspaceRestore(sessionFile: string | undefined, leafId: string | null): boolean {
  const scope = restores.getStore();
  return !!scope?.active && scope.sessionFile === sessionFile && scope.leafId === leafId;
}

export function subagentHistoryBlockReason(changedIds?: ReadonlySet<string>): string | undefined {
  return globalState[STATE_KEY]?.historyBlockReason(changedIds);
}

export function subagentWorkspaceBlockReason(paths: string[]): string | undefined {
  return globalState[STATE_KEY]?.workspaceBlockReason?.(paths);
}

export function resumeSubagentEvents(): void {
  globalState[STATE_KEY]?.flush?.();
}

const HISTORY_CLEANUP_KEY = Symbol.for("pi.agent.extensions.history-workspace-cleanup");
const cleanupGlobal = globalThis as typeof globalThis & { [HISTORY_CLEANUP_KEY]?: Map<string, string> };
export const historyCleanupWorktrees = cleanupGlobal[HISTORY_CLEANUP_KEY] ??= new Map();

export function subagentProtectedRoots(): string[] {
  return [...(globalState[STATE_KEY]?.protectedRoots() ?? []), ...historyCleanupWorktrees.values()];
}

export function subagentWriteBlock(path: string): string | undefined {
  if ([...historyCleanupWorktrees.values()].some(root => pathInside(root, path))) return "Worktree cleanup is pending.";
  return (globalState[STATE_KEY]?.protectedRoots() ?? []).some((root) => pathInside(root, path))
    ? process.env.UBIPI_SPAWN_SUBAGENT_ID ? "Call workspace with action=enter before editing this repository."
      : "A child owns an unresolved contribution in this repository. Accept or explicitly discard it before parent repository writes."
    : undefined;
}

// Admission and execution share this synchronous registry, including nested
// codemode calls. A writer cannot race an already admitted parent mutation.
const MUTATIONS_KEY = Symbol.for("pi.agent.extensions.repository-mutations");
type Mutation = { roots: string[]; denied: string[] };
const mutationsGlobal = globalThis as typeof globalThis & { [MUTATIONS_KEY]?: Set<Mutation> };
const mutations = mutationsGlobal[MUTATIONS_KEY] ??= new Set<Mutation>();

export function assertRepositoryIdle(roots: string[]): void {
  for (const mutation of mutations) {
    if (roots.some((root) => !mutation.denied.some((denied) => pathInside(denied, root))
      && mutation.roots.some((write) => pathInside(write, root) || pathInside(root, write)))) {
      throw new Error("Parent filesystem operations are still active. Wait for their cleanup before starting a writer.");
    }
  }
}

export async function withRepositoryMutation<T>(roots: string[], denied: string[], execute: () => Promise<T>): Promise<T> {
  const release = beginRepositoryMutation(roots, denied);
  let unresolved = false;
  try { return await execute(); }
  catch (error) {
    unresolved = !!error && typeof error === "object" && "managedUnresolved" in error && error.managedUnresolved === true;
    throw error;
  } finally { if (!unresolved) release(); }
}

export function beginRepositoryMutation(roots: string[], denied: string[] = []): () => void {
  assertBashMutationAllowed();
  const mutation = { roots, denied };
  mutations.add(mutation);
  return () => { mutations.delete(mutation); };
}
