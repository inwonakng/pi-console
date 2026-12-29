export type AccessMode = "readonly" | "ask" | "edit" | "auto" | "full";
/** Subagents never classify: their requests go to the parent, which may. */
export type SubagentAccessMode = Exclude<AccessMode, "auto">;

const ACCESS_MODES: AccessMode[] = ["readonly", "ask", "edit", "auto", "full"];

export function parseAccessMode(input: string | undefined): AccessMode | undefined {
  if (!input) {
    return undefined;
  }
  const value = input.trim().toLowerCase();
  return ACCESS_MODES.find((mode) => mode === value);
}

export type AccessChange = "mode" | "grant" | "runtime";

type AccessState = {
  accessMode: AccessMode;
  subagentCeiling?: AccessMode;
  scratchDirectory?: string;
  revision?: number;
  generation?: number;
  runtimeGeneration?: number;
  parentRevision?: number;
  parentMode?: AccessMode;
  invalidators?: Set<() => void>;
  observers?: Set<(reason: AccessChange) => void>;
};

const ACCESS_STATE_KEY = Symbol.for("pi.agent.extensions.access-mode-state");
const globalAccessState = globalThis as typeof globalThis & Record<symbol, AccessState | undefined>;

// Pi loads each extension entrypoint independently. Keep access mode and scratch
// space in a process-global slot so the extensions share the same live state
// even when their shared imports are evaluated as separate module instances.
const state = globalAccessState[ACCESS_STATE_KEY] ??= {
  accessMode: process.env.UBIPI_SIDE_AGENT === "1" ? "ask" : parseAccessMode(process.env.UBIPI_SPAWN_ACCESS_MODE) ?? "ask",
  subagentCeiling: process.env.UBIPI_SPAWN_SUBAGENT_ID ? parseAccessMode(process.env.UBIPI_SPAWN_ACCESS_MODE) : undefined,
};

export function getAccessMode(): AccessMode {
  return process.env.UBIPI_SIDE_AGENT === "1" ? "ask" : state.accessMode;
}

export function setAccessMode(mode: AccessMode): void {
  if (process.env.UBIPI_SIDE_AGENT === "1" && mode !== "ask") {
    throw new Error("Side chats have fixed ask access mode.");
  }
  const ceiling = subagentAccessCeiling();
  if ((ceiling && effectiveSubagentMode(mode, ceiling) !== mode)
    || (state.parentMode && effectiveSubagentMode(mode, state.parentMode) !== mode)) {
    throw new Error("Subagent access mode exceeds its assigned limit or current parent authority.");
  }
  if (state.accessMode === mode) return;
  state.accessMode = mode;
  invalidateAccessAuthority("mode");
}

/** In-memory only: history and summaries never recreate live authority. */
export function accessRevision(): number { return state.revision ?? 0; }

/** Mode/runtime changes cancel pending authority; additive grants do not. */
export function accessGeneration(): number { return state.generation ?? 0; }

/** Teardown remains a cancellation fence even after a parent admits an action. */
export function accessRuntimeGeneration(): number { return state.runtimeGeneration ?? 0; }

export function advanceAccessRevision(reason: AccessChange = "grant"): void {
  state.revision = accessRevision() + 1;
  for (const observe of state.observers ?? []) observe(reason);
}

export function invalidateAccessAuthority(reason: "mode" | "runtime" = "runtime"): void {
  state.generation = accessGeneration() + 1;
  if (reason === "runtime") state.runtimeGeneration = accessRuntimeGeneration() + 1;
  advanceAccessRevision(reason);
  for (const invalidate of state.invalidators ?? []) invalidate();
}

export function onAccessChanged(observe: (reason: AccessChange) => void): () => void {
  (state.observers ??= new Set()).add(observe);
  return () => state.observers?.delete(observe);
}

export function subagentAccessCeiling(): AccessMode | undefined {
  return state.subagentCeiling;
}

export function effectiveSubagentMode(parent: AccessMode, ceiling: AccessMode): SubagentAccessMode {
  const mode = ACCESS_MODES[Math.min(ACCESS_MODES.indexOf(parent), ACCESS_MODES.indexOf(ceiling))];
  return mode === "auto" ? "edit" : mode;
}

/** Modes whose baseline includes workspace writes. */
export function allowsWorkspaceWrites(mode: AccessMode = getAccessMode()): boolean {
  return mode === "edit" || mode === "auto" || mode === "full";
}

export function parentAccessRevision(): number | undefined { return state.parentRevision; }

/** Only the addressed private parent protocol calls this, never session history. */
export function synchronizeSubagentAccess(mode: AccessMode, revision: number, limit: AccessMode): void {
  if (!subagentAccessCeiling() || !Number.isSafeInteger(revision) || revision < 0
    || state.parentRevision !== undefined && revision < state.parentRevision) throw new Error("Stale subagent authority synchronization");
  state.parentMode = mode;
  state.parentRevision = revision;
  state.subagentCeiling = limit;
  const effective = effectiveSubagentMode(mode, limit);
  if (state.accessMode !== effective) { state.accessMode = effective; invalidateAccessAuthority("mode"); }
}

export function onAccessInvalidated(invalidate: () => void): () => void {
  (state.invalidators ??= new Set()).add(invalidate);
  return () => state.invalidators?.delete(invalidate);
}

export function getScratchDirectory(): string | undefined {
  return state.scratchDirectory;
}

export function setScratchDirectory(path: string | undefined): void {
  state.scratchDirectory = path;
}
