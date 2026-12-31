import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { gitAsync, HOOKS_OFF, stateDirectory } from "../../pi/extensions/shared/git-sandbox.mjs";
import { object } from "./pi-records.js";

type Worktree = { path: string; baseline?: string; shared: string[] };

const commit = (value: unknown): value is string => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/** Whether the threads' checkout and workspaces hold work that is on no remote. Read only: stopping does not save, reset or
 * discard a checkout. A failed inspection counts as a risk. `cleanup`: a workspace exists that retention can remove later. */
export async function stopWorktrees(root: string, cwd: string, threadIds: Set<string>): Promise<{ risk?: string; cleanup: boolean }> {
  let cleanup = false;
  try {
    const records = join(root, "workspaces", "records");
    const names = await readdir(records).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
    const worktrees: Worktree[] = await exists(join(cwd, ".git")) ? [{ path: cwd, shared: [] }] : [];
    const published: string[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const workspace: unknown = JSON.parse(await readFile(join(records, name), "utf8"));
      // Managed session files are named after their thread.
      if (!object(workspace) || ![workspace.sourceSessionFile, workspace.targetSessionFile].some((file) => typeof file === "string" && threadIds.has(basename(file, ".jsonl")))) continue;
      const branch = workspace.threadBranch;
      if (object(branch) && !branch.closed && object(branch.published) && commit(branch.published.commit)) published.push(branch.published.commit);
      const path = join(root, "workspaces", "trees", name.slice(0, -5));
      if (!await exists(path)) continue;
      cleanup = true;
      if (!commit(workspace.baselineCommit)) return { cleanup, risk: "could not verify managed worktree metadata" };
      const shared = Array.isArray(workspace.sharedPaths) ? workspace.sharedPaths.filter((item) => typeof item === "string") : [];
      worktrees.push({ path, baseline: workspace.baselineCommit, shared });
    }
    for (const worktree of worktrees) {
      const risk = await unpublished(worktree, published);
      if (risk) return { cleanup, risk };
    }
    return { cleanup };
  } catch {
    return { cleanup: true, risk: "could not verify worktree changes" };
  }
}

async function unpublished({ path, baseline, shared }: Worktree, published: string[]): Promise<string | undefined> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (args: string[], index?: string) => gitAsync(["--no-optional-locks", "--no-replace-objects", ...HOOKS_OFF, ...args], { root: path, writes: index ? [index] : [] },
    { maxBuffer: 4 * 1024 * 1024, timeout: 5000, env: index ? { ...env, GIT_INDEX_FILE: join(index, "index") } : env });
  const run = async (args: string[], index?: string) => {
    const { status, stdout } = await git(args, index);
    if (status !== 0) throw new Error(`git ${args[0]} failed`);
    return stdout.toString();
  };
  // Links to the checkout's package stores are not the thread's work, and directory ignore rules do not match them.
  const status = ["status", "--porcelain", "--no-renames", "--untracked-files=normal", "--ignore-submodules=none", "--", ".", ...shared.map((item) => `:(exclude,literal)${item}`)];
  // The thread can have published from another repository too.
  const here: string[] = [];
  for (const oid of new Set(published)) if ((await git(["cat-file", "-e", `${oid}^{commit}`])).status === 0) here.push(oid);
  const changed = !!await run(status);
  if (!changed && !await run(["rev-list", "--max-count=1", "HEAD", "--not", ...baseline ? [baseline] : [], ...here, "--remotes"])) return;
  // Publishing leaves a workspace's edits uncommitted, so compare the files themselves with what was published.
  for (const oid of here) {
    const index = await mkdtemp(join(stateDirectory(), "stop-"));
    try {
      await run(["read-tree", oid], index);
      // The second column compares the files with this index; the first only compares the index with HEAD.
      if (!(await run(status, index)).split("\n").some((line) => line && line[1] !== " ")) return;
    } finally { await rm(index, { recursive: true, force: true }); }
  }
  return changed ? "worktree has local changes that are not published" : "worktree has commits not known to be published";
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
}
