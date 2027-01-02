import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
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

// Read only committed, regular files. No checkout scripts, symlinks or untracked files.
export async function repositoryContext(root: string, signal: AbortSignal): Promise<string> {
  const read = async (args: string[]) => {
    const result = await gitAsync(args, { root }, { maxBuffer: 1024 * 1024, timeout: 5000, signal,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } });
    if (result.status !== 0) throw unavailable("Cannot read committed repository metadata");
    return result.stdout.toString("utf8");
  };
  const tree = (await read(["ls-tree", "-z", "HEAD"])).split("\0").filter(Boolean);
  let context = "Top level: " + tree.map(line => line.slice(line.indexOf("\t") + 1)).join(", ").slice(0, 2000);
  for (const [file, limit] of [["AGENTS.md", 4000], ["package.json", 3000], ["README.md", 14000]] as const) {
    const entry = tree.find(line => line.endsWith("\t" + file));
    const hash = entry?.match(/^100(?:644|755) blob ([0-9a-f]+)\t/)?.[1];
    if (hash) context += "\n" + file + ":\n" + (await read(["cat-file", "blob", hash])).slice(0, limit);
  }
  return context;
}

async function directory(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return false;
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw unavailable("Invalid managed repository directory");
  return true;
}

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return false;
});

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
  private readonly remotes = new Map<string, string | undefined>();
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

  private path(projectId: string, remote: string): string {
    return join(this.root, projectId, createHash("sha256").update(remote).digest("hex"));
  }

  /** The repository of a path inside a managed clone or checkout. Read once per clone: its origin never changes. */
  remoteOf(path: string): string | undefined {
    const [project, hash] = relative(this.root, path).split("/");
    if (!project || !hash || !/^[0-9a-f]{64}$/.test(hash)) return;
    const directory = join(this.root, project, hash);
    if (!this.remotes.has(directory)) {
      let remote: string | undefined;
      try { remote = execFileSync("git", ["config", "--file", join(directory, "clone", ".git", "config"), "--get", "remote.origin.url"], { encoding: "utf8", stdio: "pipe", timeout: 5000 }).trimEnd(); }
      catch { /* Only used for display. */ }
      this.remotes.set(directory, remote);
    }
    return this.remotes.get(directory);
  }

  /** A finished checkout that was made for this thread. */
  private async existing(path: string, id: string): Promise<string | undefined> {
    const tree = join(path, await this.branchOf(path, id) ?? id);
    if (!await directory(tree) || !await exists(join(tree, ".git"))) return;
    const { common, own } = gitDirectories(tree);
    if (common === join(path, "clone", ".git") && await exists(join(own, "index"))) return tree;
  }

  /** The directory and branch of this thread, whatever the thread was named when they were made. */
  private async branchOf(path: string, id: string): Promise<string | undefined> {
    const suffix = `-${id.slice(-8)}.json`;
    for (const entry of await readdir(path)) {
      if (entry.endsWith(suffix) && (await taskReceipt(join(path, entry)))?.id === id) return entry.slice(0, -".json".length);
    }
  }

  /** `previous`: earlier sessions of the thread, newest first. Their checkout is used if the thread has none of its own. */
  checkout(projectId: string, remote: string, task?: string, check = false, name?: string, previous: string[] = []): Promise<string> {
    const project = join(this.root, projectId);
    const path = this.path(projectId, remote);
    const prepare = async () => {
      await ensure(this.root);
      await ensure(project);
      await ensure(path);
      return this.prepare(await realpath(path), remote, task ?? randomUUID(), check, name ?? "", task === undefined, previous);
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

  private async prepare(path: string, remote: string, id: string, check: boolean, name: string, user: boolean, previous: string[]): Promise<string> {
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
    const made = await this.branchOf(path, id), branch = made ?? threadBranchName(name, id), tree = join(path, branch), receipt = `${tree}.json`;
    // Keep using an existing checkout when a start from an older service is retried.
    const legacy = join(path, id);
    if (await directory(legacy)) {
      if (gitDirectories(legacy).common !== join(root, ".git")) throw unavailable("Invalid managed task checkout");
      return legacy;
    }
    if (!made) for (const earlier of previous) {
      const found = await this.existing(path, earlier);
      if (found) return found;
    }
    const saved = await taskReceipt(receipt);
    // Left by an interrupted attempt. Anything that is not empty stays.
    if (saved) await rmdir(tree).catch(() => {});
    if (saved && saved.id !== id) throw unavailable("Managed checkout name is already in use");
    if (await directory(tree)) {
      // Retrying a stored start after a restart must never reset an existing worktree.
      if (!saved || gitDirectories(tree).common !== join(root, ".git")) throw unavailable("Invalid managed task checkout");
      // Without an index, a crash interrupted writing the files. Calls for this clone are serialized, so a lock is left from then.
      const { own } = gitDirectories(tree);
      if (!await exists(join(own, "index"))) {
        await rm(join(own, "index.lock"), { force: true });
        await this.writeFiles(tree);
      }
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
    const branchExists = saved && !(await gitAsync(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { root })).status;
    const added = await gitAsync(["worktree", "add", "--no-checkout", ...branchExists ? [tree, branch] : ["--no-track", "-b", branch, tree, commit.stdout.toString().trim()]],
      { root, may: ["refs", "worktrees"], writes: [tree] }, options);
    if (added.status) {
      await rmdir(tree).catch(() => { /* Never remove a worktree that may already be registered. */ });
      throw unavailable("Could not create the managed task branch");
    }
    try { await this.writeFiles(tree); }
    catch (error) {
      await removeWorktreeAsync(root, tree, options);
      throw error;
    }
    return tree;
  }

  private async writeFiles(tree: string): Promise<void> {
    const reset = await gitAsync([...HOOKS_OFF, "read-tree", "--reset", "-u", "--no-recurse-submodules", "HEAD"],
      { root: tree, may: ["files", "index", "store"] }, options);
    if (reset.status) throw unavailable("Could not check out the task files. Check Git filters on this host.");
  }
}
