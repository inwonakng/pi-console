import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Pi binds resources and native tools to the same cwd. During a switch only the
// incoming manager gets the external worktree; shutdown still sees the old one.
type Binding = { previous: object; file: string; cwd: string };
type State = { directories: WeakMap<object, string>; incoming?: Binding };
const key = Symbol.for("pi.agent.extensions.execution-cwd");
const globals = globalThis as typeof globalThis & Record<symbol, State | undefined>;
const state: State = globals[key] ??= { directories: new WeakMap<object, string>() };

export function executionCwd(ctx: ExtensionContext): string {
  const manager = ctx.sessionManager;
  const incoming = state.incoming;
  if (incoming && manager !== incoming.previous && manager.getSessionFile() === incoming.file) {
    state.directories.set(manager, incoming.cwd);
  }
  return state.directories.get(manager) ?? (process.env.UBIPI_SPAWN_AGENT && process.env.UBIPI_SPAWN_EXECUTION_CWD || ctx.cwd);
}

/** Only the execution directory moves; project resources stay bound to the session home. */
export function setExecutionCwd(ctx: ExtensionContext, cwd: string): void {
  state.directories.set(ctx.sessionManager, cwd);
}

export function executionContext<T extends ExtensionContext>(ctx: T): T {
  const cwd = executionCwd(ctx);
  return cwd === ctx.cwd ? ctx : { ...ctx, cwd };
}

export async function withExecutionCwd<T>(binding: Binding, switchRuntime: () => Promise<T>): Promise<T> {
  if (state.incoming) throw new Error("A workspace switch is already in progress.");
  state.incoming = binding;
  try { return await switchRuntime(); }
  finally { state.incoming = undefined; }
}
