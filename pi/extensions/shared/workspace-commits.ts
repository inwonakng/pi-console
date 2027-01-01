import { execFile, spawn } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, fchmodSync, fstatSync, fsyncSync, futimesSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { basename, join } from "node:path";
import { isGitHubRemote } from "./github.mjs";
import { readExtensionSettings } from "./read-extension-settings.mjs";
import { getAccessMode } from "./access-state";
import { assertNotMadeByBash } from "./bash-exposure";
import { assertOwnSettings, gitDirectories, gitSync, stateDirectory, type GitPolicy } from "./git-sandbox.mjs";

/** The process that made an index lock, and the file's identity. */
export type IndexLock = { pid: number; device: number; inode: number };
type BranchIndexUpdate = {
  oid: string;
  parent: string;
  branch: string;
  indexBefore: string;
  indexAfter: string;
  preparedIndex: string;
  publicationLock?: IndexLock;
};

export type WorkspaceUndo = BranchIndexUpdate & {
  reason: string;
  files: string[];
  status: "prepared" | "completed";
};
export type WorkspaceUndoPreview = { head: string; branch: string; index: string; files: string[] };

/** Persisted before any destination mutation; also identifies an interrupted publication. */
export type WorkspaceCommit = BranchIndexUpdate & {
  beforeTree: string;
  afterTree: string;
  sourceTree: string;
  message: string;
  status: "prepared" | "published" | "undone";
  undo?: WorkspaceUndo;
  push?: { status: "pushed" | "skipped" | "failed"; message: string };
};

export type GitCall = Omit<GitPolicy, "root"> & { index?: string; input?: Buffer; env?: NodeJS.ProcessEnv };
/** `may` and `writes` state what the call may write. The default is nothing. A stated `index` is Git's index, in a directory from `writes`. */
export function git(root: string, args: string[], { index, input, env = process.env, may, writes }: GitCall = {}): Buffer {
  // A diff here is always data for the next step, never what a configured command makes of it.
  const plain = args[0] === "diff" ? ["diff", "--no-ext-diff", "--no-textconv", ...args.slice(1)] : args;
  const result = gitSync(plain, { root, may, writes }, {
    env: { ...env, ...(index ? { GIT_INDEX_FILE: index } : {}) }, input, direct: getAccessMode() === "full",
    ...(process.env.UBIPI_SERVICE === "1" ? { timeout: 10000, killSignal: "SIGKILL" } : {}),
  });
  if (result.status !== 0) throw new Error(result.stderr.toString().trim() || `git ${args[0]} failed`);
  return result.stdout;
}
export const text = (root: string, args: string[], call?: GitCall) => git(root, args, call).toString("utf8").trim();
const indexFingerprint = (path: string): string => existsSync(path)
  ? createHash("sha256").update(readFileSync(path)).digest("hex") : "missing";
/** Git compares contents only for files as new as the index itself, so an index with a later time hides edits that keep a
 * file's size. Give a copy the time of the index it came from, in whole seconds: an earlier time only means more comparing. */
function setIndexTime(copy: number, original: number): void {
  const time = Number(fstatSync(original, { bigint: true }).mtimeNs / 1_000_000_000n);
  futimesSync(copy, time, time);
}
/** The open file keeps contents and time together when Git replaces the index meanwhile. */
export function copyIndex(from: string, to: string): void {
  const source = openSync(from, "r");
  try {
    const target = openSync(to, "w", fstatSync(source).mode & 0o777);
    try {
      writeFileSync(target, readFileSync(source));
      setIndexTime(target, source);
    } finally { closeSync(target); }
  } finally { closeSync(source); }
}
const indexPath = (root: string) => text(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);

