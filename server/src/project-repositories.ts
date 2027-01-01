import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { assertOwnSettings, gitAsync, gitDirectories, HOOKS_OFF, removeWorktreeAsync } from "../../pi/extensions/shared/git-sandbox.mjs";
import { isNamedThreadBranch, threadBranchName, UUID } from "../../pi/extensions/shared/thread-branch-name.mjs";
import { privateJson, replacePrivateJson } from "./catalog-storage.js";
import { object } from "./pi-records.js";
import { CommandError } from "./thread-commands.js";

const exec = promisify(execFile);
const unavailable = (message: string) => new CommandError("resource_unavailable", message);
const options = { timeout: 120_000, maxBuffer: 1024 * 1024 };
const network = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "ssh:https:http:git" };

async function directory(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return false;
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw unavailable("Invalid managed repository directory");
  return true;
}

async function ensure(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!await directory(path)) throw unavailable("Managed repository directory disappeared");
}

async function taskReceipt(path: string): Promise<{ id: string; user: boolean } | undefined> {
  const value = await privateJson(path, 256).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (value === undefined) return;
  if (!object(value) || typeof value.id !== "string" || !UUID.test(value.id) || typeof value.user !== "boolean") {
    throw unavailable("Invalid managed checkout identity");
  }
  return { id: value.id, user: value.user };
}

/** One private object store per project and remote. Only task worktrees are edited.
 * Serialize preparation per clone, independently of the host's thread admission queue. */
export class ProjectRepositories {
  private readonly preparing = new Map<string, Promise<string>>();
  constructor(private readonly root: string) {}

  async storage(projectId: string): Promise<number> {
    const path = join(this.root, projectId);
    if (!await directory(this.root) || !await directory(path)) return 0;
    const { stdout } = await exec("du", ["-sk", path], options);
    const bytes = Number(stdout.split(/\s+/, 1)[0]) * 1024;
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw unavailable("Cannot measure managed repository storage");
    return bytes;
  }

  /** An unattached checkout made by project.checkout supplies the ID for its eventual host.create. */
  async userTaskId(projectId: string, cwd: string): Promise<string | undefined> {
    const tree = await realpath(cwd);
    const storage = join(await realpath(dirname(this.root)), basename(this.root));
    const [project, hash, name, ...rest] = relative(storage, tree).split("/");
    if (project !== projectId || !hash || !/^[0-9a-f]{64}$/.test(hash) || !name || rest.length
      || !isNamedThreadBranch(`refs/heads/${name}`)) return;
    const task = await taskReceipt(`${tree}.json`);
    if (task?.user && gitDirectories(tree).common === join(dirname(tree), "clone", ".git")) return task.id;
  }

  checkout(projectId: string, remote: string, task?: string, check = false, name?: string): Promise<string> {
    const project = join(this.root, projectId);
    const path = join(project, createHash("sha256").update(remote).digest("hex"));
    const prepare = async () => {
      await ensure(this.root);
      await ensure(project);
      await ensure(path);
      return this.prepare(await realpath(path), remote, task ?? randomUUID(), check, name ?? "", task === undefined);
    };
    const current = this.preparing.get(path);
    const next = (current ? current.then(prepare, prepare) : prepare()).catch((error: unknown) => {
      if (error instanceof CommandError) throw error;
      // Git errors can contain credentials supplied by the host's URL rewrites.
      throw unavailable("Could not prepare the managed checkout. Check disk space and Git sandbox availability on this host.");
    });
    this.preparing.set(path, next);
    return next.finally(() => { if (this.preparing.get(path) === next) this.preparing.delete(path); });
  }

  private async prepare(path: string, remote: string, id: string, check: boolean, name: string, user: boolean): Promise<string> {
    const root = join(path, "clone");
    const fresh = !await directory(root);
    if (fresh) {
      const tmp = await mkdtemp(join(path, ".clone-"));
      try {
        await exec("git", [...HOOKS_OFF, "clone", "--no-checkout", "--origin", "origin", "--", remote, tmp],
          { ...options, cwd: path, env: network });
        await rename(tmp, root);
      } catch {
        await rm(tmp, { force: true, recursive: true });
        throw unavailable("Could not clone the repository. Check the remote and Git access on this host.");
      }
    }
    const origin = await gitAsync(["config", "--local", "--get-all", "remote.origin.url"], { root });
    if (origin.status || origin.stdout.toString() !== remote + "\n") throw unavailable("The managed clone's origin has changed");
    // Checks already create their own worktree at the published commit.
    if (check) return root;
    const branch = threadBranchName(name, id), tree = join(path, branch), receipt = `${tree}.json`;
    // Keep using an existing checkout when a start from an older service is retried.
    const legacy = join(path, id);
    if (await directory(legacy)) {
      if (gitDirectories(legacy).common !== join(root, ".git")) throw unavailable("Invalid managed task checkout");
      return legacy;
    }
    const saved = await taskReceipt(receipt);
    // Left by an interrupted attempt. Anything that is not empty stays.
    if (saved) await rmdir(tree).catch(() => {});
    if (saved && saved.id !== id) throw unavailable("Managed checkout name is already in use");
    if (await directory(tree)) {
      // Retrying a stored start after a restart must never reset an existing worktree.
      if (!saved || gitDirectories(tree).common !== join(root, ".git")) throw unavailable("Invalid managed task checkout");
      return tree;
    }
    if (!fresh) {
      try {
        await exec("git", [...HOOKS_OFF, "fetch", "--no-recurse-submodules", "--prune", "origin", "HEAD", "+refs/heads/*:refs/remotes/origin/*"],
          { ...options, cwd: root, env: { ...network, ...assertOwnSettings(root) } });
      } catch { throw unavailable("Could not refresh the managed clone. Check Git access on this host."); }
    }
    const start = fresh ? "HEAD" : "FETCH_HEAD";
    const commit = await gitAsync(["rev-parse", "--verify", `${start}^{commit}`], { root });
    if (commit.status) throw unavailable("The repository needs a default branch with at least one commit");
    // Do not track the default branch: workspace integration commits only to the local task branch.
    if (!saved) await replacePrivateJson(receipt, { id, user }, 256);
    await mkdir(tree, { mode: 0o700 });
    // Only an earlier attempt for this ID can have made the branch already.
    const exists = saved && !(await gitAsync(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { root })).status;
    const added = await gitAsync(["worktree", "add", "--no-checkout", ...exists ? [tree, branch] : ["--no-track", "-b", branch, tree, commit.stdout.toString().trim()]],
      { root, may: ["refs", "worktrees"], writes: [tree] }, options);
    if (added.status) {
      await rmdir(tree).catch(() => { /* Never remove a worktree that may already be registered. */ });
      throw unavailable("Could not create the managed task branch");
    }
    try {
      const reset = await gitAsync([...HOOKS_OFF, "read-tree", "--reset", "-u", "--no-recurse-submodules", "HEAD"],
        { root: tree, may: ["files", "index", "store"] }, options);
      if (reset.status) throw unavailable("Could not check out the task files. Check Git filters on this host.");
    } catch (error) {
      await removeWorktreeAsync(root, tree, options);
      throw error;
    }
    return tree;
  }
}
