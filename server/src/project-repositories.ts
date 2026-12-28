import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { assertOwnSettings, gitAsync, gitDirectories, HOOKS_OFF, removeWorktreeAsync } from "../../pi/extensions/shared/git-sandbox.mjs";
import { CommandError } from "./session-commands.js";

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

/** One private object store per project and remote. Only task worktrees are edited.
 * Serialize preparation per clone, independently of the host's session admission queue. */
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

  checkout(projectId: string, remote: string, task: string = randomUUID(), check = false): Promise<string> {
    const project = join(this.root, projectId);
    const path = join(project, createHash("sha256").update(remote).digest("hex"));
    const prepare = async () => {
      await ensure(this.root);
      await ensure(project);
      await ensure(path);
      return this.prepare(await realpath(path), remote, task, check);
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

  private async prepare(path: string, remote: string, task: string, check: boolean): Promise<string> {
    const root = join(path, "clone"), tree = join(path, task);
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
    if (await directory(tree)) {
      // Retrying a stored start after a restart must never reset an existing worktree.
      if (gitDirectories(tree).common !== join(root, ".git")) throw unavailable("Invalid managed task checkout");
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
    await mkdir(tree, { mode: 0o700 });
    const added = await gitAsync(["worktree", "add", "--no-checkout", "--no-track", "-b", `task/${task}`, tree, commit.stdout.toString().trim()],
      { root, may: ["refs", "worktrees"], writes: [tree] }, options);
    if (added.status) throw unavailable("Could not create the managed task branch");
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
