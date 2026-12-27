import { realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { pathInside } from "./paths";
import type { ProjectRunContext } from "./project-tools.mjs";

// Extensions have separate entrypoints, so the service's per-run context is process-global.
const key = Symbol.for("pi-console.project-run-context");
const globals = globalThis as typeof globalThis & { [key]?: ProjectRunContext };

export function setProjectRunContext(context?: ProjectRunContext): void { globals[key] = context; }
export function projectCanPublish(): boolean { return globals[key]?.canPublish === true; }

/** The session's own project memory, readable in every access mode. Undefined while it cannot be reached. */
export function projectMemory(): string | undefined {
  const directory = globals[key]?.memory;
  try { return directory && realpathSync.native(directory); }
  catch { return; }
}

/** Where this service keeps its projects. */
function projectsRoot(): string | undefined {
  const workspaces = process.env.PI_CONSOLE_SERVICE === "1" ? process.env.PI_WORKSPACE_ROOT : undefined;
  if (!workspaces) return;
  try { return realpathSync.native(join(dirname(workspaces), "projects")); }
  catch { return; }
}

/** Directories of a project that no session writes. In coordinator/, Pi would take files for instructions or settings. */
const PROTECTED = ["memory", "coordinator"];

/** What sandboxed Bash must not write, given what it otherwise could. Both must be canonical. Denying only memory/ and
 * coordinator/ would leave a project without them open, so anything that holds them is denied as a whole. */
export function projectProtectedPaths(writable: string[]): string[] {
  const root = projectsRoot();
  if (!root) return [];
  if (writable.some((path) => pathInside(path, root))) return [root];
  return writable.filter((path) => {
    if (!pathInside(root, path)) return false;
    const entry = relative(root, path).split(sep)[1];
    return entry === undefined || PROTECTED.includes(entry);
  });
}

/** Memory changes only through the coordinator's project_memory tool, and nothing changes the coordinator's directory.
 * `target` must be canonical. */
export function projectWriteBlock(target: string): string | undefined {
  const root = projectsRoot();
  const entry = root && pathInside(root, target) ? relative(root, target).split(sep)[1] : undefined;
  if (entry === "memory") return "Project memory is written only by the project's coordinator. Put what should be remembered in your reply instead.";
  if (entry === "coordinator") return "The coordinator's directory is closed to sessions, because files there could change its instructions. Only the user writes there.";
}
