import { realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { pathInside } from "./paths";
import type { ProjectRunContext } from "./project-tools.mjs";

// Extensions have separate entrypoints, so the service's per-run context is process-global.
const key = Symbol.for("ubipi.project-run-context");
const globals = globalThis as typeof globalThis & { [key]?: ProjectRunContext };

export function setProjectRunContext(context?: ProjectRunContext): void { globals[key] = context; }
export function projectCanPublish(): boolean { return globals[key]?.canPublish === true; }
export function projectHasRepos(): boolean { return globals[key]?.hasRepos === true; }

export type ProjectRepository = { name: string; url: string; checkout?: string; path?: string; id?: string; warning?: string; pr?: number };
const viewKey = Symbol.for("ubipi.project-view");
const views = globalThis as typeof globalThis & { [viewKey]?: { home: string; repos: ProjectRepository[] } };
export function setProjectView(home: string, repos: ProjectRepository[]): void { views[viewKey] = { home, repos }; }
export function projectView(cwd: string): ProjectRepository[] | undefined {
  const view = views[viewKey];
  return view?.home === cwd ? view.repos : undefined;
}

/** The session's own project memory, readable in every access mode. Undefined while it cannot be reached. */
export function projectMemory(): string | undefined {
  const directory = globals[key]?.memory;
  try { return directory && realpathSync.native(directory); }
  catch { return; }
}

function projectPath(): string | undefined {
  const workspaces = process.env.UBIPI_SERVICE === "1" ? process.env.UBIPI_WORKSPACE_ROOT : undefined;
  return workspaces && join(dirname(workspaces), "projects");
}

/** Protect project files even before the projects directory is created. */
function projectsRoot(): string | undefined {
  const root = projectPath();
  if (!root) return;
  try { return realpathSync.native(root); }
  catch {
    try { return join(realpathSync.native(dirname(root)), "projects"); }
    catch { return root; }
  }
}

/** Directories of a project that no session writes. In coordinator/, Pi would take files for instructions or settings. */
const PROTECTED = ["memory", "coordinator"];
const PROPOSALS = new Map([
  ["instructions.md", { file: "INSTRUCTIONS.md", tool: "project_instructions" }],
  ["project.yaml", { file: "project.yaml", tool: "project_config" }],
]);

/** What sandboxed Bash must not write, given what it otherwise could. Both must be canonical. Denying only memory/ and
 * coordinator/ (or the settings files) would leave their parent directories writable, so deny the parents as a whole. */
export function projectProtectedPaths(writable: string[]): string[] {
  const root = projectsRoot();
  if (!root) return [];
  const view = views[viewKey];
  const references = view ? [view.home, join(dirname(root), "repositories")] : [];
  if (writable.some((path) => pathInside(path, root))) return [root, ...references];
  return references.concat(writable.filter((path) => {
    if (!pathInside(root, path)) return false;
    const entry = relative(root, path).split(sep)[1]?.toLowerCase();
    return entry === undefined || PROTECTED.includes(entry) || PROPOSALS.has(entry);
  }));
}

/** Block agent writes to project-owned files and directories. Callers check both the supplied and resolved paths. */
export function projectWriteBlock(target: string): string | undefined {
  const view = views[viewKey];
  if (view && (target === view.home || pathInside(join(dirname(dirname(dirname(view.home))), "repositories"), target))) {
    return "Reference checkouts are read-only. Use workspace enter with the repository name before editing.";
  }
  const root = [projectPath(), projectsRoot()].find((path) => path && pathInside(path, target));
  const [project, name] = root ? relative(root, target).split(sep) : [];
  // Git runs there with the user's credentials, and settings in a repository can name commands.
  if (project?.toLowerCase() === ".deliveries") return "This directory is only for the service's own Git commands.";
  const entry = name?.toLowerCase();
  const proposal = entry && PROPOSALS.get(entry);
  if (proposal) return `Do not write ${proposal.file} directly. Use ${proposal.tool} to propose a change for the user to approve.`;
  if (entry === "memory") return "Project memory is written only by the project's coordinator. Put what should be remembered in your reply instead.";
  if (entry === "coordinator") return "The coordinator's directory is closed to threads, because files there could change its instructions. Only the user writes there.";
}
