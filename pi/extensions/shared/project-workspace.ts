import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstatSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectRequest } from "./project-request";
import { projectView, setProjectView, type ProjectRepository } from "./project-memory";
import { isManagedCheckout, isWorkspaceFinalized, syncWorkspaceDestination, taskWorkspacesForSession, type WorkspaceRecord } from "./workspace";

/** Links are a presentation of service-owned records, never evidence of ownership. */
export function projectHome(cwd: string): boolean {
  const storage = process.env.UBIPI_WORKSPACE_ROOT;
  return !!storage && dirname(dirname(cwd)) === join(dirname(storage), "project-workspaces");
}

function link(home: string, repo: ProjectRepository, task?: WorkspaceRecord): void {
  const path = join(home, repo.name);
  const target = task?.worktreePath ?? repo.checkout;
  if (!target || realpathSync(target) !== target) throw new Error("Missing or redirected workspace");
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSymbolicLink()) throw new Error(`Path already in use: ${path}`);
    const previous = readlinkSync(path);
    if (previous !== target) {
      if (previous !== repo.checkout && previous !== repo.path && dirname(previous) !== join(process.env.UBIPI_WORKSPACE_ROOT!, "trees")) {
        throw new Error(`Unrecognized link: ${path}`);
      }
      unlinkSync(path);
    }
  }
  if (!lstatSync(path, { throwIfNoEntry: false })) symlinkSync(target, path);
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

export async function prepareProjectView(ctx: ExtensionContext, refresh: boolean, signal: AbortSignal): Promise<void> {
  const home = ctx.cwd;
  if (!projectHome(home) || realpathSync(home) !== home) return;
  const { repoNames } = await projectRequest<{ repoNames: Record<string, string> }>(ctx, "thread", {}, undefined, signal);
  const tasks = taskWorkspacesForSession(ctx.sessionManager.getSessionFile());
  const previous = projectView(home);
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
  for (const old of previous ?? []) {
    if (!old.path || view.some(item => item.name === old.name)) continue;
    const path = join(home, old.name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(path) === old.path) unlinkSync(path);
  }
  setProjectView(home, view);
}