const lockIdentity = (fd: number): IndexLock => { const stat = fstatSync(fd); return { pid: process.pid, device: stat.dev, inode: stat.ino }; };
function ownsLock(lock: string, owner: IndexLock | undefined): boolean {
  try {
    const stat = lstatSync(lock);
    return !!owner && !stat.isSymbolicLink() && stat.dev === owner.device && stat.ino === owner.inode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
/** Only reclaim a lock whose exact file identity was recorded and whose owning process demonstrably exited. Unknown Git locks stay put. */
function reclaimLock(lock: string, owner: IndexLock | undefined): void {
  if (!ownsLock(lock, owner)) return;
  let exited = false;
  try { process.kill(owner!.pid, 0); }
  catch (error) { exited = (error as NodeJS.ErrnoException).code === "ESRCH"; }
  if (exited && ownsLock(lock, owner)) rmSync(lock);
}
export const reclaimIndexLock = (root: string, owner: IndexLock): void => reclaimLock(indexPath(root) + ".lock", owner);

export function commitDestination(root: string): { head: string; branch: string } {
  const head = text(root, ["rev-parse", "HEAD"]);
  const branch = text(root, ["symbolic-ref", "HEAD"]);
  if (!branch.startsWith("refs/heads/")) throw new Error("Automatic commits require a checked-out local branch.");
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
    if (existsSync(text(root, ["rev-parse", "--path-format=absolute", "--git-path", marker]))) {
      throw new Error("Finish the existing Git merge/rebase/cherry-pick/revert before committing a workspace.");
    }
  }
  return { head, branch };
}

export function upstream(root: string, branch = `refs/heads/${text(root, ["branch", "--show-current"])}`) {
  if (branch === "refs/heads/" || !branch.startsWith("refs/heads/")) return;
  const [tracking, remote, ref] = text(root, ["for-each-ref", "--count=1",
    "--format=%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)", branch]).split("\0");
  if (!remote || remote === "." || !tracking?.startsWith("refs/remotes/") || !ref?.startsWith("refs/heads/")) return;
  return { branch, tracking, remote, ref, label: `${remote}/${ref.slice("refs/heads/".length)}` };
}

const execGit = promisify(execFile);
/** The environment for a command that needs the network or the user's keys. It runs outside the sandbox, so only with settings that
 * an agent cannot write. Start it without an await in between. A pre-push hook would inherit the pinned directories, and a repository
 * that its tests create would then be the user's own, so a push that runs one goes without. There, a redirect added to the Git
 * directory between this check and the end of the push can still give a process that Git starts other settings. */
export function trustedEnvironment(root: string, args: string[]): NodeJS.ProcessEnv {
  const pinned = assertOwnSettings(root);
  assertNotMadeByBash(root, pinned.GIT_COMMON_DIR);
  const env = { ...process.env, ...pinned };
  const hook = args[0] === "push" && !args.includes("--no-verify")
    && (existsSync(text(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"], { env })) || text(root, ["config", "--list"], { env }).split("\n").some((line) => /^hook\..*\.event=pre-push$/.test(line)));
  return hook ? process.env : env;
}

export async function remoteGit(root: string, args: string[], signal?: AbortSignal): Promise<string> {
  const env = trustedEnvironment(root, args);
  try {
    const { stdout } = await execGit("git", ["-C", root, ...args], {
      env: { ...env, GIT_TERMINAL_PROMPT: "0" }, signal, timeout: 30_000, maxBuffer: 128 * 1024 * 1024,
    });
    return stdout.trim();
  } catch {
    signal?.throwIfAborted();
    // Remote diagnostics can contain credentials embedded in URLs.
    throw new Error(`git ${args[0]} failed. Check connectivity, Git credentials and upstream permissions.`);
  }
}

/** Like remoteGit, for work that nobody waits for. It neither keeps this process alive nor outlives it: Git and its
 * transport have their own process group, which ends with this process. */
export function backgroundGit(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = trustedEnvironment(root, args);
    const child = spawn("git", ["-C", root, ...args], { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
    // SIGTERM lets Git remove its lock files.
    const stop = () => { try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* Already ended. */ } };
    const timer = setTimeout(stop, 30_000).unref();
    process.once("exit", stop);
    child.unref();
    (child.stdout as Socket).unref();
    const output: Buffer[] = [];
    child.stdout.on("data", (data: Buffer) => output.push(data));
    const finish = (code?: number | null) => {
      clearTimeout(timer);
      process.off("exit", stop);
      if (code === 0) resolve(Buffer.concat(output).toString("utf8").trim());
      else reject(new Error(`git ${args[0]} failed.`));
    };
    child.once("error", () => finish());
    child.once("close", finish);
  });
}

export async function fastForwardUpstream(root: string, signal?: AbortSignal): Promise<void> {
  const target = upstream(root);
  if (!target) return;
  const { head } = commitDestination(root);
  await remoteGit(root, ["fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head",
    "--refmap=", "--", target.remote, `${target.ref}:${target.tracking}`], signal);
  signal?.throwIfAborted();
  if (commitDestination(root).head !== head || !isDeepStrictEqual(upstream(root), target)) {
    throw new Error("Checkout or upstream changed during fetch.");
  }
  const tip = text(root, ["rev-parse", "--verify", target.tracking]);
  if (tip === head) return;
  fastForward(root, target.branch, head, tip);
}

/** `git merge --ff-only` in two parts. Its filters and hooks work on a Git directory made for this merge, as in a linked worktree,
 * so that the real one, with its HEAD, index and redirects, is never writable while they run.
 * `locked` can record the lock before any file changes. To finish an interrupted one, `resume.entries` has the index entries that
 * match the affected files, for `update-index --index-info`, and `resume.complete` says that no file is left to write. */
export function fastForward(root: string, branch: string, head: string, tip: string,
  { locked: record, resume }: { locked?: (lock: IndexLock) => void; resume?: { entries: string; complete: boolean } } = {}): void {
  const { own, common } = gitDirectories(root), index = join(own, "index"), lock = index + ".lock";
  let fd: number;
  try { fd = openSync(lock, "wx", 0o600); }
  catch (error) { throw new Error(`Could not lock the Git index at ${lock}. Another Git process may be running in this repository.`, { cause: error }); }
  let directory: string | undefined, locked = true;
  try {
    const current = commitDestination(root);
    if (current.head !== head || current.branch !== branch) throw new Error("Checkout branch or HEAD changed before the fast-forward.");
    record?.(lockIdentity(fd));
    git(root, ["update-ref", "ORIG_HEAD", head], { may: ["refs"] });
    directory = mkdtempSync(join(stateDirectory(), "fast-forward-"));
    writeFileSync(join(directory, "HEAD"), `${head}\n`);
    writeFileSync(join(directory, "commondir"), `${common}\n`);
    const merged = join(directory, "index");
    if (existsSync(index)) copyIndex(index, merged);
    // What Git keeps for each worktree beside the index.
    mkdirSync(join(directory, "info"));
    for (const name of ["config.worktree", "info/sparse-checkout", ...readdirSync(own).filter((name) => name.startsWith("sharedindex."))]) {
      if (existsSync(join(own, name))) copyFileSync(join(own, name), join(directory, name));
    }
    const env = { ...process.env, GIT_DIR: directory, GIT_COMMON_DIR: common, GIT_WORK_TREE: root };
    if (resume) git(root, ["-c", "core.splitIndex=false", "update-index", "-z", "--index-info"], { input: Buffer.from(resume.entries), may: ["store"], writes: [directory], env });
    // Git looks these up by branch, and HEAD names none here.
    const options = git(root, ["config", "--default", "", "--get", `branch.${branch.slice("refs/heads/".length)}.mergeOptions`]).toString("utf8").replace(/\n$/, "");
    // With every file in place only a hook was still running. Running it again could end the same way.
    if (!resume?.complete) git(root, ["--no-replace-objects", "-c", "core.splitIndex=false", ...(options ? ["-c", `branch.HEAD.mergeOptions=${options}`] : []), "merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", tip],
      { may: ["files", "store"], writes: [directory], env });
    // A filter could have put something else there: a link, or a pipe that nobody writes to.
    const result = openSync(merged, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(result).isFile()) throw new Error("The merge left no index.");
      if (existsSync(index)) fchmodSync(fd, statSync(index).mode & 0o777);
      writeFileSync(fd, readFileSync(result));
      setIndexTime(fd, result);
    } finally { closeSync(result); }
    fsyncSync(fd);
    // Git's order. If the branch cannot move, the index still matches the files, and the next attempt can finish.
    renameSync(lock, index);
    locked = false;
    git(root, ["update-ref", "-m", `merge ${tip}: Fast-forward`, branch, tip, head], { may: ["refs"] });
  } finally {
    closeSync(fd);
    if (locked) rmSync(lock, { force: true });
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

export async function listRemoteHeads(root: string, remote: string, pattern: string, signal?: AbortSignal, run = remoteGit) {
  const lines = (await run(root, ["ls-remote", "--symref", "--", remote, "HEAD", pattern], signal)).split("\n").map((line) => line.split("\t"));
  const target = lines.find(([value, ref]) => ref === "HEAD" && value!.startsWith("ref: "))?.[0]!.slice("ref: ".length);
  return { heads: new Map(lines.flatMap(([oid, ref]) => ref?.startsWith("refs/heads/") ? [[ref, oid!] as const] : [])), ...(target ? { target } : {}) };
}

export type PushPlan = { skip: string } | {
  target: NonNullable<ReturnType<typeof upstream>>;
  parent: string; tip: string; url: string; ahead: number;
};

/** Only the destination of the reviewed branch is eligible, never push.default or a push mirror. */
export function previewPush(root: string, commit?: WorkspaceCommit): PushPlan {
  try {
    const target = upstream(root);
    if (!target) return { skip: "No remote upstream configured." };
    const { branch, head } = commitDestination(root);
    const parent = commit?.parent ?? head;
    if (target.branch !== branch || (commit && (commit.branch !== branch || ![parent, commit.oid].includes(head)))) {
      return { skip: "Destination branch or HEAD changed." };
    }
    const url = text(root, ["remote", "get-url", "--", target.remote]);
    if (!url || url.includes("\n") || text(root, ["remote", "get-url", "--push", "--all", "--", target.remote]) !== url
      || text(root, ["config", "--bool", "--default", "false", "--get", `remote.${target.remote}.mirror`]) !== "false") {
      return { skip: "Push must target a single, non-mirrored upstream URL." };
    }
    const tip = text(root, ["rev-parse", "--verify", target.tracking]);
    const [behind, ahead] = text(root, ["rev-list", "--left-right", "--count", `${tip}...${parent}`]).split(/\s+/).map(Number);
    if (behind !== 0 || !Number.isSafeInteger(ahead)) return { skip: `Cannot verify a fast-forward to ${target.label}.` };
    return { target, parent, tip, url, ahead };
  } catch {
    return { skip: "Could not verify the upstream and outgoing commits." };
  }
}

export function directGitHubDelivery(): boolean {
  return readExtensionSettings().workspace?.["github-delivery"] === "direct";
}

async function requiresPullRequests(url: string, signal?: AbortSignal): Promise<boolean> {
  return !directGitHubDelivery() && await isGitHubRemote(url, signal);
}

/** Local integration must work offline. The cached HEAD is only a hint for the menu, never permission to push. */
export async function previewDirectPush(root: string, plan: Exclude<PushPlan, { skip: string }>, signal?: AbortSignal): Promise<boolean> {
  if (!await requiresPullRequests(plan.url, signal)) return true;
  const { remote, tracking } = plan.target;
  return text(root, ["for-each-ref", "--format=%(symref)", `refs/remotes/${remote}/HEAD`]) !== tracking;
}

/** Check before applying the workspace so a PR can still be opened. Repeat with fresh refs at push time. */
export async function directPushBlock(root: string, plan: PushPlan, signal?: AbortSignal, live?: { target?: string }): Promise<string | undefined> {
  if ("skip" in plan || !await requiresPullRequests(plan.url, signal)) return;
  const { remote, ref, label } = plan.target;
  const { target } = live ?? await listRemoteHeads(root, remote, ref, signal).catch(() => {
    signal?.throwIfAborted();
    return { target: undefined };
  });
  if (!target?.startsWith("refs/heads/")) return "Cannot verify the GitHub default branch. Direct push refused.";
  if (target === ref) return `GitHub default branch ${label} requires a pull request. Use workspace open_pr, then merge_pr.`;
}

export async function pushIntegration(root: string, commit: WorkspaceCommit, plan: PushPlan, signal?: AbortSignal): Promise<NonNullable<WorkspaceCommit["push"]>> {
  if ("skip" in plan) return { status: "skipped", message: `Push skipped: ${plan.skip}` };
  const { target } = plan;
  try { trustedEnvironment(root, ["push"]); }
  catch (error) { return { status: "failed", message: `Push to ${target.label} was not started. Local commit retained. ${(error as Error).message}` }; }
  try {
    const matchesReview = () => commitDestination(root).head === commit.oid && isDeepStrictEqual(previewPush(root, commit), plan);
    const changed = { status: "skipped" as const, message: `Push skipped: branch or upstream changed. Check ${target.label} before pushing.` };
    if (!matchesReview()) return changed;
    // A stale tracking ref must not silently authorize publishing older commits.
    const live = await listRemoteHeads(root, target.remote, target.ref, signal);
    const block = await directPushBlock(root, plan, signal, live);
    if (block) return { status: "skipped", message: `Push skipped: ${block}` };
    if (live.heads.get(target.ref) !== plan.tip || !matchesReview()) return changed;
    await remoteGit(root, ["push", "--no-follow-tags", "--recurse-submodules=no", "--", target.remote, `${commit.oid}:${target.ref}`], signal);
    return { status: "pushed", message: `Pushed to ${target.label}.` };
  } catch {
    return { status: "failed", message: `Push to ${target.label} failed or was interrupted. Local commit retained; check the remote before retrying.` };
  }
}

export function validateCommitMessage(message: string): string {
  if (!message.trim() || message.includes("\0") || Buffer.byteLength(message) > 16 * 1024) {
    throw new Error("A commit message describing the change and its reason is required (maximum 16 KiB, no NUL bytes).");
  }
  return message.trim();
}

/** Build the task-only commit and replacement index without staging the user's other edits. */
export function prepareWorkspaceCommit(input: {
  root: string; artifactDir: string; workspaceId: string; sessionFile?: string;
  beforeTree: string; afterTree: string; sourceTree: string; patch: Buffer; message: string;
  expectedHead: string; expectedBranch?: string; expectedIndex: string; reverts?: string;
}): WorkspaceCommit {
  const { root } = input;
  const destination = commitDestination(root);
  if (destination.head !== input.expectedHead || destination.branch !== input.expectedBranch) {
    throw new Error("Destination branch or HEAD changed while integration was prepared; retry integration.");
  }
  const realIndex = indexPath(root);
  const indexBefore = input.expectedIndex;
  const checkIndex = () => {
    if (indexFingerprint(realIndex) !== indexBefore) throw new Error("Destination index changed while preparing its commit; retry integration.");
  };
  checkIndex();
  const affected = git(root, ["diff", "--no-renames", "--name-only", "-z", input.beforeTree, input.afterTree]).toString("utf8").split("\0").filter(Boolean);
  const dirty = new Set([
    ...git(root, ["diff", "--no-renames", "--name-only", "-z", destination.head, input.beforeTree]).toString("utf8").split("\0"),
    ...git(root, ["diff", "--cached", "--no-renames", "--name-only", "-z", destination.head]).toString("utf8").split("\0"),
  ]);
  const overlaps = affected.filter(path => dirty.has(path));
  if (overlaps.length) throw new Error(`Automatic commit would overlap existing uncommitted work. Ask the user how to separate those edits; do not stage, commit or move them automatically:\n${overlaps.join("\n")}`);
  const message = validateCommitMessage(input.message)
    + `\n\nUbipi-Workspace: ${input.workspaceId}\n`
    + (input.sessionFile ? `Ubipi-Thread: ${basename(input.sessionFile, ".jsonl")}\n` : "")
    + (input.reverts ? `Ubipi-Reverts: ${input.reverts}\n` : "");
  // Check identity before applying files. Unlike private workspace snapshots,
  // these are user-history commits and must not use a fabricated Git identity.
  git(root, ["var", "GIT_AUTHOR_IDENT"]);
  git(root, ["var", "GIT_COMMITTER_IDENT"]);
  // Git may write in this directory, and not to the saved patch beside it.
  mkdirSync(join(input.artifactDir, "commit-index"), { recursive: true });
  const directory = realpathSync(join(input.artifactDir, "commit-index"));
  const preparedIndex = join(directory, "commit.index"), commitIndex = join(directory, "commit-tree.index");
  const call = (index: string, input?: Buffer): GitCall => ({ index, input, may: ["store"], writes: [directory] });
  try {
    rmSync(commitIndex, { force: true });
    git(root, ["read-tree", destination.head], call(commitIndex));
    git(root, ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], call(commitIndex, input.patch));
    const tree = text(root, ["write-tree"], call(commitIndex));
    // Preserve unrelated staged entries from exactly the reviewed index.
    checkIndex();
    if (existsSync(realIndex)) {
      copyIndex(realIndex, preparedIndex);
      if (indexFingerprint(preparedIndex) !== indexBefore) throw new Error("Destination index changed while being copied.");
    } else git(root, ["read-tree", destination.head], call(preparedIndex));
    git(root, ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], call(preparedIndex, input.patch));
    const signing = text(root, ["config", "--bool", "--default", "false", "--get", "commit.gpgsign"]) === "true" ? ["-S"] : [];
    const args = ["commit-tree", ...signing, tree, "-p", destination.head];
    const oid = text(root, args, { input: Buffer.from(message), ...(signing.length ? { env: trustedEnvironment(root, args) } : {}) });
    git(root, ["update-ref", `refs/ubipi/workspaces/${input.workspaceId}/integration-commit`, oid], { may: ["store"] });
    checkIndex();
    return { oid, parent: destination.head, branch: destination.branch,
      beforeTree: input.beforeTree, afterTree: input.afterTree, sourceTree: input.sourceTree, indexBefore,
      indexAfter: indexFingerprint(preparedIndex), preparedIndex, message, status: "prepared" };
  } finally { rmSync(commitIndex, { force: true }); }
}

/** Inspect an undo without changing files, refs or the index. Remote refs are
 * only local evidence; confirmation must disclose that they may be stale. */
export function previewCommitUndo(root: string, commit: WorkspaceCommit): WorkspaceUndoPreview {
  const destination = commitDestination(root), undo = commit.undo;
  if (commit.status !== "published" || undo?.status === "completed") throw new Error("Undo requires a committed integration that has not already been undone.");
  if (destination.branch !== commit.branch || (destination.head !== commit.oid && !(undo && destination.head === commit.parent))) {
    throw new Error("Undo requires the recorded integration at the tip of its checked-out branch; later commits will not be removed.");
  }
  const parents = text(root, ["rev-list", "--parents", "-n", "1", commit.oid]).split(" ");
  if (parents.length !== 2 || parents[1] !== commit.parent) throw new Error("Integration commit does not match its recorded parent.");
  if (commit.push?.status === "pushed") throw new Error("Undo refused: this integration was pushed.");
  const remotes = text(root, ["for-each-ref", `--contains=${commit.oid}`, "--format=%(refname)", "refs/remotes/"]);
  if (remotes) throw new Error(`Undo refused: the commit is reachable from known remote-tracking refs:\n${remotes}`);
  const index = indexFingerprint(indexPath(root));
  const files = undo?.files ?? git(root, ["diff", "--no-renames", "--name-only", "-z", commit.parent, commit.oid]).toString("utf8").split("\0").filter(Boolean);
  if (undo) {
    if (![undo.indexBefore, undo.indexAfter].includes(index)) throw new Error("Interrupted undo cannot resume: the index changed. Preserve the newer staging before recovery.");
  } else {
    if (git(root, ["ls-files", "--unmerged", "-z"]).length) throw new Error("Resolve index conflicts before undoing a commit.");
    const staged = new Set(git(root, ["diff", "--cached", "--no-renames", "--name-only", "-z", commit.oid]).toString("utf8").split("\0"));
    const overlaps = files.filter(path => staged.has(path));
    if (overlaps.length) throw new Error(`Undo would overlap staged changes; separate those edits first:\n${overlaps.join("\n")}`);
  }
  return { head: destination.head, branch: destination.branch, index, files };
}

/** Build a replacement index by reversing only the commit's entries. Working
 * files are never touched; unrelated staging is copied from the reviewed index. */
export function prepareCommitUndo(root: string, commit: WorkspaceCommit, artifactDir: string, reason: string,
  expected: WorkspaceUndoPreview): WorkspaceUndo {
  const check = () => {
    const current = previewCommitUndo(root, commit);
    if (current.head !== expected.head || current.branch !== expected.branch || current.index !== expected.index) {
      throw new Error("Branch, HEAD or index changed after undo confirmation; review and confirm again.");
    }
  };
  check();
  if (commit.undo) return commit.undo;
  mkdirSync(join(artifactDir, "undo-index"), { recursive: true });
  const directory = realpathSync(join(artifactDir, "undo-index")), preparedIndex = join(directory, "undo.index");
  copyIndex(indexPath(root), preparedIndex);
  if (indexFingerprint(preparedIndex) !== expected.index) throw new Error("Index changed while preparing undo.");
  const patch = git(root, ["diff", "--binary", "--full-index", commit.oid, commit.parent]);
  if (patch.length) git(root, ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], { index: preparedIndex, input: patch, may: ["store"], writes: [directory] });
  check();
  return { oid: commit.parent, parent: commit.oid, branch: commit.branch,
    indexBefore: expected.index, indexAfter: indexFingerprint(preparedIndex), preparedIndex,
    reason: reason.trim(), files: expected.files, status: "prepared" };
}

/** The caller holds the workspace destination lock. Git's index lock excludes
 * cooperative Git writers while files, branch and index are published. A crash
 * can split these steps; the durable plan permits only exact-state recovery. */
export function publishWorkspaceCommit(root: string, plan: BranchIndexUpdate, persist: () => void, apply: () => void): void {
  const index = indexPath(root), lock = index + ".lock";
  const validate = () => {
    const { head, branch } = commitDestination(root);
    const hash = indexFingerprint(index);
    if (branch !== plan.branch || ![plan.parent, plan.oid].includes(head)
      || ![plan.indexBefore, plan.indexAfter].includes(hash)) {
      throw new Error("Interrupted commit cannot be resumed: destination branch, HEAD or index changed. Inspect the retained workspace and commit metadata.");
    }
    return { head, hash };
  };
  validate();
  const ownedLock = () => ownsLock(lock, plan.publicationLock);
  reclaimLock(lock, plan.publicationLock);
  let fd: number;
  try { fd = openSync(lock, "wx", 0o600); }
  catch (error) { throw new Error(`Destination Git index is locked at ${lock}. An unknown or live lock is never removed automatically; identify the process holding it before removing it and retrying.`, { cause: error }); }
  try {
    plan.publicationLock = lockIdentity(fd);
    persist();
    validate();
    apply();
    const current = validate();
    const bytes = readFileSync(plan.preparedIndex);
    if (indexFingerprint(plan.preparedIndex) !== plan.indexAfter) throw new Error("Prepared commit index changed; refusing publication.");
    writeFileSync(fd, bytes);
    const prepared = openSync(plan.preparedIndex, "r");
    try { setIndexTime(fd, prepared); } finally { closeSync(prepared); }
    fsyncSync(fd);
    if (!ownedLock()) throw new Error("Publication index lock changed ownership; inspect the recorded attempt before retrying.");
    if (current.head === plan.parent) git(root, ["update-ref", plan.branch, plan.oid, plan.parent], { may: ["refs"] });
    renameSync(lock, index);
    delete plan.publicationLock;
  } finally {
    closeSync(fd);
    if (ownedLock()) rmSync(lock);
  }
}
