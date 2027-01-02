import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectRequest } from "./project-request";
import { projectView, setProjectView, type ProjectRepository } from "./project-memory";
import { isManagedCheckout, isWorkspaceFinalized, syncWorkspaceDestination, taskWorkspacesForSession, type WorkspaceRecord } from "./workspace";

/** Links are a presentation of service-owned records, never evidence of ownership. */
export function projectHome(cwd: string): boolean {
  const storage = process.env.UBIPI_WORKSPACE_ROOT;
  return !!storage && dirname(dirname(cwd)) === join(dirname(storage), "project-workspaces");
}

export function detachedProjectHome(home: string): string {
  if (!projectHome(home)) return home;
  if (realpathSync(home) !== home) throw new Error("Redirected project workspace");
  return mkdtempSync(join(dirname(home), "thread-"));
}

// Persist only aliases we created. Never treat an arbitrary symlink in a thread
// directory as ours on restart, even if it happens to point at a worktree.
function linkInventory(home: string) {
  const directory = join(process.env.UBIPI_WORKSPACE_ROOT!, "project-links");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, createHash("sha256").update(home).digest("hex") + ".json");
  const entries: Record<string, string> = lstatSync(file, { throwIfNoEntry: false }) ? JSON.parse(readFileSync(file, "utf8")) : {};
  function save() {
    const tmp = file + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify(entries), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  }
  return { entries, save };
}

function link(home: string, repo: ProjectRepository, task?: WorkspaceRecord): void {
  const path = join(home, repo.name);
  const target = task?.worktreePath ?? repo.checkout;
  if (!target || realpathSync(target) !== target) throw new Error("Missing or redirected workspace");
  const { entries, save } = linkInventory(home);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSymbolicLink()) throw new Error(`Path already in use: ${path}`);
    const previous = readlinkSync(path);
    if (!Object.hasOwn(entries, repo.name) || entries[repo.name] !== previous) throw new Error(`Unrecognized link: ${path}`);
    if (previous !== target) unlinkSync(path);
  }
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    Object.defineProperty(entries, repo.name, { value: target, enumerable: true, configurable: true });
    save();
    symlinkSync(target, path);
  }
  if (readlinkSync(path) !== target) throw new Error("Project link changed during preparation");
  repo.path = target;
  repo.id = task?.id;
  repo.pr = task?.threadBranch?.pr?.number;
}

export function updateProjectLink(ctx: ExtensionContext, record: WorkspaceRecord, finished = false): boolean {
  const repo = projectView(ctx.cwd)?.find(item => item.checkout === record.destinationRoot);
  if (!repo) return false;
  link(ctx.cwd, repo, finished ? undefined : record);
  return true;
}

export function projectTask(ctx: ExtensionContext, repo?: string, id?: string): WorkspaceRecord | undefined {
  const view = projectView(ctx.cwd);
  if (!view) return;
  const entries = view.filter(item => item.id && (!id || id === item.id) && (!repo || item.name === repo.toLowerCase() || item.url === repo));
  if (entries.length > 1) throw new Error("Choose a repository or workspace id: " + entries.map(item => item.name).join(", "));
  const entry = entries[0];
  if (!entry) return;
  const record = taskWorkspacesForSession(ctx.sessionManager.getSessionFile()).find(task => task.id === entry.id);
  if (!record || record.worktreePath !== entry.path || record.destinationRoot !== entry.checkout || isWorkspaceFinalized(record)) {
    throw new Error("Task is no longer active. Check workspace status.");
  }
  return record;
}

/** Startup cannot make interactive RPC requests. Restore only verified links
 * and session-owned worktrees until project configuration is available. */
export function restoreProjectView(ctx: ExtensionContext): void {
  const home = ctx.cwd;
  if (!projectHome(home) || realpathSync(home) !== home) return;
  const tasks = taskWorkspacesForSession(ctx.sessionManager.getSessionFile());
  const view: ProjectRepository[] = [];
  for (const [name, path] of Object.entries(linkInventory(home).entries)) {
    if (!/^[a-z0-9_][a-z0-9._-]{0,127}$/.test(name)) continue;
    const alias = join(home, name);
    if (!lstatSync(alias, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(alias) !== path || !lstatSync(path, { throwIfNoEntry: false }) || realpathSync(path) !== path) continue;
    const task = tasks.find(item => item.worktreePath === path && !isWorkspaceFinalized(item));
    const checkout = task?.destinationRoot ?? path;
    if (!isManagedCheckout(checkout)) continue;
    view.push({ name, url: "", path, checkout, id: task?.id, pr: task?.threadBranch?.pr?.number });
  }
  setProjectView(home, view);
}

export async function prepareProjectView(ctx: ExtensionContext, refresh: boolean, signal: AbortSignal): Promise<void> {
  const home = ctx.cwd;
  if (!projectHome(home) || realpathSync(home) !== home) return;
  const { repoNames } = await projectRequest<{ repoNames: Record<string, string> }>(ctx, "thread", {}, undefined, signal);
  const tasks = taskWorkspacesForSession(ctx.sessionManager.getSessionFile());
  const previous = projectView(home);
  const { entries, save } = linkInventory(home);
  for (const [name, target] of Object.entries(entries)) {
    if (!/^[a-z0-9_][a-z0-9._-]{0,127}$/.test(name) || Object.hasOwn(repoNames, name)) continue;
    const path = join(home, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(path) === target) unlinkSync(path);
    delete entries[name];
    save();
  }
  const view: ProjectRepository[] = [];
  for (const [name, url] of Object.entries(repoNames)) {
    if (!/^[a-z0-9_][a-z0-9._-]{0,127}$/.test(name)) throw new Error("Invalid project repository name");
    const repo: ProjectRepository = { name, url };
    view.push(repo);
    try {
      const { path } = await projectRequest<{ path: string }>(ctx, "repository", { repo: url }, undefined, signal);
      if (!isManagedCheckout(path)) throw new Error("Expected a managed checkout");
      repo.checkout = path;
      const task = tasks.find(item => item.destinationRoot === path && !isWorkspaceFinalized(item));
      link(home, repo, task);
      if (!task) {
        if (refresh) await syncWorkspaceDestination(path, signal);
        else repo.warning = previous?.find(item => item.checkout === path)?.warning;
      }
    } catch (error) {
      signal.throwIfAborted();
      repo.warning = error instanceof Error ? error.message : String(error);
    }
  }
  setProjectView(home, view);
}
