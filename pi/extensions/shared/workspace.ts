import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readlinkSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathInside as lexicalPathInside } from "./paths";
import { getAccessMode } from "./access-state";
import { getReviewMode, type ReviewVerdict } from "./review-state";
import { HOOKS_OFF, addWorktree, discardWorktree, gitAsync as runGitAsync, gitDirectories, gitSync, removeWorktree, removeWorktreeAsync, removedPath, type GitOptions, type GitOutput, type GitPolicy } from "./git-sandbox.mjs";
import { assertBashTransitionAllowed, withBashTransition } from "./bash-jobs";
import { assertRepositoryIdle, historyCleanupWorktrees as historyCleanup } from "./subagent-state";
import { commitDestination, copyIndex, prepareWorkspaceCommit, publishWorkspaceCommit, previewCommitUndo, prepareCommitUndo,
  fastForward, fastForwardUpstream, assertLocalIntegration, reclaimIndexLock, validateCommitMessage, type IndexLock, type WorkspaceCommit, type WorkspaceUndoPreview } from "./workspace-commits";
import { githubRepository, mergePullRequest, openPullRequest, viewPullRequest } from "./github.mjs";
import { commitFilter, commitMerged, commitThreadBranch, deleteThreadBranch, fetchBranches, plainMerge, pushThreadBranch,
  remoteHeads, publicationRemote, sameRepository, separateParents, threadBranchRef, threadCommitHasMessage, threadRemote, unpushedCommits,
  type BranchDeletion, type ProjectThread, type ThreadBranch, type UnpushedCommit } from "./thread-branch";
import { isNamedThreadBranch, isThreadBranchRef } from "./thread-branch-name.mjs";

export type WorkspaceKind = "task" | "child";
export type WorkspaceLifecycle =
  | "active"
  | "integration_pending"
  | "conflicted"
  | "retained"
  | "cleanup_failed"
  | "integrated"
  | "discard_pending"
  | "discarded";
export type WorkspaceIntegration = "pending" | "none" | "applied" | "conflict" | "failed";

export type WorkspaceIntegrationReview = {
  applied: boolean;
  before: string;
  after: string;
  files: { path: string; status: string; additions: number | null; deletions: number | null }[];
  ignoredFiles: string[];
};

export type WorkspaceRecord = {
  version: 1;
  id: string;
  kind: WorkspaceKind;
  label: string;
  lifecycle: WorkspaceLifecycle;
  destinationRoot: string;
  externalProject?: boolean;
  destinationCwd: string;
  relativeCwd: string;
  worktreePath: string;
  workspaceCwd: string;
  baselineCommit: string;
  baselineTree: string;
  baselineRef: string;
  resultCommit?: string;
  resultTree?: string;
  resultRef?: string;
  sourceSessionFile?: string;
  targetSessionFile?: string;
  parentWorkspaceId?: string;
  runId?: string;
  /** A child revision must finish managed cleanup before capture/application/removal. */
  managedCleanupPending?: string;
  integration: WorkspaceIntegration;
  integrationReason?: string;
  integrationReview?: WorkspaceIntegrationReview;
  integrationCommit?: WorkspaceCommit;
  integrationIgnoredChanges?: { path: string; hash: string }[];
  /** Pending, without a fingerprint, from the request for a PR review. A reviewer that fails or gives no verdict then does not count as a skipped review. */
  independentReview?: { fingerprint?: string; verdict: ReviewVerdict | "pending"; runId: string; assignmentId: string };
  /** Set once this workspace published its thread's branch. The newest one in a repository is current. */
  threadBranch?: ThreadBranch;
  /** Commits that publishing put on the private checkout's own branch, each with the workspace state it contains. Saved before the
   * branch moves. The newest one on that branch is the base for later merges, so only newer edits are added. `unfinished` until the
   * branch has moved, with the index lock that was held meanwhile. */
  publications?: { commit: string; sourceTree: string; sourceRef: string; unfinished?: { lock?: IndexLock } }[];
  /** The published commit this workspace started from. Its baseline is that commit, not a snapshot of the checkout. */
  startedFrom?: { repo: string; ref: string; commit: string };
  reverts?: { workspaceId: string; commit: string; reason: string; prepared: boolean };
  changedFiles: string[];
  includedIgnoredFiles?: { path: string; originalHash: string | null }[];
  /** Ignored package stores symlinked to the origin; never snapshotted or integrated. */
  sharedPaths?: string[];
  unpreservedFiles?: string[];
  /** The discard was not confirmed, so it must still lose nothing when the worktree is removed. */
  discardUnconfirmed?: boolean;
  resultPatchPath: string;
  applicationPatchPath: string;
  conflictPath: string;
  retained: boolean;
  createdAt: string;
  updatedAt: string;
};

type Publication = NonNullable<WorkspaceRecord["publications"]>[number];

export type WorkspaceDisplayState = {
  id?: string;
  kind?: WorkspaceKind;
  baselineTree?: string;
  name: string;
  branch?: string;
  /** The branch of the project checkout that ubipi made for this thread, also from a task workspace on top of it. */
  managedBranch?: string;
  path: string;
  cwd: string;
  directory: string;
  project: string;
  externalProject?: string;
  sessionFile?: string;
  lifecycle: WorkspaceLifecycle | "local" | "external";
  localCheckout: boolean;
  transitionPending?: boolean;
};

type Snapshot = {
  head: string;
  branch?: string;
  commit: string;
  tree: string;
  ref: string;
  indexFingerprint: string;
};

export const WORKSPACE_CONTINUATION_STATUS = "ubipi-workspace-continuation";
type WorkspaceContinuation = { sessionFile: string; phase: "pending" | "starting" };
type WorkspaceGlobalState = {
  destinationQueues: Map<string, Promise<void>>;
  pendingWorkspaceId?: string;
  continuation?: WorkspaceContinuation;
  expectedWorkspaceMissing?: string;
  transitionError?: { sessionFile: string; message: string };
};

const WORKSPACE_ROOT = resolve(
  process.env.UBIPI_WORKSPACE_ROOT
  ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "ubipi", "workspaces"),
);
// Private project checkouts, from server/src/project-repositories.ts. The service always puts both below its root.
const REPOSITORIES_DIR = join(dirname(WORKSPACE_ROOT), "repositories");
const RECORDS_DIR = join(WORKSPACE_ROOT, "records");
const TREES_DIR = join(WORKSPACE_ROOT, "trees");
const ARTIFACTS_DIR = join(WORKSPACE_ROOT, "artifacts");
const TEMP_DIR = join(WORKSPACE_ROOT, "tmp");
const LOCKS_DIR = join(WORKSPACE_ROOT, "locks");
const GLOBAL_KEY = Symbol.for("pi.agent.extensions.workspace-state");
const globalObject = globalThis as typeof globalThis & Record<symbol, WorkspaceGlobalState | undefined>;
const globalState: WorkspaceGlobalState = globalObject[GLOBAL_KEY] ??= { destinationQueues: new Map() };

function ensureDirectories(): void {
  for (const path of [RECORDS_DIR, TREES_DIR, ARTIFACTS_DIR, TEMP_DIR, LOCKS_DIR]) {
    mkdirSync(path, { recursive: true });
  }
}

function canonicalPath(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return resolve(path);
    }
    suffix.unshift(basename(current));
    current = parent;
  }
  return resolve(realpathSync.native(current), ...suffix);
}

function canonicalSessionFile(sessionFile: string | undefined): string | undefined {
  return sessionFile ? canonicalPath(sessionFile) : undefined;
}

export function sameSessionFile(left: string | undefined, right: string | undefined): boolean {
  return canonicalSessionFile(left) === canonicalSessionFile(right);
}

export function pathInside(parent: string, child: string): boolean {
  return lexicalPathInside(canonicalPath(parent), canonicalPath(child));
}

/** Keep Git from running hooks and other configured commands in a worktree with files that another host published. */
const NO_COMMANDS = [...HOOKS_OFF, "-c", "core.fsmonitor=false"];
/** Whether a directory is in a workspace that started from a thread's branch, or in a child of one, which has its files. */
function hasPublishedFiles(cwd: string): boolean {
  const [id] = relative(canonicalPath(TREES_DIR), canonicalPath(cwd)).split("/");
  let record = id && id !== ".." ? loadWorkspace(id) : undefined;
  while (record && !record.startedFrom) record = record.parentWorkspaceId ? loadWorkspace(record.parentWorkspaceId) : undefined;
  return !!record;
}
function gitArgs(cwd: string, args: string[]): string[] {
  // A diff here is always data for the next step, never what a configured command, format or replacement makes of it.
  const plain = args[0] === "diff" ? ["--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", ...args.slice(1)] : args;
  return hasPublishedFiles(cwd) ? [...NO_COMMANDS, ...plain] : plain;
}

/** What a call may write is stated with it. The default is nothing. */
type GitCall = Omit<GitPolicy, "root"> & { env?: NodeJS.ProcessEnv; input?: Buffer };
const gitOptions = (): GitOptions => ({
  direct: getAccessMode() === "full",
  // Bounded service cleanup; ordinary interactive workspace behavior is unchanged.
  ...(process.env.UBIPI_SERVICE === "1" ? { timeout: 10000, killSignal: "SIGKILL" } : {}),
});

function gitResult(cwd: string, args: string[], { may, writes, ...options }: GitCall = {}): GitOutput {
  return gitSync(gitArgs(cwd, args), { root: cwd, may, writes }, { ...options, ...gitOptions() });
}

function succeeded(cwd: string, args: string[], result: GitOutput): Buffer {
  if (result.status === 0) return result.stdout;
  const detail = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim();
  throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${detail || `exit ${result.status}`}`);
}
function gitBuffer(cwd: string, args: string[], options: GitCall = {}): Buffer {
  return succeeded(cwd, args, gitResult(cwd, args, options));
}

async function gitAsync(cwd: string, args: string[], { may, writes, ...options }: GitCall = {}): Promise<Buffer> {
  return succeeded(cwd, args, await runGitAsync(gitArgs(cwd, args), { root: cwd, may, writes }, { ...options, ...gitOptions() }));
}

function gitText(cwd: string, args: string[], options: GitCall = {}): string {
  return gitBuffer(cwd, args, options).toString("utf8").trimEnd();
}

function gitTextOrUndefined(cwd: string, args: string[]): string | undefined {
  const result = gitResult(cwd, args);
  if (result.status !== 0) {
    return undefined;
  }
  return result.stdout.toString("utf8").trim() || undefined;
}

function splitNul(output: Buffer): string[] {
  return output.toString("utf8").split("\0").filter((entry) => entry.length > 0);
}

function fingerprint(path: string): string {
  if (!existsSync(path)) {
    return "missing";
  }
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function regularFileHash(root: string, path: string): string {
  const absolute = join(root, path);
  if (!pathInside(root, absolute) || !lstatSync(absolute).isFile()) {
    throw new Error(`Expected a regular file inside ${root}: ${path}`);
  }
  const hash = createHash("sha256");
  const handle = openSync(absolute, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    let bytesRead: number;
    while ((bytesRead = readSync(handle, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    closeSync(handle);
  }
}

function optionalFileHash(root: string, path: string): string | null {
  try { return regularFileHash(root, path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function ignoredFilePaths(root: string, cwd: string, paths: string[], allowMissing = false): string[] {
  const result = new Set<string>();
  for (const path of paths) {
    if (!path || path.includes("\0") || path.startsWith("/") || resolve(cwd, path) === resolve(root)) {
      throw new Error(`Expected a relative ignored file path: ${path}`);
    }
    const absolute = resolve(cwd, path);
    if (!pathInside(root, absolute)) throw new Error(`File would escape the repository: ${path}`);
    const relativePath = relative(root, absolute);
    const hash = optionalFileHash(root, relativePath);
    if (hash === null && !allowMissing) throw new Error(`Expected a regular file inside the repository: ${path}`);
    if (gitBuffer(root, ["ls-files", "--cached", "-z", "--", relativePath]).length > 0
      || (hash !== null && gitResult(root, ["check-ignore", "-q", "--", relativePath]).status !== 0)) {
      throw new Error(`File is not ignored and untracked: ${path}`);
    }
    result.add(relativePath);
  }
  return [...result];
}

function safeRefSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._/-]+/g, "-").replace(/^[-/.]+|[-/.]+$/g, "") || randomUUID();
}

function snapshotRef(workspaceId: string, purpose: string): string {
  return `refs/ubipi/workspaces/${safeRefSegment(workspaceId)}/${safeRefSegment(purpose)}`;
}

function updateRef(cwd: string, ref: string, commit: string): void {
  gitBuffer(cwd, ["update-ref", ref, commit], { may: ["store"] });
}

function deleteRef(cwd: string, ref: string | undefined): void {
  if (!ref) {
    return;
  }
  const result = gitResult(cwd, ["update-ref", "-d", ref], { may: ["refs"] });
  if (result.status !== 0) {
    throw new Error(result.stderr.toString("utf8").trim() || `Could not delete ${ref}`);
  }
}

function rejectSparseCheckout(gitRoot: string): void {
  if (gitTextOrUndefined(gitRoot, ["config", "--bool", "core.sparseCheckout"]) === "true") {
    throw new Error("Sparse checkouts are not supported by ubipi workspaces yet.");
  }
}

function rejectUnsupportedRepositoryState(gitRoot: string): void {
  if (gitBuffer(gitRoot, ["ls-files", "-u", "-z"]).length > 0) {
    throw new Error("Cannot snapshot a repository with unresolved index conflicts.");
  }
  rejectSparseCheckout(gitRoot);
  const submoduleCheck = gitResult(gitRoot, [
    "submodule",
    "foreach",
    "--recursive",
    "--quiet",
    "test -z \"$(git status --porcelain=v1 --untracked-files=all)\"",
  ]);
  if (submoduleCheck.status !== 0) {
    throw new Error("Dirty submodule working trees are not supported by ubipi workspaces.");
  }
}

/** Symlinks match only non-directory ignore rules, so exclude shared links explicitly. Not where a rule does match:
 * Git skips those itself, and fails when an ignored path is named, even to exclude it. */
function addAllArgs(root: string, exclude: string[] = []): string[] {
  const named = exclude.filter((path) => gitResult(root, ["check-ignore", "-q", "--", path]).status !== 0);
  return ["add", "-A", "--", ".", ...named.map((path) => `:(exclude,literal)${path}`)];
}

function captureSnapshot(gitRoot: string, workspaceId: string, purpose: string, trackedTree?: string, exclude?: string[]): Snapshot {
  const input = prepareSnapshot(gitRoot, workspaceId, purpose, trackedTree);
  try {
    gitBuffer(gitRoot, addAllArgs(gitRoot, exclude), input.call);
    return finishSnapshot(gitRoot, workspaceId, purpose, input);
  } finally {
    rmSync(input.directory, { recursive: true, force: true });
  }
}

function captureWorktreeSnapshot(record: WorkspaceRecord, purpose: string): Snapshot {
  return captureSnapshot(record.worktreePath, record.id, purpose, undefined, record.sharedPaths);
}

function prepareSnapshot(gitRoot: string, workspaceId: string, purpose: string, trackedTree?: string) {
  ensureDirectories();
  rejectUnsupportedRepositoryState(gitRoot);
  const head = gitText(gitRoot, ["rev-parse", "HEAD"]).trim();
  const branch = gitTextOrUndefined(gitRoot, ["symbolic-ref", "--quiet", "HEAD"]);
  const indexPath = gitText(gitRoot, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).trim();
  // Its own directory, because Git may write there and the others hold indexes of other sessions.
  const directory = realpathSync(mkdtempSync(join(TEMP_DIR, `${safeRefSegment(workspaceId)}-${safeRefSegment(purpose)}-`))), tempIndex = join(directory, "index");
  const call: GitCall = { may: ["store"], writes: [directory], env: { ...process.env, GIT_INDEX_FILE: tempIndex } };
  try {
    if (trackedTree) {
      // Keep observing previously snapshotted files even if new ignore rules now
      // hide them from the real index. git add still checks their current bytes
      // and deletions; this is not permission to overlook destination edits.
      gitBuffer(gitRoot, ["read-tree", trackedTree], call);
    } else if (existsSync(indexPath)) {
      copyIndex(indexPath, tempIndex);
    } else {
      writeFileSync(tempIndex, Buffer.alloc(0));
      gitBuffer(gitRoot, ["read-tree", head], call);
    }
    return { head, branch, indexPath, directory, call };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function finishSnapshot(gitRoot: string, workspaceId: string, purpose: string, input: ReturnType<typeof prepareSnapshot>): Snapshot {
  const { head, branch, indexPath, call } = input;
  const tree = gitText(gitRoot, ["write-tree"], call).trim();
  const commit = commitSnapshotTree(gitRoot, tree, head, purpose);
  const ref = snapshotRef(workspaceId, purpose);
  updateRef(gitRoot, ref, commit);
  return { head, branch, commit, tree, ref, indexFingerprint: fingerprint(indexPath) };
}

function pinCommit(gitRoot: string, workspaceId: string, commit: string): Pick<Snapshot, "commit" | "tree" | "ref"> {
  const ref = snapshotRef(workspaceId, "baseline"), tree = gitText(gitRoot, ["--no-replace-objects", "rev-parse", "--verify", `${commit}^{tree}`]);
  updateRef(gitRoot, ref, commit);
  return { commit, tree, ref };
}

async function captureDiscardSnapshot(record: WorkspaceRecord, purpose: string): Promise<Snapshot> {
  const root = record.worktreePath;
  const input = prepareSnapshot(root, record.id, purpose);
  try {
    await gitAsync(root, addAllArgs(root, record.sharedPaths), input.call);
    return finishSnapshot(root, record.id, purpose, input);
  } finally {
    rmSync(input.directory, { recursive: true, force: true });
  }
}

function commitSnapshotTree(gitRoot: string, tree: string, parent: string, purpose: string): string {
  return gitText(gitRoot, ["commit-tree", tree, "-p", parent], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "ubipi Workspace",
      GIT_AUTHOR_EMAIL: "workspace@pi.local",
      GIT_COMMITTER_NAME: "ubipi Workspace",
      GIT_COMMITTER_EMAIL: "workspace@pi.local",
    },
    input: Buffer.from(`ubipi workspace ${purpose}\n`, "utf8"),
  }).trim();
}

function integrationFiles(root: string, before: string, after: string): WorkspaceIntegrationReview["files"] {
  const revisions = [before, after];
  const statuses = splitNul(gitBuffer(root, ["diff", "--no-renames", "--name-status", "-z", ...revisions]));
  const statusByPath = new Map<string, string>();
  for (let i = 0; i < statuses.length; i += 2) {
    statusByPath.set(statuses[i + 1]!, statuses[i]!);
  }
  return splitNul(gitBuffer(root, ["diff", "--no-renames", "--numstat", "-z", ...revisions])).map((entry) => {
    const [, added, deleted, path] = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry) ?? [];
    if (!path || !added || !deleted || !statusByPath.has(path)) throw new Error("Invalid integration diff statistics.");
    return {
      path,
      status: statusByPath.get(path)!,
      additions: added === "-" ? null : Number(added),
      deletions: deleted === "-" ? null : Number(deleted),
    };
  });
}

function integrationReview(record: WorkspaceRecord, destination: Snapshot, mergedTree: string): WorkspaceIntegrationReview {
  const files = integrationFiles(record.destinationRoot, destination.tree, mergedTree);
  const after = commitSnapshotTree(record.destinationRoot, mergedTree, destination.commit, "integration-after");
  // These refs deliberately outlive worktree cleanup and keep the history
  // reachable through Git garbage collection without changing a user branch.
  const attempt = randomUUID();
  updateRef(record.destinationRoot, snapshotRef(record.id, `integration-${attempt}-before`), destination.commit);
  updateRef(record.destinationRoot, snapshotRef(record.id, `integration-${attempt}-after`), after);
  return { applied: false, before: destination.commit, after, files, ignoredFiles: [] };
}

export function formatIntegrationSummary(record: WorkspaceRecord): string {
  const lines = [record.integrationReview ? formatIntegrationChanges(record.integrationReview) : ""];
  if (record.integrationCommit) {
    lines.push(`Commit (${record.integrationCommit.status}): ${record.integrationCommit.oid}`,
      record.integrationCommit.message.split("\n")[0]!);
    if (record.integrationCommit.push) lines.push(record.integrationCommit.push.message);
  }
  if (record.integrationCommit?.undo) lines.push(`Undo (${record.integrationCommit.undo.status}): ${record.integrationCommit.undo.reason}`);
  if (record.reverts) lines.push(`Reverts: ${record.reverts.commit}\nReason: ${record.reverts.reason}`);
  if (record.integrationReview?.ignoredFiles.length) lines.push("Ignored-file updates are outside the commit and cannot be undone by Git revert.");
  return lines.filter(Boolean).join("\n\n");
}

function formatIntegrationChanges(review: Pick<WorkspaceIntegrationReview, "files" | "ignoredFiles">, pending = false): string {
  const displayPath = (path: string): string => /[\s"\\]/.test(path) ? JSON.stringify(path) : path;
  const lines = review.files.map((file) => {
    const counts = file.additions === null || file.deletions === null ? "binary" : `+${file.additions}  -${file.deletions}`;
    return `${file.status}  ${displayPath(file.path)}  ${counts}`;
  });
  if (lines.length > 0) {
    const additions = review.files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
    const deletions = review.files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
    lines.push("", `${review.files.length} ${review.files.length === 1 ? "file" : "files"} changed, ${additions} insertions(+), ${deletions} deletions(-)`);
  } else if (review.ignoredFiles.length === 0) {
    lines.push(pending ? "No changes to apply." : "No changes applied.");
  }
  if (review.ignoredFiles.length > 0) {
    lines.push("", `${pending ? "Ignored files to update" : "Updated ignored files"} (outside Git diff; line counts unavailable):`, ...review.ignoredFiles.map(displayPath));
  }
  return lines.join("\n");
}

function recordPath(id: string): string {
  return join(RECORDS_DIR, `${safeRefSegment(id)}.json`);
}

function saveWorkspace(record: WorkspaceRecord): void {
  ensureDirectories();
  record.updatedAt = new Date().toISOString();
  const destination = recordPath(record.id);
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(temporary, destination);
}

export function loadWorkspace(id: string): WorkspaceRecord | undefined {
  const path = recordPath(id);
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8")) as WorkspaceRecord;
  } catch {
    return undefined;
  }
}

export function listWorkspaces(): WorkspaceRecord[] {
  ensureDirectories();
  const records: WorkspaceRecord[] = [];
  for (const entry of readdirSync(RECORDS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    try {
      records.push(JSON.parse(readFileSync(join(RECORDS_DIR, entry.name), "utf8")) as WorkspaceRecord);
    } catch {
      // A partially copied or manually edited record is not authoritative.
    }
  }
  return records.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/** The nearest directory with a repository, from the files alone. Git passes over a `.git` directory without these three. */
function nearestCheckout(cwd: string): string | undefined {
  for (let path = canonicalPath(cwd); ; path = dirname(path)) {
    const stat = statSync(join(path, ".git"), { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || ["HEAD", "objects", "refs"].every((name) => existsSync(join(path, ".git", name))))) return path;
    if (dirname(path) === path) return;
  }
}
/** Throws if Git places the checkout elsewhere: with core.worktree, settings can lead it to any other repository. */
export function findGitRoot(cwd: string): string | undefined {
  const root = gitTextOrUndefined(cwd, ["rev-parse", "--show-toplevel"]), nearest = root && nearestCheckout(cwd);
  if (root && (nearest ? canonicalPath(root) !== nearest : !pathInside(root, cwd))) {
    throw new Error(`Git settings in ${nearest ?? cwd} place its checkout at ${root}. Pi does not follow that. Check core.worktree and ${join(nearest ?? cwd, ".git")}.`);
  }
  return root;
}
/** For showing where a session is, which must also work with such settings. */
export function displayedGitRoot(cwd: string): string | undefined {
  try { return findGitRoot(cwd); } catch { return nearestCheckout(cwd); }
}

const CONTEXT_FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
/** Installed project packages under .pi: shared with the origin rather than copied. */
const PACKAGE_STORES = ["npm", "git"];

/**
 * Ignored context files (repository root down to the cwd) and the cwd's .pi
 * directory that are missing from a fresh worktree. Regular files are copied;
 * package stores are linked. Other entry types are not carried.
 */
function piResourcePaths(root: string, worktree: string, relativeCwd: string): { copies: string[]; links: string[] } {
  const directories = [""];
  for (const part of relativeCwd ? relativeCwd.split("/") : []) directories.push(join(directories.at(-1)!, part));
  const configDir = join(relativeCwd, ".pi");
  const stores = PACKAGE_STORES.map((name) => join(configDir, name));
  const ignored = (paths: string[], directory: boolean) => splitNul(gitBuffer(root, [
    "ls-files", "--others", "--ignored", "--exclude-standard", "-z", ...(directory ? ["--directory"] : []),
    "--", ...paths.map((path) => `:(literal)${path}`),
  ])).map((path) => path.replace(/\/$/, ""));

  const copies: string[] = [], links: string[] = [];
  const visit = (path: string) => {
    const exists = existsSync(join(worktree, path));
    if (!exists && stores.some((store) => path === store || path.startsWith(`${store}/`))) {
      links.push(path);
      return;
    }
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) {
      for (const name of readdirSync(join(root, path))) visit(join(path, name));
    } else if (stat.isFile() && !exists) copies.push(path);
  };
  const contextFiles = ignored(directories.flatMap((dir) => CONTEXT_FILES.map((name) => join(dir, name))), false)
    .filter((path) => lstatSync(join(root, path)).isFile() && !existsSync(join(worktree, path)));
  // --directory may list an ignored directory along with ignored entries inside it.
  const entries = ignored([configDir], true).sort();
  entries.filter((path, index) => !entries.slice(0, index).some((parent) => path.startsWith(`${parent}/`))).forEach(visit);
  return { copies: [...contextFiles, ...copies], links };
}

type WorkspaceInput = {
  kind: WorkspaceKind;
  externalProject?: boolean;
  destinationCwd: string;
  sourceSessionFile?: string;
  parentWorkspaceId?: string;
  runId?: string;
  label?: string;
  ignoredFiles?: string[];
  startedFrom?: WorkspaceRecord["startedFrom"];
};

/** Synchronous subagent admission cannot wait for a command in this process. */
export function createWorkspace(input: WorkspaceInput): WorkspaceRecord {
  const root = findGitRoot(input.destinationCwd);
  if (!root) throw new Error("Workspaces require a Git repository.");
  const access = checkoutClaim([root], "workspace");
  try {
    const blocker = access.blocker();
    if (blocker) throw new Error(blocker);
    return createWorkspaceLocked(input, root);
  } finally { access.release(); }
}

export function createTaskWorkspace(root: string, input: WorkspaceInput, signal: AbortSignal, checkCheckout: () => void): Promise<WorkspaceRecord> {
  return withCheckoutLock(root, signal, async () => {
    checkCheckout();
    return createWorkspaceLocked(input, root);
  });
}

function createWorkspaceLocked(input: WorkspaceInput, destinationRoot: string): WorkspaceRecord {
  gitDirectories(destinationRoot); // refuse an unsupported layout now, not when the work is done
  const destinationCwd = canonicalPath(input.destinationCwd);
  if (!pathInside(destinationRoot, destinationCwd)) {
    throw new Error(`Working directory is outside repository root: ${destinationCwd}`);
  }
  if (pathInside(destinationRoot, WORKSPACE_ROOT)) {
    throw new Error(`ubipi workspace storage must be outside the destination repository. Set UBIPI_WORKSPACE_ROOT to an external path (current: ${WORKSPACE_ROOT}).`);
  }
  const includedPaths = ignoredFilePaths(destinationRoot, destinationCwd, input.ignoredFiles ?? [], true);
  const id = `${input.kind}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const requestedWorktreePath = join(TREES_DIR, id);
  const baseline = input.startedFrom ? pinCommit(destinationRoot, id, input.startedFrom.commit) : captureSnapshot(destinationRoot, id, "baseline");
  if (input.startedFrom) addPublishedWorktree(destinationRoot, requestedWorktreePath, baseline);
  else succeeded(destinationRoot, ["worktree", "add", requestedWorktreePath], addWorktree(destinationRoot, requestedWorktreePath, baseline.commit, gitOptions(), hasPublishedFiles(destinationRoot) ? NO_COMMANDS : []));
  const worktreePath = canonicalPath(requestedWorktreePath);
  const relativeCwd = relative(destinationRoot, destinationCwd);
  const workspaceCwd = relativeCwd ? join(worktreePath, relativeCwd) : worktreePath;
  const artifactDir = join(ARTIFACTS_DIR, id);
  mkdirSync(artifactDir, { recursive: true });
  const includedIgnoredFiles: NonNullable<WorkspaceRecord["includedIgnoredFiles"]> = [];
  const sharedPaths: string[] = [];
  const prepareTarget = (path: string): string => {
    const target = join(worktreePath, path);
    if (!pathInside(worktreePath, target) || existsSync(target)) {
      throw new Error(`Cannot carry ignored file into worktree: ${path}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    if (!pathInside(worktreePath, target)) {
      throw new Error(`Ignored file would escape the worktree: ${path}`);
    }
    return target;
  };
  const copyIn = (path: string, originalHash: string) => {
    copyFileSync(join(destinationRoot, path), prepareTarget(path));
    if (regularFileHash(worktreePath, path) !== originalHash || regularFileHash(destinationRoot, path) !== originalHash) {
      throw new Error(`Ignored file changed while entering the workspace: ${path}`);
    }
    includedIgnoredFiles.push({ path, originalHash });
  };
  try {
    for (const path of includedPaths) {
      const originalHash = optionalFileHash(destinationRoot, path);
      if (originalHash === null) includedIgnoredFiles.push({ path, originalHash });
      else copyIn(path, originalHash);
    }
    // Resources Pi loads from the session cwd must not change across the switch.
    // A published commit is used as it is, without files from this checkout.
    const resources = input.startedFrom ? { copies: [], links: [] } : piResourcePaths(destinationRoot, worktreePath, relativeCwd);
    for (const path of resources.copies) copyIn(path, regularFileHash(destinationRoot, path));
    for (const path of resources.links) {
      symlinkSync(join(destinationRoot, path), prepareTarget(path));
      sharedPaths.push(path);
    }
  } catch (error) {
    const removed = removeWorktree(destinationRoot, worktreePath, gitOptions());
    if (removed.status !== 0) {
      throw new Error(`Could not copy ignored files; worktree retained at ${worktreePath}: ${removed.stderr.toString("utf8").trim()}`, { cause: error });
    }
    deleteRef(destinationRoot, baseline.ref);
    throw error;
  }
  const now = new Date().toISOString();
  const record: WorkspaceRecord = {
    version: 1,
    id,
    kind: input.kind,
    externalProject: input.externalProject,
    label: input.label ?? `${input.kind}-${id.slice(-8)}`,
    lifecycle: "active",
    destinationRoot,
    destinationCwd,
    relativeCwd,
    worktreePath,
    workspaceCwd,
    baselineCommit: baseline.commit,
    baselineTree: baseline.tree,
    baselineRef: baseline.ref,
    sourceSessionFile: canonicalSessionFile(input.sourceSessionFile),
    parentWorkspaceId: input.parentWorkspaceId,
    runId: input.runId,
    managedCleanupPending: input.kind === "child" ? input.runId : undefined,
    startedFrom: input.startedFrom,
    integration: "pending",
    changedFiles: [],
    includedIgnoredFiles,
    sharedPaths,
    resultPatchPath: join(artifactDir, "result.patch"),
    applicationPatchPath: join(artifactDir, "application.patch"),
    conflictPath: join(artifactDir, "conflict.txt"),
    retained: true,
    createdAt: now,
    updatedAt: now,
  };
  saveWorkspace(record);
  return record;
}

/** Check out a commit from another host without running anything from it. The filters are checked in the new worktree, because
 * Git configuration can depend on the directory. */
function addPublishedWorktree(root: string, path: string, { commit, ref }: Pick<Snapshot, "commit" | "ref">): void {
  try {
    mkdirSync(path);
    path = realpathSync(path);
    gitBuffer(root, ["--no-replace-objects", ...NO_COMMANDS, "worktree", "add", "--no-checkout", "--detach", path, commit], { may: ["store", "worktrees"], writes: [path] });
    const filter = commitFilter(path, commit);
    if (filter !== undefined) throw new Error(`Git's content filter ${JSON.stringify(filter)} applies to files on this branch and would run outside the sandbox. No workspace was created. Only Git LFS filters are supported here.`);
    gitBuffer(path, ["--no-replace-objects", ...NO_COMMANDS, `--attr-source=${commit}`, "reset", "--hard", "--quiet", "--no-recurse-submodules"], { may: ["files", "store", "index"] });
  } catch (error) {
    const removed = discardWorktree(root, path, gitOptions());
    deleteRef(root, ref);
    if (!removed) throw new Error(`Could not prepare the worktree, and it was left at ${path}.`, { cause: error });
    throw error;
  }
}

/** Start a task workspace exactly at a commit of a thread's branch, which another host may have published. The user's checkout,
 * index, branches and uncommitted edits are neither used nor changed. */
export async function createBranchWorkspace(input: {
  checkout: string; repos: string[];
  /** One of the project's remotes, a full ref and the commit expected there. */
  repo: string; ref: string; commit: string; sourceSessionFile?: string; label?: string;
  /** The branch may have moved on, as long as it still contains the commit. Otherwise the commit must be its tip. */
  ancestor?: boolean;
}, signal?: AbortSignal): Promise<WorkspaceRecord> {
  const { repo, ref, commit } = input;
  if (!isThreadBranchRef(ref)) throw new Error(`Not a thread branch: ${ref}`);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error("A thread branch starts at a full commit ID.");
  const listed = input.repos.find(remote => remote === repo);
  if (!listed) throw new Error("That repository is not one of the project's repositories.");
  const root = findGitRoot(input.checkout);
  if (!root) throw new Error("Workspaces require a Git repository.");
  rejectSparseCheckout(root);
  return withCheckoutLock(root, signal, async () => {
    const { remote } = threadRemote(root, [listed]);
    const live = (await remoteHeads(root, remote, signal)).heads.get(ref);
    const outdated = `${ref} no longer contains commit ${commit}: it was merged, deleted or restarted. Publish again if this is still needed.`;
    if (live !== commit && !(live && input.ancestor)) {
      throw new Error(input.ancestor ? outdated : live ? `${ref} is at ${live}, not at the expected commit ${commit}.` : `${ref} does not exist on ${remote}.`);
    }
    await fetchBranches(root, remote, [ref], signal);
    if (live !== commit && gitResult(root, ["--no-replace-objects", "merge-base", "--is-ancestor", commit, live]).status !== 0) throw new Error(outdated);
    // Fails if the branch moved in between, unless the commit was already here.
    if (gitText(root, ["--no-replace-objects", "rev-parse", "--verify", `${commit}^{commit}`]) !== commit) throw new Error(`Could not fetch ${commit} from ${remote}.`);
    checkCancellation(signal);
    return createWorkspaceLocked({ kind: "task", destinationCwd: root, sourceSessionFile: input.sourceSessionFile, label: input.label, startedFrom: { repo, ref, commit } }, root);
  });
}

/** Register newly created ignored files without copying into the origin by hand. */
export async function includeNewIgnoredFiles(id: string, paths: string[]): Promise<WorkspaceRecord> {
  return withWorkspaceLock(id, async (record) => {
    assertWorkspaceAvailable(record);
    assertManagedCleanup(record);
    const included = [...(record.includedIgnoredFiles ?? [])];
    for (const path of paths) {
      const [normalized] = ignoredFilePaths(record.worktreePath, join(record.worktreePath, record.relativeCwd), [path]);
      if (included.some((file) => file.path === normalized)) continue;
      if (isWorkspaceFinalized(record) || record.integrationCommit) {
        throw new Error("Cannot include new files after integration has been prepared or finalized.");
      }
      if (optionalFileHash(record.destinationRoot, normalized!) !== null
        || gitBuffer(record.destinationRoot, ["ls-files", "--cached", "-z", "--", normalized!]).length > 0) {
        throw new Error(`New ignored file already exists in the original checkout; refusing to overwrite: ${normalized}`);
      }
      included.push({ path: normalized!, originalHash: null });
    }
    record.includedIgnoredFiles = included;
    saveWorkspace(record);
    return record;
  });
}

/** Must be called outside sandboxed Bash, after its mount-point cleanup. */
export function repositoryStatus(cwd: string): string {
  const root = findGitRoot(cwd);
  if (!root) return `Not a Git repository: ${cwd}`;
  if (canonicalPath(root) !== canonicalPath(cwd)) throw new Error(`Repository root changed before status inspection: ${cwd} → ${root}`);
  const lines = gitText(root, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--short", "--untracked-files=all"], { may: ["store"] }).split("\n");
  const status = lines.join("\n").trim() ? lines.slice(0, 100).join("\n") : "(clean)";
  return `Repository: ${root}\n${status}${lines.length > 100 ? `\n(${lines.length - 100} more status entries omitted)` : ""}`;
}

/** Checked against the files: a planted commondir or worktree entry could otherwise make any directory writable. */
export function repositoryWriteRoots(cwd: string): string[] {
  const { common } = gitDirectories(canonicalPath(gitText(cwd, ["rev-parse", "--show-toplevel"])));
  const belongs = (path: string): boolean => { try { return gitDirectories(path).common === common; } catch { return false; } };
  const roots = gitText(common, ["worktree", "list", "--porcelain", "-z"]).split("\0")
    .filter((field) => field.startsWith("worktree ")).map((field) => canonicalPath(field.slice(9))).filter(belongs);
  return [...new Set([...roots, canonicalPath(common)])];
}

export function isWorkspaceFinalized(record: WorkspaceRecord): boolean {
  return record.integration === "applied" || record.integration === "none";
}

export function workspaceForContext(cwd: string, _sessionFile?: string, records = listWorkspaces): WorkspaceRecord | undefined {
  const resolvedCwd = canonicalPath(cwd);
  const envId = process.env.UBIPI_WORKSPACE_ID;
  if (envId) {
    const record = loadWorkspace(envId);
    if (record && record.retained && pathInside(record.worktreePath, resolvedCwd)) {
      return record;
    }
  }
  const candidates = records().filter((record) => {
    if (!record.retained) {
      return false;
    }
    return pathInside(record.worktreePath, resolvedCwd);
  });
  return candidates.sort((left, right) => right.worktreePath.length - left.worktreePath.length)[0];
}

export function retainedChildWorkspaces(parentId: string): WorkspaceRecord[] {
  return listWorkspaces().filter((record) =>
    record.kind === "child" && record.retained && record.parentWorkspaceId === parentId,
  );
}

/** A deletion may remove a parent only when every retained child is selected. */
export function orderWorkspaceDeletion(records: WorkspaceRecord[], all = listWorkspaces()): WorkspaceRecord[] {
  const selected = new Map(records.map((record) => [record.id, record]));
  const ordered: WorkspaceRecord[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (record: WorkspaceRecord): void => {
    if (visited.has(record.id)) return;
    if (visiting.has(record.id)) throw new Error(`Workspace ancestry is cyclic at ${record.label}.`);
    assertManagedCleanup(record);
    visiting.add(record.id);
    for (const child of all.filter((child) => child.parentWorkspaceId === record.id
      && (child.retained || child.lifecycle === "cleanup_failed"))) {
      const included = selected.get(child.id);
      if (!included) throw new Error(`Child workspace ${child.label} is still referenced outside this deletion; ${record.label} was kept.`);
      visit(included);
    }
    visiting.delete(record.id);
    visited.add(record.id);
    ordered.push(record);
  };
  for (const record of records) visit(record);
  return ordered;
}

export function sessionWorkspacesForDeletion(sessionFiles: string[], all = listWorkspaces()): WorkspaceRecord[] {
  return orderWorkspaceDeletion(all.filter((record) => (record.retained || record.lifecycle === "cleanup_failed")
    && sessionFiles.some((path) => sameSessionFile(record.sourceSessionFile, path) || sameSessionFile(record.targetSessionFile, path))), all);
}

export function taskWorkspacesForSession(sessionFile: string | undefined): WorkspaceRecord[] {
  return sessionFile ? listWorkspaces().filter((record) =>
    record.kind === "task" && record.retained && sameSessionFile(record.sourceSessionFile, sessionFile),
  ) : [];
}

export function setPendingWorkspace(id: string | undefined): void {
  globalState.pendingWorkspaceId = id;
}

export function getPendingWorkspaceId(): string | undefined {
  return globalState.pendingWorkspaceId;
}

export function beginWorkspaceContinuation(sessionFile: string): WorkspaceContinuation {
  return globalState.continuation = { sessionFile, phase: "pending" };
}

export function getWorkspaceContinuation(sessionFile: string | undefined): WorkspaceContinuation | undefined {
  const continuation = globalState.continuation;
  return continuation && sameSessionFile(continuation.sessionFile, sessionFile) ? continuation : undefined;
}

export function clearWorkspaceContinuation(continuation: WorkspaceContinuation): void {
  // A completed continuation may already have queued its next workspace switch.
  if (globalState.continuation === continuation) globalState.continuation = undefined;
}

export function setExpectedWorkspaceMissing(id: string | undefined): void {
  globalState.expectedWorkspaceMissing = id;
}

export function getExpectedWorkspaceMissing(): string | undefined {
  return globalState.expectedWorkspaceMissing;
}

export function getWorkspaceTransitionError(sessionFile: string | undefined): string | undefined {
  const error = globalState.transitionError;
  return error && sameSessionFile(error.sessionFile, sessionFile) ? error.message : undefined;
}

export function setWorkspaceTransitionError(sessionFile: string, message: string | undefined): void {
  globalState.transitionError = message ? { sessionFile, message } : undefined;
}

function snapshotWorkspaceResult(record: WorkspaceRecord): WorkspaceRecord {
  if (!existsSync(record.worktreePath)) {
    throw new Error(`Workspace path is missing: ${record.worktreePath}`);
  }
  const result = captureWorktreeSnapshot(record, "result");
  record.resultCommit = result.commit;
  record.resultTree = result.tree;
  record.resultRef = result.ref;
  const patch = gitBuffer(record.worktreePath, ["diff", "--binary", "--full-index", "--unified=3", record.baselineTree, result.tree]);
  writeFileSync(record.resultPatchPath, patch);
  record.changedFiles = splitNul(gitBuffer(record.worktreePath, ["diff", "--no-renames", "--name-only", "-z", record.baselineTree, result.tree]));
  const carried = new Set([...(record.includedIgnoredFiles ?? []).map((file) => file.path), ...(record.sharedPaths ?? [])]);
  record.unpreservedFiles = splitNul(gitBuffer(record.worktreePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]))
    .filter((path) => !carried.has(path));
  saveWorkspace(record);
  return record;
}

export function historyWorkspaceDiscardWarning(records: WorkspaceRecord[]): string {
  if (!records.length) return "";
  const branches = publishedBranches(records);
  return ["These worktrees will be removed. Unintegrated changes will be discarded; existing destination changes will stay.",
    ...records.map(record => `- ${record.label}: ${record.worktreePath}`),
    ...(branches.length ? ["Published branches stay on the remote:", ...branches.map(({ repo, ref }) => `- ${ref} (${repo})`)] : []),
    "ubipi will save recovery patches before removal. Ignored files may not be included.",
  ].join("\n");
}

function assertManagedCleanup(record: WorkspaceRecord): void {
  if (record.managedCleanupPending) throw new Error(`Workspace ${record.id} has known unresolved managed writers (${record.managedCleanupPending}); capture/integration/removal blocked`);
}

export async function prepareWorkspaceDiscard(id: string): Promise<WorkspaceRecord> {
  // Child finalization only captures the worktree. Parent Bash need not stop.
  return withRecordLock(id, record => withSandboxIdle([record.worktreePath], undefined, async () => {
    assertManagedCleanup(record);
    assertCommitSettled(record);
    if (isWorkspaceFinalized(record)) return record;
    assertWorkspaceAvailable(record);
    return snapshotWorkspaceResult(record);
  }));
}

/** Links are not followed, unlike with the recursive option of readdirSync. */
function hasNestedRepository(directory: string, top = true): boolean {
  return readdirSync(directory, { withFileTypes: true }).some((entry) => entry.name === ".git" ? !top
    : entry.isDirectory() && hasNestedRepository(join(directory, entry.name), false));
}

/** Whether a captured discard loses nothing: no published work is unmerged as far as this record knows, and the recovery patch has the
 * final content of every file. Anything that cannot be checked counts as a loss. */
export function discardLosesNothing(record: WorkspaceRecord): boolean {
  // A finalized worktree is not captured again, so its patch can be older than its files.
  if (isWorkspaceFinalized(record) || !record.resultTree || record.unpreservedFiles?.length) return false;
  // Also a closed branch: someone else deleted or changed it, merged or not.
  if (record.threadBranch && !publishedWorkMerged(record)) return false;
  const root = record.worktreePath;
  try {
    // A patch on top of uncommitted edits in the checkout needs them, and nothing else keeps those.
    if (record.changedFiles.length && !record.startedFrom
      && gitText(root, ["--no-replace-objects", "rev-parse", "--verify", `${record.baselineCommit}^^{tree}`]) !== record.baselineTree) return false;
    if (record.includedIgnoredFiles?.some((file) => optionalFileHash(root, file.path) !== file.originalHash)) return false;
    // Left out of the snapshot as links to the origin. Something else can be in their place by now.
    if (record.sharedPaths?.some((path) => readlinkSync(join(root, path)) !== join(record.destinationRoot, path))) return false;
    // Git does not look for changes in files marked assume-unchanged (lower case) or skip-worktree (S).
    if (splitNul(gitBuffer(root, ["ls-files", "-v", "-z"])).some((entry) => !entry.startsWith("H "))) return false;
    // The history of a nested repository is never in the patch, even where the outer one tracks its files.
    if (hasNestedRepository(root)) return false;
    const files = splitNul(gitBuffer(root, ["ls-tree", "-r", "-z", record.resultTree])).map((entry) => /^(\d+) \w+ (\w+)\t([\s\S]+)$/.exec(entry)!);
    // Git does not look for files in the directory of a submodule.
    if (files.some(([, mode]) => mode === "160000")) return false;
    // Filters and line ending conversion can drop content on the way into Git. Compare the files as they are.
    const regular = files.filter(([, mode]) => mode !== "120000");
    // Without core.symlinks a link is a regular file, which can be converted too.
    if (files.some(([, mode, , path]) => mode === "120000" && !lstatSync(join(root, path!)).isSymbolicLink())) return false;
    const hashes = gitText(root, ["hash-object", "--no-filters", "--stdin-paths"], { input: Buffer.from(regular.map(([, , , path]) => `${JSON.stringify(path)}\n`).join("")) });
    return hashes === regular.map(([, , hash]) => hash).join("\n"); // gitText trims the end
  } catch { return false; }
}

/** Update live metadata from the record reloaded under the mutation lock. */
export async function updateWorkspace(id: string, update: (record: WorkspaceRecord) => void): Promise<WorkspaceRecord> {
  return withRecordLock(id, async (record) => {
    if (isWorkspaceFinalized(record)) return record;
    assertWorkspaceAvailable(record);
    update(record);
    saveWorkspace(record);
    return record;
  });
}

// A task has at most one writer. Hold both destination locks while moving
// its records and run status, so a failed write can restore the old owner.
export async function transferWorkspaceOwnership(taskId: string, successor: string,
  validate: (task: WorkspaceRecord) => void, child?: { id: string; transfer: () => void },
): Promise<void> {
  await withRecordLock(taskId, async task => {
    const commit = async (writer?: WorkspaceRecord) => {
      assertWorkspaceAvailable(task);
      if (writer) assertWorkspaceAvailable(writer);
      validate(task);
      saveWorkspace({ ...task, sourceSessionFile: successor });
      if (!writer || !child) return;
      try {
        saveWorkspace({ ...writer, sourceSessionFile: successor });
        try { child.transfer(); }
        catch (error) { saveWorkspace(writer); throw error; }
      } catch (error) { saveWorkspace(task); throw error; }
    };
    if (child) await withRecordLock(child.id, commit);
    else await commit();
  });
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Workspace operation aborted before application.");
}

async function withWorkspaceLock<T>(id: string, fn: (record: WorkspaceRecord) => Promise<T>, signal?: AbortSignal, destructive = false): Promise<T> {
  checkCancellation(signal);
  if (destructive) assertBashTransitionAllowed();
  return withRecordLock(id, record => withSandboxIdle([record.destinationRoot, record.worktreePath], signal,
    () => destructive ? withBashTransition(() => fn(record)) : fn(record)), signal);
}

// Metadata updates (notably managed cleanup) must not wait for unrelated Bash.
async function withRecordLock<T>(id: string, fn: (record: WorkspaceRecord) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const initial = loadWorkspace(id);
  if (!initial) throw new Error(`Unknown workspace: ${id}`);
  return withDestinationLock(initial.destinationRoot, signal, async () => {
    const record = loadWorkspace(id);
    if (!record) throw new Error(`Workspace record disappeared: ${id}`);
    return fn(record);
  });
}

export class CheckoutRefreshUncertain extends Error {}

export function syncWorkspaceDestination(root: string, signal: AbortSignal): Promise<void> {
  return withCheckoutLock(root, signal, () => withBashTransition(async () => {
    if (!isManagedCheckout(root)) return fastForwardUpstream(root, signal);
    if (listWorkspaces().some(item => item.destinationRoot === root && item.retained && !isWorkspaceFinalized(item))) {
      throw new Error("Finish the open task before refreshing its reference checkout.");
    }
    const branch = privateBranch(root);
    if (!branch) throw new Error("The checkout is not on its managed branch.");
    const { head } = commitDestination(root);
    const { heads, target } = await remoteHeads(root, "origin", signal);
    const tip = target && heads.get(target);
    if (!target || !tip || target === branch) throw new Error("Cannot verify the remote default branch.");
    if (head !== tip) await fetchBranches(root, "origin", [target], signal);
    signal.throwIfAborted();
    rejectUnsupportedRepositoryState(root);
    if (gitText(root, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("Checkout has local edits. Left unchanged.");
    if (head === tip) return;
    if (!isAncestor(root, head, tip)) throw new Error("Checkout has local commits or diverged. Left unchanged.");
    try { fastForward(root, branch, head, tip); }
    catch (cause) { throw new CheckoutRefreshUncertain("Fast-forward interrupted. Inspect the checkout before retrying.", { cause }); }
  }));
}

function withCheckoutLock<T>(root: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return withDestinationLock(root, signal, () => withSandboxIdle([root], signal, fn));
}

async function withDestinationLock<T>(root: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return withDestinationQueue(root, async () => {
    checkCancellation(signal);
    const releaseLock = await acquireFilesystemLock(root, signal);
    try {
      checkCancellation(signal);
      return await fn();
    } finally {
      releaseLock();
    }
  });
}

async function withDestinationQueue<T>(destinationRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(destinationRoot);
  const previous = globalState.destinationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  const chained = previous.then(() => current);
  globalState.destinationQueues.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (globalState.destinationQueues.get(key) === chained) globalState.destinationQueues.delete(key);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Lack of permission to inspect a process is not proof that it died.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function checkoutKey(root: string): string {
  return createHash("sha256").update(resolve(root)).digest("hex").slice(0, 24);
}

// Linux bubblewrap briefly creates real files under the command's cwd. The
// destination lock serializes workspace writers, but Bash in other processes
// must also stay out of both checkouts while we snapshot or change them.
// Publish before looking for the other side. On collision Bash backs out;
// workspace operations keep their claim until all admitted commands clean up.
function checkoutClaim(roots: string[], side: "bash" | "workspace", thread = "") {
  if (process.platform !== "linux" || !roots.length) return { release() {}, blocker: () => undefined };
  const keys = new Map(roots.map(root => [checkoutKey(root), root]));
  const paths: string[] = [];
  const release = () => { for (const path of paths) rmSync(path, { force: true }); };
  mkdirSync(LOCKS_DIR, { recursive: true });
  try {
    for (const key of keys.keys()) {
      const path = join(LOCKS_DIR, `${key}.${side}.${process.pid}.${randomUUID()}.${Buffer.from(thread).toString("base64url")}`);
      writeFileSync(path, "", { flag: "wx" });
      paths.push(path);
    }
  } catch (error) { release(); throw error; }
  return {
    release,
    blocker(): string | undefined {
      for (const entry of readdirSync(LOCKS_DIR)) {
        const [key, kind, pid, , owner] = entry.split(".");
        const root = keys.get(key!);
        if (!root || kind !== (side === "bash" ? "workspace" : "bash")) continue;
        if (!processAlive(Number(pid))) {
          // Unique names: another waiter cannot remove a replacement claim.
          rmSync(join(LOCKS_DIR, entry), { force: true });
          continue;
        }
        if (side === "bash") return `A workspace operation is using ${root}. Retry the command when it finishes.`;
        const id = Buffer.from(owner!, "base64url").toString();
        return `A Bash command in thread ${id} is using ${root}. Wait for it to finish or stop it, then retry.`;
      }
    },
  };
}

async function waitForCheckout(deadline: number, blocker: string, signal?: AbortSignal): Promise<void> {
  if (performance.now() >= deadline) throw new Error(blocker);
  await new Promise(resolve => setTimeout(resolve, 100));
  signal?.throwIfAborted();
}

export async function withSandboxIdle<T>(roots: string[], signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  const access = checkoutClaim(roots, "workspace");
  try {
    const deadline = performance.now() + 30_000;
    for (let blocker; (blocker = access.blocker());) await waitForCheckout(deadline, blocker, signal);
    return await run();
  } finally { access.release(); }
}

export async function acquireSandboxCheckouts(directories: string[], thread: string, signal?: AbortSignal): Promise<() => void> {
  const roots = directories.map(nearestCheckout).filter(root => root !== undefined);
  const deadline = performance.now() + 30_000;
  while (true) {
    const claim = checkoutClaim(roots, "bash", thread);
    let blocker;
    try { blocker = claim.blocker(); }
    catch (error) { claim.release(); throw error; }
    if (!blocker) return claim.release;
    claim.release();
    await waitForCheckout(deadline, blocker, signal);
  }
}

async function acquireFilesystemLock(destinationRoot: string, signal?: AbortSignal): Promise<() => void> {
  ensureDirectories();
  const key = checkoutKey(destinationRoot);
  const lockPath = join(LOCKS_DIR, `${key}.lock`);
  const ownerPath = join(lockPath, "owner.json");
  const deadline = Date.now() + 30_000;
  while (true) {
    checkCancellation(signal);
    try {
      mkdirSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { pid?: unknown };
        if (typeof owner.pid === "number" && !processAlive(owner.pid)) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 30_000) {
            rmSync(lockPath, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for workspace mutation in ${destinationRoot}`);
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      continue;
    }
    try {
      writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, destinationRoot, createdAt: new Date().toISOString() }), "utf8");
    } catch (error) {
      rmSync(lockPath, { recursive: true, force: true });
      throw error;
    }
    return () => rmSync(lockPath, { recursive: true, force: true });
  }
}

async function withMutationQueues<T>(paths: string[], fn: () => Promise<T>): Promise<T> {
  const ordered = [...new Set(paths.map((path) => resolve(path)))].sort();
  const run = async (index: number): Promise<T> => {
    if (index >= ordered.length) {
      return fn();
    }
    return withFileMutationQueue(ordered[index]!, () => run(index + 1));
  };
  return run(0);
}

/** Git puts the files for a merge driver into its work tree. That is an empty directory here, so a driver cannot change the user's
 * checkout; the attributes come from `tree`, the snapshot of that checkout. */
function runMergeTree(root: string, base: string, tree: string, ours: string, theirs: string, { args, env }: { args: string[]; env?: NodeJS.ProcessEnv } = { args: [] }): GitOutput {
  ensureDirectories();
  const scratch = realpathSync(mkdtempSync(join(TEMP_DIR, "merge-")));
  try {
    return gitResult(root, ["-C", scratch, `--git-dir=${gitDirectories(root).own}`, `--work-tree=${scratch}`, `--attr-source=${tree}`, ...args,
      "merge-tree", "--write-tree", `--merge-base=${base}`, ours, theirs], { env, may: ["store"], writes: [scratch] });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/** Output of a merge driver comes before Git's, so anything besides the ID could name another tree. */
function mergedTreeId(stdout: string): string {
  const tree = /^((?:[0-9a-f]{40}|[0-9a-f]{64}))\n$/.exec(stdout)?.[1];
  if (!tree) throw new Error(`git merge-tree printed something other than a merged tree. A merge driver must not write to its standard output:\n${stdout.slice(0, 1000)}`);
  return tree;
}

const isAncestor = (root: string, commit: string, tip: string): boolean =>
  gitResult(root, ["--no-replace-objects", "merge-base", "--is-ancestor", commit, tip]).status === 0;
/** The newest publication that is on the destination's branch. An interrupted one is not. */
const currentPublication = ({ destinationRoot, publications = [] }: WorkspaceRecord) => publications.findLast(({ commit }) => isAncestor(destinationRoot, commit, "HEAD"));

function mergeTree(record: WorkspaceRecord, destination: Pick<Snapshot, "tree">, resultTree = record.resultTree,
  options?: Parameters<typeof runMergeTree>[5]): { mergedTree?: string; diagnostics?: string } {
  if (!resultTree) {
    throw new Error("Workspace result snapshot is missing.");
  }
  const result = runMergeTree(record.destinationRoot, currentPublication(record)?.sourceTree ?? record.baselineTree, destination.tree, destination.tree, resultTree, options);
  const stdout = result.stdout.toString("utf8");
  const stderr = result.stderr.toString("utf8");
  if (result.status === 1) {
    return { diagnostics: `${stdout}${stderr}`.trim() || "Git reported a merge conflict." };
  }
  if (result.status !== 0) {
    throw new Error(`${stdout}${stderr}`.trim() || `git merge-tree exited ${result.status}`);
  }
  return { mergedTree: mergedTreeId(stdout) };
}

function realIndexFingerprint(gitRoot: string): string {
  const indexPath = gitText(gitRoot, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).trim();
  return fingerprint(indexPath);
}

function changedIgnoredFiles(record: WorkspaceRecord, tree = record.resultTree): { path: string; hash: string }[] {
  const changed: { path: string; hash: string }[] = [];
  for (const file of record.includedIgnoredFiles ?? []) {
    if (tree && gitBuffer(record.worktreePath, ["ls-tree", "-r", "-z", tree, "--", file.path]).length > 0) {
      throw new Error(`Included ignored file became tracked in the workspace: ${file.path}`);
    }
    const hash = optionalFileHash(record.worktreePath, file.path);
    if (hash === file.originalHash) continue;
    if (hash === null) throw new Error(`Included ignored file was deleted; deletion is not supported: ${file.path}`);
    ignoredFilePaths(record.worktreePath, record.worktreePath, [file.path]);
    const destinationHash = optionalFileHash(record.destinationRoot, file.path);
    if (gitBuffer(record.destinationRoot, ["ls-files", "--cached", "-z", "--", file.path]).length > 0) {
      throw new Error(`Included file became tracked in the original checkout: ${file.path}`);
    }
    // Matching planned bytes can satisfy a copy during recovery (including a
    // crash before its completion was recorded). Initial enrollment must still
    // reject an independently created destination, even with identical bytes.
    const matchesPlannedCopy = record.integrationIgnoredChanges?.some((change) => change.path === file.path && change.hash === hash);
    if ((file.originalHash === null && destinationHash !== null && !(matchesPlannedCopy && destinationHash === hash))
      || (destinationHash !== file.originalHash && destinationHash !== hash)) {
      throw new Error(`Ignored file changed in the original checkout; refusing to overwrite: ${file.path}`);
    }
    changed.push({ path: file.path, hash });
  }
  return changed;
}

function reviewFingerprint(record: WorkspaceRecord, tree: string, ignored: ReturnType<typeof changedIgnoredFiles>): string {
  const branch = record.threadBranch;
  const revision = branch?.pr ? [branch.pr.url, branch.pr.base, branch.published?.commit] : [];
  return createHash("sha256").update(JSON.stringify([record.baselineCommit, record.baselineTree, tree, ignored, ...revision])).digest("hex");
}

/** Pin the contents before the parent dispatches a readonly review assignment. */
export async function captureWorkspaceReview(id: string, assignmentId: string, signal?: AbortSignal) {
  return withWorkspaceLock(id, async (record) => {
    assertWorkspaceAvailable(record);
    const { commit, tree, ref } = captureWorktreeSnapshot(record, `review-${assignmentId}`);
    const ignoredRoot = join(workspaceArtifactDir(id), `review-${assignmentId}`);
    try {
      const ignored = changedIgnoredFiles(record, tree);
      for (const { path, hash } of ignored) {
        const copy = join(ignoredRoot, path);
        mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
        copyFileSync(join(record.worktreePath, path), copy);
        if (regularFileHash(ignoredRoot, path) !== hash) throw new Error(`Ignored file changed while capturing review: ${path}`);
      }
      const { pr, published } = record.threadBranch ?? {};
      const fingerprint = reviewFingerprint(record, tree, ignored);
      if (pr && published) {
        if (tree !== pr.sourceTree || ignored.length) throw new Error("The workspace differs from the PR. Update it with open_pr before review.");
        const baseline = gitText(record.destinationRoot, ["--no-replace-objects", "merge-base", pr.base, published.commit]);
        return { id, root: record.worktreePath, baseline, commit: published.commit, pr: pr.url, ignoredRoot, ignored, fingerprint };
      }
      return { id, root: record.worktreePath, baseline: record.baselineCommit, commit, ignoredRoot, ignored, fingerprint };
    } catch (error) {
      rmSync(ignoredRoot, { recursive: true, force: true });
      deleteRef(record.worktreePath, ref);
      throw error;
    }
  }, signal);
}

export class WorkspaceReviewRequired extends Error {
  constructor() { super("A current review pass is needed. Spawn a readonly reviewer for this revision before trying again."); }
}

function assertReviewPass(record: WorkspaceRecord, tree: string, ignored: ReturnType<typeof changedIgnoredFiles>): void {
  if (record.independentReview?.verdict !== "pass" || record.independentReview.fingerprint !== reviewFingerprint(record, tree, ignored)) {
    throw new WorkspaceReviewRequired();
  }
}

/** Check required review before asking for confirmation. A caller landing a Git commit
 * can also require its tree to match the reviewed worktree; it must pin the subsequent merge to that commit. */
export async function requireWorkspaceReview(id: string, signal?: AbortSignal, expectedTree?: string): Promise<void> {
  if (getReviewMode() !== "required") return;
  await withWorkspaceLock(id, async (record) => {
    // Integrating it again applies nothing and only finishes the return. A commit to land still needs its review.
    if (expectedTree === undefined && isWorkspaceFinalized(record)) return;
    assertWorkspaceAvailable(record);
    if (record.kind !== "task") throw new Error("Required review needs a task workspace.");
    if (record.independentReview?.verdict !== "pass") throw new WorkspaceReviewRequired();
    const source = captureWorktreeSnapshot(record, "review-current");
    try {
      if (expectedTree !== undefined && source.tree !== expectedTree) throw new Error("The proposed commit does not match the task workspace being reviewed.");
      assertReviewPass(record, source.tree, changedIgnoredFiles(record, source.tree));
    } finally { deleteRef(record.worktreePath, source.ref); }
  }, signal);
}

function copyIgnoredFile(record: WorkspaceRecord, file: { path: string; hash: string }): boolean {
  const original = record.includedIgnoredFiles?.find((entry) => entry.path === file.path);
  if (!original) throw new Error(`Ignored file was not selected: ${file.path}`);
  const destinationPath = join(record.destinationRoot, file.path);
  if (!pathInside(record.destinationRoot, destinationPath)) throw new Error(`Ignored file would escape the original checkout: ${file.path}`);
  if (gitResult(record.destinationRoot, ["check-ignore", "-q", "--", file.path]).status !== 0
    || gitBuffer(record.destinationRoot, ["ls-files", "--cached", "-z", "--", file.path]).length > 0) {
    throw new Error(`Included file is not ignored and untracked after applying the patch: ${file.path}`);
  }
  const hash = optionalFileHash(record.destinationRoot, file.path);
  if (hash === file.hash) return false;
  if (hash !== original.originalHash) throw new Error(`Ignored file changed in the original checkout; refusing to overwrite: ${file.path}`);
  mkdirSync(dirname(destinationPath), { recursive: true });
  if (!pathInside(record.destinationRoot, destinationPath)) throw new Error(`Ignored file would escape the original checkout: ${file.path}`);
  const temporary = `${destinationPath}.ubipi-${randomUUID()}.tmp`;
  try {
    copyFileSync(join(record.worktreePath, file.path), temporary);
    if (regularFileHash(record.destinationRoot, relative(record.destinationRoot, temporary)) !== file.hash) {
      throw new Error(`Ignored file changed while copying: ${file.path}`);
    }
    if (original.originalHash === null) {
      // Atomic no-clobber publication, including a file created after preflight.
      linkSync(temporary, destinationPath);
    } else {
      if (optionalFileHash(record.destinationRoot, file.path) !== original.originalHash) {
        throw new Error(`Ignored file changed while copying; refusing to overwrite: ${file.path}`);
      }
      renameSync(temporary, destinationPath);
    }
    return true;
  } finally { rmSync(temporary, { force: true }); }
}

function assertSnapshotTree(root: string, expected: string, actual: string, message: string): void {
  if (expected === actual) return;
  const statuses = splitNul(gitBuffer(root, ["diff", "--no-renames", "--name-status", "-z", expected, actual]));
  const lines: string[] = [];
  for (let i = 0; i < statuses.length && lines.length < 50; i += 2) {
    const path = statuses[i + 1]!;
    const ignored = gitResult(root, ["check-ignore", "--no-index", "-q", "--", path]).status === 0;
    lines.push(`${statuses[i]} ${JSON.stringify(path)}${ignored ? " (ignored by current rules)" : ""}`);
  }
  if (statuses.length / 2 > lines.length) lines.push("Additional changed paths omitted.");
  throw new Error(`${message}\nMismatching paths (expected → current):\n${lines.join("\n")}`);
}

function assertWorkspaceAvailable(record: WorkspaceRecord): void {
  if (record.lifecycle === "discarded") {
    throw new Error(`Workspace ${record.id} was discarded and is not eligible for integration.`);
  }
  if (!record.retained || !existsSync(record.worktreePath)) {
    throw new Error(`Worktree is unavailable for workspace ${record.id}.`);
  }
}

function prepareIntegration(record: WorkspaceRecord): {
  destination: Snapshot;
  merge: ReturnType<typeof mergeTree>;
  ignoredChanges: { path: string; hash: string }[];
} {
  snapshotWorkspaceResult(record);
  const ignoredChanges = changedIgnoredFiles(record);
  const destination = captureSnapshot(record.destinationRoot, record.id, `destination-${randomUUID()}`);
  try {
    // Attributes and a merge driver's script would come from the published files there.
    const options = hasPublishedFiles(record.destinationRoot) ? plainMerge(record.destinationRoot) : undefined;
    return { destination, merge: mergeTree(record, destination, record.resultTree, options), ignoredChanges };
  } catch (error) {
    deleteRef(record.destinationRoot, destination.ref);
    throw error;
  }
}

/** Prepare the same destination-relative comparison as integration, without applying it. */
export async function previewWorkspaceIntegration(id: string, signal?: AbortSignal): Promise<string> {
  return withWorkspaceLock(id, async (record) => {
    assertManagedCleanup(record);
    if (isWorkspaceFinalized(record)) return formatIntegrationSummary(record);
    assertWorkspaceAvailable(record);
    if (record.integrationCommit) return `${formatIntegrationSummary(record)}\n\nResume the recorded commit attempt only if the saved destination state still matches; no new task patch will be computed.`;
    const { destination, merge, ignoredChanges } = prepareIntegration(record);
    try {
      checkCancellation(signal);
      if (!merge.mergedTree) {
        return `Integration conflicts prevent application. Review / modify the workspace before trying again.\n\n${merge.diagnostics ?? "Git reported a merge conflict."}`;
      }
      return formatIntegrationChanges({
        files: integrationFiles(record.destinationRoot, destination.tree, merge.mergedTree),
        ignoredFiles: ignoredChanges
          .filter((file) => optionalFileHash(record.destinationRoot, file.path) !== file.hash)
          .map((file) => file.path),
      }, true);
    } finally {
      deleteRef(record.destinationRoot, destination.ref);
    }
  }, signal);
}

export async function integrateWorkspace(id: string, signal?: AbortSignal, options: { commitMessage?: string } = {}): Promise<WorkspaceRecord> {
  return withWorkspaceLock(id, async (record) => {
    assertManagedCleanup(record);
    if (record.kind === "task" && !record.integrationCommit) await assertLocalIntegration(record.destinationRoot, signal);
    let applicationStarted = false;
    let destinationRef: string | undefined;
    try {
      if (record.integrationCommit?.undo || record.integrationCommit?.status === "undone") {
        throw new Error("This integration has an undo record; it cannot be published again. Resume a pending undo with action=undo.");
      }
      // Finalized contributions are idempotent, including after cleanup.
      if (isWorkspaceFinalized(record)) return record;
      assertWorkspaceAvailable(record);
      if (record.reverts) {
        if (!record.reverts.prepared) throw new Error("Revert preparation conflicted; discard this workspace and review the target before retrying.");
        assertRevertTarget(record.destinationRoot, record.reverts.workspaceId, record.id);
        if (!options.commitMessage && !record.integrationCommit) throw new Error("Revert integration requires a commit message.");
      }
      // Resume only a recorded publication, never recompute/reapply a task delta
      // against files that may already contain it after an interrupted attempt.
      if (record.integrationCommit) {
        await resumeWorkspaceCommit(record, signal);
        return record;
      }
      // Each tool result owns one attempt; previous results keep their pinned
      // revisions even when a retry fails before preparing a new comparison.
      delete record.integrationReview;
      record.integration = "pending";
      delete record.integrationReason;
      saveWorkspace(record);
      const ownRef = namedBranch(record.destinationRoot);
      if (ownRef) finishPublications(record, ownRef);
      const { destination, merge } = prepareIntegration(record);
      destinationRef = destination.ref;
      if (!merge.mergedTree) {
        const diagnostics = merge.diagnostics ?? "Git reported a merge conflict.";
        writeFileSync(record.conflictPath, `${diagnostics}\n`, "utf8");
        record.integration = "conflict";
        record.integrationReason = diagnostics;
        record.lifecycle = "conflicted";
        saveWorkspace(record);
        return record;
      }

      const applicationPatch = gitBuffer(record.destinationRoot, [
        "diff",
        "--binary",
        "--full-index",
        destination.tree,
        merge.mergedTree,
      ]);
      writeFileSync(record.applicationPatchPath, applicationPatch);
      const affected = splitNul(gitBuffer(record.destinationRoot, [
        "diff",
        "--no-renames",
        "--name-only",
        "-z",
        destination.tree,
        merge.mergedTree,
      ]));
      const absoluteAffected = affected.map((path) => join(record.destinationRoot, path));
      const ignoredAffected = (record.includedIgnoredFiles ?? []).map((file) => join(record.destinationRoot, file.path));
      let changedIncludedFile = false;

      await withMutationQueues([...absoluteAffected, ...ignoredAffected], async () => {
        checkCancellation(signal);
        // The destination lock excludes removal and record writers throughout
        // preparation and file-queue waits.
        const current = loadWorkspace(id);
        if (!current) throw new Error(`Workspace record disappeared: ${id}`);
        assertWorkspaceAvailable(current);
        const recheck = captureSnapshot(record.destinationRoot, record.id, `recheck-${randomUUID()}`);
        try {
          assertSnapshotTree(record.destinationRoot, destination.tree, recheck.tree, "Destination files changed while integration was being prepared; retry integration.");
          if (recheck.indexFingerprint !== destination.indexFingerprint
            || recheck.head !== destination.head || recheck.branch !== destination.branch) {
            throw new Error("Destination changed while integration was being prepared; retry integration.");
          }
          const ignoredChanges = changedIgnoredFiles(record);
          if (record.kind === "task" && getReviewMode() === "required") {
            const source = captureWorktreeSnapshot(record, "review-current");
            try {
              assertSnapshotTree(record.worktreePath, record.resultTree!, source.tree, "Workspace changed while integration was being prepared; retry integration.");
              assertReviewPass(record, source.tree, ignoredChanges);
            } finally { deleteRef(record.worktreePath, source.ref); }
          }
          checkCancellation(signal);
          const review = integrationReview(record, destination, merge.mergedTree!);
          record.integrationReview = review;
          record.integrationIgnoredChanges = ignoredChanges;
          if (options.commitMessage && applicationPatch.length > 0) {
            record.integrationCommit = prepareWorkspaceCommit({
              root: record.destinationRoot, artifactDir: workspaceArtifactDir(record.id), workspaceId: record.id,
              sessionFile: record.sourceSessionFile, beforeTree: destination.tree, afterTree: merge.mergedTree!,
              sourceTree: record.resultTree!, patch: applicationPatch, message: options.commitMessage, expectedHead: destination.head,
              expectedBranch: destination.branch, expectedIndex: destination.indexFingerprint, reverts: record.reverts?.commit,
            });
          }
          // Preserve the attempted comparison and commit plan before mutation.
          saveWorkspace(record);
          const apply = () => {
            if (applicationPatch.length > 0) {
              gitBuffer(record.destinationRoot, ["apply", "--check", "--binary", "--whitespace=nowarn", record.applicationPatchPath], { may: ["store"] });
              const indexBefore = realIndexFingerprint(record.destinationRoot);
              applicationStarted = true;
              gitBuffer(record.destinationRoot, ["apply", "--binary", "--whitespace=nowarn", record.applicationPatchPath], { may: ["files", "store"] });
              review.applied = true;
              saveWorkspace(record);
              if (realIndexFingerprint(record.destinationRoot) !== indexBefore) {
                throw new Error("Destination index changed during integration.");
              }
            }
            for (const file of ignoredChanges) {
              applicationStarted = true;
              if (copyIgnoredFile(record, file)) {
                changedIncludedFile = true;
                review.ignoredFiles.push(file.path);
                review.applied = true;
                saveWorkspace(record);
              }
            }
            if (record.integrationCommit) assertCommittedWorktree(record);
          };
          if (record.integrationCommit) {
            publishWorkspaceCommit(record.destinationRoot, record.integrationCommit, () => saveWorkspace(record), apply);
            record.integrationCommit.status = "published";
            saveWorkspace(record);
          } else apply();
        } finally {
          deleteRef(record.destinationRoot, recheck.ref);
        }
      });

      record.integration = applicationPatch.length > 0 || changedIncludedFile ? "applied" : "none";
      record.integrationReason = undefined;
      record.lifecycle = "integration_pending";
      saveWorkspace(record);
      return record;
    } catch (error) {
      if (error instanceof WorkspaceReviewRequired || signal?.aborted && !applicationStarted) throw error;
      const record = loadWorkspace(id);
      if (!record || isWorkspaceFinalized(record)) throw error;
      // Do not resurrect a deleted record or turn removal into a merge failure.
      assertWorkspaceAvailable(record);
      if (record.integration !== "conflict") {
        record.integration = "failed";
        const reason = error instanceof Error ? error.message : String(error);
        record.integrationReason = applicationStarted
          ? `Destination mutation began; files may already have been applied. ${reason}`
          : reason;
        record.lifecycle = "retained";
        saveWorkspace(record);
      }
      return record;
    } finally {
      deleteRef(record.destinationRoot, destinationRef);
    }
  }, signal, true);
}

export type PublishOutcome = { status: "published" | "unchanged"; remote: string; ref: string; commit: string }
  | { status: "conflict"; diagnostics: string; privateCheckout: boolean }
  /** These commits of the user would be published too. Ask, then call again with their IDs. */
  | { status: "unpushed"; remote: string; ref: string; commits: UnpushedCommit[] };

export type PublishOptions = { openPr?: boolean; checkpoint?: boolean; commitMessage?: string };

function publishCommitMessage(thread: ProjectThread, { checkpoint, commitMessage }: PublishOptions): string {
  if (checkpoint === true) {
    if (commitMessage !== undefined) throw new Error("Supply either commitMessage for finished work or checkpoint=true for a WIP snapshot, not both.");
    return `Work in progress: ${thread.name.replace(/\s+/g, " ").trim() || "unnamed thread"}`;
  }
  if (commitMessage === undefined) throw new Error("Publishing finished work requires commitMessage. Use checkpoint=true only for an intermediate snapshot.");
  const message = validateCommitMessage(commitMessage).replace(/\r\n?/g, "\n");
  const [subject, separator, ...body] = message.split("\n");
  if (!subject || /^(?:\[|\()?(?:wip|work\s+in\s+progress)\b/i.test(subject) || separator?.trim() !== ""
    || !body.some((line) => line.trim() && !/^\s*Ubipi-(?:Workspace|Thread):/i.test(line))) {
    throw new Error("A finished publication needs a descriptive, non-WIP title, then a blank line and a body explaining what changed and why.");
  }
  return message;
}

/** The branch that ubipi made with a private project checkout and named like it, also while another one is checked out. */
function namedBranch(root: string): string | undefined {
  const ref = `refs/heads/${basename(root)}`;
  return isManagedCheckout(root) && isNamedThreadBranch(ref) ? ref : undefined;
}
/** The same, if it is checked out. Its thread publishes under that name. */
export function privateBranch(root: string): string | undefined {
  return managedBranch(root) === basename(root) ? namedBranch(root) : undefined;
}

/** The commits that ubipi made in a private checkout. Only the records tell: an amended or cherry-picked commit keeps its trailers. */
const recordedCommits = (root: string): Set<string> => new Set(listWorkspaces().filter((item) => item.destinationRoot === root)
  .flatMap(({ publications = [], threadBranch, integrationCommit }) => [...publications, threadBranch?.published, ...threadBranch?.attempts ?? []]
    .flatMap((push) => push ? [push.commit] : []).concat(integrationCommit ? [integrationCommit.oid] : [])));

/** How the files that a publication changes look in the checkout now: as in HEAD, as in the publication, or like neither. A staged
 * version that is in neither counts as the last. `entries` are the index entries that match the files. */
function publicationFiles(root: string, commit: string): { written: string[]; missing: string[]; other: string[]; entries: string } {
  ensureDirectories();
  const directory = realpathSync(mkdtempSync(join(TEMP_DIR, "publication-"))), index = join(directory, "index");
  const call: GitCall = { may: ["store"], writes: [directory], env: { ...process.env, GIT_INDEX_FILE: index } };
  const fields = gitBuffer(root, ["--no-replace-objects", "diff", "--raw", "--no-abbrev", "--no-renames", "-z", `${commit}^`, commit]).toString("utf8").split("\0");
  const changes: { path: string; before: string; after: string }[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, mode, oldOid, oid] = fields[i]!.slice(1).split(" "), path = fields[i + 1]!;
    changes.push({ path, before: `${oldMode} ${oldOid}\t${path}\0`, after: `${mode} ${oid}\t${path}\0` });
  }
  const differing = (env?: NodeJS.ProcessEnv) => ["HEAD", commit].map((tree) =>
    new Set(splitNul(gitBuffer(root, ["--no-replace-objects", "diff", "--cached", "--no-renames", "--name-only", "-z", tree], { env }))));
  try {
    const realIndex = join(gitDirectories(root).own, "index");
    if (existsSync(realIndex)) copyIndex(realIndex, index);
    const present = ({ path }: { path: string }): boolean => {
      const absolute = join(root, path), parent = dirname(absolute);
      const stat = existsSync(parent) && realpathSync(parent) === parent ? lstatSync(absolute, { throwIfNoEntry: false }) : undefined;
      return !!stat && !stat.isDirectory();
    };
    const paths = (items: typeof changes) => Buffer.from(items.map(({ path }) => `${path}\0`).join(""));
    const update = ["-c", "core.splitIndex=false", "update-index", "-z"];
    gitBuffer(root, [...update, "--force-remove", "--stdin"], { ...call, input: paths(changes.filter((item) => !present(item))) });
    gitBuffer(root, [...update, "--add", "--stdin"], { ...call, input: paths(changes.filter(present)) });
    const [notHead, notPublished] = differing(call.env), [stagedHead, stagedPublished] = differing();
    const result = { written: [] as string[], missing: [] as string[], other: [] as string[], entries: "" };
    for (const { path, before, after } of changes) {
      if (stagedHead!.has(path) && stagedPublished!.has(path)) result.other.push(path);
      else if (!notHead!.has(path)) { result.missing.push(path); result.entries += before; }
      else if (!notPublished!.has(path)) { result.written.push(path); result.entries += after; }
      else result.other.push(path);
    }
    return result;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/** Move a private checkout to a publication. The record says until the end that it is unfinished. */
function moveToPublication(record: WorkspaceRecord, publication: Publication, ref: string, head: string, resume?: { entries: string; complete: boolean }): void {
  publication.unfinished = {};
  saveWorkspace(record);
  try {
    fastForward(record.destinationRoot, ref, head, publication.commit, { resume, locked: (lock) => {
      publication.unfinished = { lock };
      saveWorkspace(record);
    } });
  } catch (error) {
    // This process released its lock, and another file can get the same identity.
    publication.unfinished = {};
    saveWorkspace(record);
    throw error;
  }
  delete publication.unfinished;
  saveWorkspace(record);
}

/** Git writes the files before the index and the branch move. Finish publications that were interrupted in between, which would
 * otherwise look like the user's edits. Those of other workspaces too: their files are in the same checkout. */
function finishPublications(current: WorkspaceRecord, ref: string): void {
  const root = current.destinationRoot;
  for (const record of listWorkspaces().map((item) => item.id === current.id ? current : item)) {
    const pending = record.destinationRoot === root ? record.publications?.find(({ unfinished }) => unfinished) : undefined;
    if (!pending) continue;
    if (pending.unfinished!.lock) reclaimIndexLock(root, pending.unfinished!.lock);
    if (!isAncestor(root, pending.commit, "HEAD")) {
      const { written, other, missing, entries } = publicationFiles(root, pending.commit);
      if (written.length || other.length) {
        const stuck = `An earlier publish to ${root} was interrupted while it wrote files, and cannot be finished:`;
        if (other.length) throw new Error(`${stuck} these files match neither the last commit nor the interrupted one ${pending.commit}. They can be incomplete, or edited since. They were left as they are. Save any edits elsewhere, restore the files with \`git restore --staged --worktree\` there or delete new ones, then try again:\n${other.join("\n")}`);
        const head = gitText(root, ["rev-parse", "HEAD"]);
        if (privateBranch(root) !== ref || gitText(root, ["--no-replace-objects", "rev-parse", `${pending.commit}^`]) !== head) {
          throw new Error(`${stuck} the checkout moved to another commit or branch since. Commit or restore these files there, then try again. Their content is in ${pending.commit}:\n${written.join("\n")}`);
        }
        moveToPublication(record, pending, ref, head, { entries, complete: !missing.length });
        continue;
      }
    }
    // It arrived, or nothing of it is left in the files.
    delete pending.unfinished;
    saveWorkspace(record);
  }
}

/** Publish the task on a separate branch. Never push a snapshot of the user's uncommitted edits. */
export async function publishWorkspaceBranch(id: string, thread: ProjectThread, options: PublishOptions, approved: ReadonlySet<string>, signal?: AbortSignal): Promise<PublishOutcome> {
  if (options.openPr && (thread.managed || options.checkpoint)) throw new Error("Only ordinary threads can open PRs for finished work.");
  const description = publishCommitMessage(thread, options);
  return withWorkspaceLock(id, async (record) => {
    assertManagedCleanup(record);
    assertWorkspaceAvailable(record);
    if (record.kind !== "task" || isWorkspaceFinalized(record) || record.integrationCommit) throw new Error(`Workspace ${id} already has an integration; finish that instead of publishing.`);
    const root = record.destinationRoot;
    // New publications live beside the reference checkout. Resume old private-branch
    // publications in place, including any interrupted move of the checkout.
    const checkoutRef = namedBranch(root);
    const taskScoped = !record.threadBranch || record.threadBranch.ref !== checkoutRef;
    const publishers = (taskScoped ? [record] : listWorkspaces()).filter(item => item.kind === "task" && item.threadBranch && sameSessionFile(item.sourceSessionFile, record.sourceSessionFile))
      .sort((left, right) => right.threadBranch!.updatedAt.localeCompare(left.threadBranch!.updatedAt));
    const ownRef = taskScoped ? undefined : checkoutRef;
    if (checkoutRef && privateBranch(root) !== checkoutRef) throw new Error(`The private checkout ${root} is not on its own branch. Return to it with \`git switch ${basename(root)}\` there, then publish again. Nothing was pushed.`);
    // A private checkout keeps its branch when a handoff gives it to another thread.
    const here = ownRef ? listWorkspaces().filter((item) => item.kind === "task" && item.destinationRoot === root && item.threadBranch?.ref === ownRef)
      .sort((left, right) => right.threadBranch!.updatedAt.localeCompare(left.threadBranch!.updatedAt)) : publishers.filter((item) => item.destinationRoot === root);
    const previous = here[0]?.threadBranch!.remote;
    const accepted = await publicationRemote(root, thread.repos, isManagedCheckout(root), previous, signal);
    // The same Git remote can point to another repository now. Its branch is a different one, also where only the host differs.
    const sameNow = ({ at }: ThreadBranch): boolean => at === accepted.at;
    const own = openBranch(record);
    // The record holds one branch, and nothing else knows of it.
    if (own && !sameNow(own)) throw new Error(`This workspace published ${own.ref} to ${own.at}, but the Git remote ${accepted.remote} now points to ${accepted.at}. Point it back to continue, or integrate this workspace and publish from a new one. Nothing was pushed.`);
    const earlier = here.filter(({ threadBranch }) => sameNow(threadBranch!));
    const last = earlier[0]?.threadBranch;
    // The thread or its project can have another name by now. The recorded one also finds a branch that was published from
    // another checkout, or before the Git remote was changed, so that it is refused below instead of doubled.
    const recorded = last ?? publishers.find(({ threadBranch }) => sameNow(threadBranch!))?.threadBranch ?? here[0]?.threadBranch;
    if (ownRef && recorded && recorded.ref !== ownRef) throw new Error(`This thread already publishes ${recorded.ref} from another checkout of this repository. Continue there. Nothing was pushed.`);
    // Only the position on the remote carries over. What became of the work is each workspace's own.
    const branch: ThreadBranch = { ...accepted, ref: recorded?.ref ?? ownRef ?? threadBranchRef({ name: thread.name, threadId: randomUUID() }), updatedAt: last?.updatedAt ?? "",
      ...(last?.published ? { published: last.published } : {}), ...(last?.attempts ? { attempts: last.attempts } : {}) };
    const { remote, ref } = branch;
    const save = () => {
      branch.updatedAt = new Date().toISOString();
      record.threadBranch = branch;
      saveWorkspace(record);
    };
    const settle = (live: string | undefined): boolean => {
      const arrived = branch.attempts?.find(({ commit }) => commit === live);
      if (arrived) {
        branch.published = arrived;
        delete branch.attempts;
        save();
      }
      return !!arrived;
    };

    const { heads, target } = await remoteHeads(root, remote, signal);
    if (ref === target) throw new Error(`${ref} is the default branch of ${remote}. Nothing was pushed.`);
    const github = options.openPr ? await githubRepository(gitText(root, ["remote", "get-url", "--", remote]), signal) : undefined;
    if (github && (github !== await githubRepository(`https://${accepted.at}`, signal) || !target || !heads.has(target))) {
      throw new Error("Cannot verify the GitHub remote and default branch. Nothing was pushed.");
    }
    const finish = async (status: "published" | "unchanged", commit: string): Promise<PublishOutcome> => {
      if (github && target) {
        const pr = await openPullRequest(github, { head: ref.slice(11), base: target.slice(11), commit }, description, signal);
        if (pr.state !== "OPEN") throw new Error("GitHub did not return an open pull request.");
        await fetchBranches(root, remote, [target], signal);
        // From Git: the base that GitHub reports for a PR can stay behind when the branch moves.
        branch.pr = { number: pr.number, url: pr.url, target, base: heads.get(target)!, sourceTree: snapshot.tree };
        save();
      }
      return { status, remote, ref, commit };
    };
    const live = heads.get(ref);
    if (!settle(live) && live !== undefined && live !== branch.published?.commit) {
      const other = publishers.find(({ threadBranch }) => [threadBranch!.published, ...threadBranch!.attempts ?? []].some((push) => push?.commit === live));
      if (other?.destinationRoot === root && !sameNow(other.threadBranch!)) throw new Error(`${ref} on ${remote} has work that this thread published to ${other.threadBranch!.at}, but ${remote} now points to ${accepted.at}. Point it back to continue there, or delete that branch on ${remote} to start a new one. Nothing was pushed.`);
      if (other) throw new Error(`This thread already publishes ${ref} from another checkout of this repository: ${other.destinationRoot}. Continue there. Nothing was pushed.`);
      throw new Error(`${ref} on ${remote} was changed by someone else. It was not overwritten and nothing was pushed.`);
    }
    // Deleted on the remote: start it again, as if nothing had been published.
    if (live === undefined) delete branch.published;
    // Also those of another session: a handoff moves a workspace, but not the thread's earlier ones.
    for (const other of listWorkspaces().filter((item) => item.destinationRoot === root && openBranch(item)?.ref === ref)) {
      const item = other.threadBranch!;
      if (!sameNow(item)) continue;
      // Listed by the same name from now on, so that all work on the branch counts.
      const rename = item.repo !== accepted.repo;
      const gone = live === undefined && other.id !== id && !item.attempts?.length;
      if (rename) item.repo = accepted.repo;
      if (gone) item.closed = "deleted";
      if (rename || gone) saveWorkspace(other);
    }

    if (ownRef) {
      if (commitDestination(root).branch !== ref) throw new Error(`${root} is no longer on ${ref}. Nothing was pushed.`);
      finishPublications(record, ref);
    }
    const base = gitText(root, ["--no-replace-objects", "rev-parse", "--verify", ownRef ? "HEAD" : `${record.baselineCommit}${record.startedFrom ? "" : "^"}`]);
    if (ownRef && live !== undefined && !isAncestor(root, live, base)) throw new Error(`The local branch in ${root} no longer contains ${live}, which is published on ${ref}. Nothing was pushed.`);
    const snapshot = captureWorktreeSnapshot(record, `publish-${randomUUID()}`);
    let tree: string, next: { commit: string; tree: string }, keepSnapshot = false;
    try {
      if (github && changedIgnoredFiles(record, snapshot.tree).length) throw new Error("Ignored changes cannot be included in a PR. Resolve them before publishing.");
      const { mergedTree, diagnostics } = mergeTree(record, { tree: gitText(root, ["--no-replace-objects", "rev-parse", "--verify", `${base}^{tree}`]) }, snapshot.tree, plainMerge(root));
      if (!mergedTree) return { status: "conflict", diagnostics: diagnostics ?? "Git reported a merge conflict.", privateCheckout: !!ownRef };
      tree = mergedTree;
      for (const { path } of record.includedIgnoredFiles ?? []) {
        if (gitBuffer(root, ["--no-replace-objects", "ls-tree", "-r", "-z", tree, "--", path]).length > 0) throw new Error(`Included ignored file became tracked in the workspace: ${path}. Nothing was pushed.`);
      }
      const message = `${description}\n\nUbipi-Workspace: ${id}\n`
        + (record.sourceSessionFile ? `Ubipi-Thread: ${basename(record.sourceSessionFile, ".jsonl")}\n` : "")
        + (ownRef && record.reverts ? `Ubipi-Reverts: ${record.reverts.commit}\n` : "")
        + (isNamedThreadBranch(ref) ? `Ubipi-Branch: ${ref}\n` : "");
      // A checkpoint can reuse the current tree. Finished publication must record its message, even after a same-tree checkpoint.
      const made = ownRef ? recordedCommits(root) : undefined;
      const reusable = (commit: string) => (!made || made.has(commit)) && (options.checkpoint === true || threadCommitHasMessage(root, commit, message));
      const sameTree = (commit: string) => gitText(root, ["--no-replace-objects", "rev-parse", "--verify", `${commit}^{tree}`]) === tree;
      if (branch.published?.tree === tree && (!ownRef || branch.published.commit === base) && reusable(branch.published.commit)) {
        if (own?.pr && own.published?.commit === branch.published.commit) branch.pr = own.pr;
        save();
        return finish("unchanged", branch.published.commit);
      }

      const commits = (await unpushedCommits(root, remote, base, heads, signal)).filter(({ oid }) => !made?.has(oid));
      if (commits.some(({ oid }) => !approved.has(oid))) return { status: "unpushed", remote, ref, commits };
      checkCancellation(signal);
      // An earlier push failed after this commit was put on the private branch.
      const repeated = ownRef && sameTree(base) && reusable(base);
      next = repeated ? { commit: base, tree } : commitThreadBranch(root, branch, ownRef ? [base] : separateParents(root, branch.published, base), tree, message);
      if (ownRef && !repeated) {
        const { written, other } = publicationFiles(root, next.commit), edited = [...written, ...other];
        if (edited.length) throw new Error(`Nothing was pushed: the private checkout ${root} has uncommitted edits to files that this publish changes. They are never overwritten. Commit them or move them away first:\n${edited.join("\n")}`);
      }
      // Saved first, so that a push whose reply is lost is recognized by the next call.
      updateRef(root, snapshotRef(id, "thread-branch"), next.commit);
      branch.attempts = [...(branch.attempts ?? []).filter(({ commit }) => commit !== next.commit), next];
      if (ownRef && !repeated) {
        const all = record.publications ?? [], kept = all.filter(({ commit }) => isAncestor(root, commit, base)), dropped = all.filter((item) => !kept.includes(item));
        record.publications = [...kept, { commit: next.commit, sourceTree: snapshot.tree, sourceRef: snapshot.ref }];
        keepSnapshot = true;
        save();
        for (const { sourceRef } of dropped) deleteRef(root, sourceRef);
        try { moveToPublication(record, record.publications.at(-1)!, ref, base); }
        catch (error) {
          throw new Error(`Nothing was pushed: the private checkout ${root} could not move to the new commit. Uncommitted edits there to the same files are never overwritten. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
      } else save();
    } finally { if (!keepSnapshot) deleteRef(root, snapshot.ref); }
    try { await pushThreadBranch(root, branch, next.commit, live, signal); }
    catch (error) {
      const now = (await remoteHeads(root, remote, signal)).heads.get(ref);
      if (!settle(now)) {
        if (live !== undefined && now === undefined) throw new Error(`${ref} was deleted from ${remote} meanwhile, so nothing was pushed. Publish again.`);
        throw error;
      }
      // An earlier push whose outcome was unknown arrived first, so the remote refused this one.
      if (branch.published?.commit !== next.commit) {
        throw new Error(`This state was not published: an earlier push arrived first, and ${ref} is at ${branch.published?.commit}. Publish again to continue from there.`);
      }
    }
    settle(next.commit);
    return finish("published", next.commit);
  }, signal, true);
}

/** The publication excludes any personal edits in the baseline. Keep the exact source tree as well as the published commit. */
export async function mergeWorkspacePr(id: string, thread: ProjectThread, signal: AbortSignal,
  approve: (title: string, diff: string) => Promise<void>, authorize: () => Promise<void>): Promise<{ record: WorkspaceRecord; text: string }> {
  if (thread.managed) throw new Error("Only the coordinator may merge managed work.");
  return withWorkspaceLock(id, async record => {
    assertManagedCleanup(record);
    assertWorkspaceAvailable(record);
    const { destinationRoot: root, threadBranch: branch } = record;
    const pr = branch?.pr;
    if (record.kind !== "task" || record.integrationCommit || isWorkspaceFinalized(record) && !pr?.mergeCommit || !branch?.published || !pr || branch.attempts?.length) {
      throw new Error("Use open_pr on the finished task workspace first.");
    }
    const { remote, ref, published: { commit } } = branch;
    const { target, base, number } = pr;
    const repo = await githubRepository(`https://${branch.at}`, signal);
    const expected = { number, head: ref.slice(11), base: target.slice(11), commit };
    const current = (requireReview: boolean) => {
      const snapshot = captureWorktreeSnapshot(record, "pr-current");
      try {
        if (snapshot.tree !== pr.sourceTree) throw new Error("Workspace changed since open_pr. Publish the correction with open_pr first.");
        const ignored = changedIgnoredFiles(record, snapshot.tree);
        if (ignored.length) throw new Error("GitHub cannot include ignored file edits. Resolve ignored changes before merging.");
        const review = record.independentReview;
        if (requireReview && (getReviewMode() === "required" || (getReviewMode() === "auto" && review))) {
          assertReviewPass(record, snapshot.tree, ignored);
        }
      } finally { deleteRef(root, snapshot.ref); }
    };
    const refs = async () => {
      if ((await publicationRemote(root, thread.repos, isManagedCheckout(root), remote, signal)).at !== branch.at
        || await githubRepository(gitText(root, ["remote", "get-url", "--", remote]), signal) !== repo) throw new Error("The published repository changed.");
      const live = await remoteHeads(root, remote, signal);
      if (live.target !== target || target === ref || !live.heads.has(target)) throw new Error("The default branch changed.");
      return live.heads;
    };
    const checkOpen = async () => {
      const live = await refs();
      if (live.get(ref) !== commit || live.get(target) !== base) throw new Error("The PR head or base changed. Recheck the changes and use open_pr again.");
    };
    const inspect = async () => {
      const result = await viewPullRequest(repo, { ...expected, url: pr.url }, signal);
      if (result.url !== pr.url || result.state === "CLOSED" || result.draft) throw new Error("The expected PR changed, was closed or is a draft.");
      return result;
    };
    let result = await inspect();
    const git = (...args: string[]) => gitText(root, ["--no-replace-objects", ...args]);
    if (result.state === "OPEN") {
      current(true);
      await checkOpen();
      await fetchBranches(root, remote, [target], signal);
      const diff = git("diff", "--no-color", "--no-ext-diff", "--no-textconv", `${base}...${commit}`, "--");
      await approve(`Merge ${pr.url} at ${commit} into ${target} at ${base}?`, diff);
      result = await inspect();
      if (result.state === "OPEN") {
        await checkOpen();
        await authorize();
        current(true);
        signal.throwIfAborted();
        result = await mergePullRequest(repo, expected);
      }
    }
    if (result.state !== "MERGED") throw new Error("GitHub has not confirmed the merge.");
    const merge = result.mergeCommit;
    await refs();
    await fetchBranches(root, remote, [target], signal);
    const tip = (await refs()).get(target)!;
    if (!isAncestor(root, merge, tip) || git("show", "--no-patch", "--no-show-signature", "--format=%P", merge) !== `${base} ${commit}`) {
      throw new Error(`GitHub reports ${pr.url} merged but the default branch or merge parents differ. Reconcile before continuing. Workspace retained.`);
    }
    // GitHub already merged the exact publication. Cleanup must protect local edits, not authorize a second merge.
    current(false);
    pr.mergeCommit = merge;
    record.integration = "applied";
    record.lifecycle = "integration_pending";
    saveWorkspace(record);
    let local = "Local checkout left unchanged.";
    try {
      const destination = commitDestination(root);
      if ((destination.branch === target || destination.branch === privateBranch(root)) && isAncestor(root, destination.head, merge) && !git("status", "--porcelain", "--untracked-files=normal")) {
        fastForward(root, destination.branch, destination.head, merge);
        local = "Local checkout fast-forwarded.";
      }
    } catch { local = "Could not fast-forward. Check local Git status."; }
    return { record, text: `GitHub confirmed ${pr.url} merged as ${merge}. ${local}` };
  }, signal, true);
}

/** A thread's remote branch with every workspace that published to it, newest first. They are kept or deleted together.
 * `repo` is for people: the project's name for the repository, and where the branch really is if the host differs. */
export type PublishedBranch = { repo: string; ref: string; commit: string; merged: boolean; records: WorkspaceRecord[] };

/** Integration makes a new commit, so it decides where there is one: publishing ends when integration starts, so the integrated
 * state is never older than the published one. Otherwise the published commit itself must have landed, with no push left that may
 * still arrive. Undone, reverted, uncommitted or unpushed work is not merged. */
function publishedWorkMerged({ destinationRoot: root, integrationCommit, threadBranch }: WorkspaceRecord, threadRefs = threadBranchRefs(root)): boolean {
  const merged = (commit: string, branch?: string) => commitMerged(root, commit, threadBranch?.remote, branch, threadRefs);
  try {
    if (integrationCommit) return integrationCommit.status === "published" && !integrationCommit.undo && merged(integrationCommit.oid, privateBranch(root) ? undefined : integrationCommit.branch);
    return !!threadBranch?.published && !threadBranch.attempts?.length && (!!threadBranch.pr?.mergeCommit || merged(threadBranch.published.commit));
  } catch { return false; }
}
const threadBranchRefs = (root: string): Set<string> => new Set(listWorkspaces().flatMap((item) => item.destinationRoot === root && item.threadBranch ? [item.threadBranch.ref] : []));

const openBranch = ({ threadBranch }: WorkspaceRecord): ThreadBranch | undefined => threadBranch?.closed ? undefined : threadBranch;
/** Whether two branches of one checkout are the same one. The project can list a repository by another URL meanwhile. */
const sameBranch = (left: ThreadBranch, right: ThreadBranch): boolean => left.ref === right.ref && left.at === right.at;

/** The branches that these workspaces published and that are still on the remote, as far as this host knows. */
export function publishedBranches(records: WorkspaceRecord[]): PublishedBranch[] {
  const branches: WorkspaceRecord[][] = [];
  for (const record of records.filter(openBranch)) {
    const group = branches.find(([first]) => first!.destinationRoot === record.destinationRoot && sameBranch(first!.threadBranch!, record.threadBranch!));
    if (group) group.push(record);
    else branches.push([record]);
  }
  return branches.map((group) => {
    group.sort((left, right) => right.threadBranch!.updatedAt.localeCompare(left.threadBranch!.updatedAt));
    const { repo, at, ref, published, attempts } = group[0]!.threadBranch!;
    return { repo: sameRepository(repo, `https://${at}`) ? repo : `${repo}, at ${at}`, ref, commit: (published ?? attempts!.at(-1)!).commit, merged: group.every((record) => publishedWorkMerged(record)), records: group };
  });
}

/** Skips a workspace that published again after `records` was read. */
async function updateBranches(records: WorkspaceRecord[], update: (branch: ThreadBranch, index: number) => void): Promise<void> {
  await withDestinationLock(records[0]!.destinationRoot, undefined, async () => {
    for (const [index, { id, threadBranch }] of records.entries()) {
      const record = loadWorkspace(id);
      if (record?.threadBranch?.updatedAt !== threadBranch!.updatedAt) continue;
      update(record.threadBranch, index);
      saveWorkspace(record);
    }
  });
}

/** Delete the remote branches of this checkout whose published work is all merged, or was given up by the user. Failures are
 * recorded and tried again by the next call. The network is used without the destination lock, so nothing waits for it.
 * Returns what became of each branch it tried, by workspace. */
export async function deleteFinishedBranches(root: string): Promise<Map<string, BranchDeletion>> {
  const outcomes = new Map<string, BranchDeletion>();
  const open = listWorkspaces().filter((record) => record.destinationRoot === root && openBranch(record));
  for (const { records } of publishedBranches(open)) {
    const merged = records.map((record) => publishedWorkMerged(record));
    if (records.some(({ threadBranch }, index) => !!threadBranch!.merged !== merged[index])) {
      await updateBranches(records, (branch, index) => { branch.merged = merged[index]!; });
    }
    if (!records.every(({ threadBranch }, index) => merged[index] || threadBranch!.abandoned)) continue;
    const outcome = await deleteThreadBranch(root, records[0]!.threadBranch!).catch(() => undefined);
    if (outcome) for (const { id } of records) outcomes.set(id, outcome);
    await updateBranches(records, (item) => {
      if (outcome === "deleted" || outcome === "moved") item.closed = outcome;
      else item.deletionFailedAt = new Date().toISOString();
    });
  }
  return outcomes;
}

/** The user agreed to delete a branch although its work is not merged. Without an outcome it could not be deleted now. Unless it is closed, it is tried again later. */
export async function abandonBranch({ records }: PublishedBranch): Promise<BranchDeletion | undefined> {
  await updateBranches(records, (branch) => { branch.abandoned = true; });
  return (await deleteFinishedBranches(records[0]!.destinationRoot)).get(records[0]!.id);
}

function assertCommitSettled(record: WorkspaceRecord): void {
  if (record.integrationCommit?.undo?.status === "prepared") {
    throw new Error("Resume the recorded undo with action=undo before discarding its workspace or deleting its thread.");
  }
  if (record.integrationCommit?.status === "prepared") {
    throw new Error("Recover the recorded integration commit before discarding its workspace or deleting its thread. Destination files or the branch may already have changed; discard is not commit undo.");
  }
}

function assertCommittedWorktree(record: WorkspaceRecord): void {
  const expected = record.integrationCommit!.afterTree;
  const snapshot = captureSnapshot(record.destinationRoot, record.id, `publication-${randomUUID()}`, expected);
  try {
    assertSnapshotTree(record.destinationRoot, expected, snapshot.tree, "Destination files changed during commit publication; inspect the retained attempt before retrying.");
  } finally { deleteRef(record.destinationRoot, snapshot.ref); }
}

async function resumeWorkspaceCommit(record: WorkspaceRecord, signal?: AbortSignal): Promise<WorkspaceRecord> {
  const plan = record.integrationCommit!, review = record.integrationReview;
  if (!review) throw new Error("Interrupted commit has no saved integration comparison; inspect its recovery metadata.");
  const paths = [...review.files.map(file => file.path), ...(record.integrationIgnoredChanges ?? []).map(file => file.path)]
    .map(path => join(record.destinationRoot, path));
  await withMutationQueues(paths, async () => {
    checkCancellation(signal);
    const source = captureWorktreeSnapshot(record, `recovery-source-${randomUUID()}`);
    try {
      assertSnapshotTree(record.worktreePath, plan.sourceTree, source.tree, "Workspace changed after commit preparation; preserve the newer edits before recovering this integration.");
    } finally { deleteRef(record.worktreePath, source.ref); }
    const snapshot = captureSnapshot(record.destinationRoot, record.id, `recovery-${randomUUID()}`, plan.afterTree);
    try {
      if (snapshot.tree !== plan.beforeTree && snapshot.tree !== plan.afterTree) {
        assertSnapshotTree(record.destinationRoot, plan.afterTree, snapshot.tree, "Interrupted integration has partial or newer destination edits; inspect the saved comparison before continuing. No patch was reapplied.");
      }
      if (snapshot.tree === plan.beforeTree && (review.applied || snapshot.head !== plan.parent || snapshot.indexFingerprint !== plan.indexBefore)) {
        throw new Error("Interrupted integration no longer matches its original unapplied state; refusing to reapply it.");
      }
      for (const file of record.integrationIgnoredChanges ?? []) {
        if (regularFileHash(record.worktreePath, file.path) !== file.hash) throw new Error(`Ignored source changed since the recorded attempt: ${file.path}`);
      }
      const ignoredChanges = changedIgnoredFiles(record);
      const plannedIgnored = new Map((record.integrationIgnoredChanges ?? []).map(file => [file.path, file.hash]));
      if (ignoredChanges.length !== plannedIgnored.size || ignoredChanges.some(file => plannedIgnored.get(file.path) !== file.hash)) {
        throw new Error("Included ignored files changed after commit preparation; preserve those newer edits before recovering this integration.");
      }
      if (record.kind === "task" && getReviewMode() === "required") assertReviewPass(record, plan.sourceTree, ignoredChanges);
      publishWorkspaceCommit(record.destinationRoot, plan, () => saveWorkspace(record), () => {
        if (snapshot.tree === plan.beforeTree) {
          gitBuffer(record.destinationRoot, ["apply", "--check", "--binary", "--whitespace=nowarn", record.applicationPatchPath], { may: ["store"] });
          gitBuffer(record.destinationRoot, ["apply", "--binary", "--whitespace=nowarn", record.applicationPatchPath], { may: ["files", "store"] });
        }
        review.applied = true;
        saveWorkspace(record);
        for (const file of ignoredChanges) {
          copyIgnoredFile(record, file);
          if (!review.ignoredFiles.includes(file.path)) review.ignoredFiles.push(file.path);
          saveWorkspace(record);
        }
        assertCommittedWorktree(record);
      });
      plan.status = "published";
      record.integration = "applied";
      record.lifecycle = "integration_pending";
      delete record.integrationReason;
      saveWorkspace(record);
    } finally { deleteRef(record.destinationRoot, snapshot.ref); }
  });
  return record;
}

function assertUndoContext(record: WorkspaceRecord, cwd: string): void {
  const root = findGitRoot(cwd);
  if (!root || workspaceForContext(cwd) || canonicalPath(root) !== canonicalPath(record.destinationRoot)) {
    throw new Error("Undo must run from the integration's origin checkout, outside an active workspace.");
  }
  if (record.kind !== "task" || !isWorkspaceFinalized(record) || !record.integrationCommit) {
    throw new Error("Undo requires a finalized, committed task integration.");
  }
}

export async function previewWorkspaceUndo(id: string, cwd: string, signal?: AbortSignal): Promise<WorkspaceUndoPreview> {
  return withWorkspaceLock(id, async record => {
    assertUndoContext(record, cwd);
    return previewCommitUndo(record.destinationRoot, record.integrationCommit!);
  }, signal);
}

export async function undoWorkspaceIntegration(input: {
  id: string; cwd: string; reason: string; expected: WorkspaceUndoPreview;
}, signal?: AbortSignal): Promise<WorkspaceRecord> {
  if (!input.reason.trim() || input.reason.includes("\0") || Buffer.byteLength(input.reason) > 8192) throw new Error("An undo reason is required (maximum 8 KiB, no NUL bytes).");
  return withWorkspaceLock(input.id, async record => {
    assertUndoContext(record, input.cwd);
    const commit = record.integrationCommit!;
    const paths = input.expected.files.map(path => join(record.destinationRoot, path));
    return withMutationQueues(paths, async () => {
      checkCancellation(signal);
      commit.undo = prepareCommitUndo(record.destinationRoot, commit, workspaceArtifactDir(record.id), input.reason, input.expected);
      saveWorkspace(record);
      // Same durable branch/index publication protocol as integration, with the
      // direction reversed. Never replay a task patch or change working files.
      publishWorkspaceCommit(record.destinationRoot, commit.undo, () => saveWorkspace(record), () => {
        previewCommitUndo(record.destinationRoot, commit);
      });
      commit.undo.status = "completed";
      commit.status = "undone";
      saveWorkspace(record);
      return record;
    });
  }, signal, true);
}

function assertRevertTarget(root: string, workspaceId: string, exceptId?: string): WorkspaceRecord {
  const target = loadWorkspace(workspaceId), commit = target?.integrationCommit;
  if (!target || target.kind !== "task" || canonicalPath(target.destinationRoot) !== canonicalPath(root)
    || commit?.status !== "published" || commit.undo || !isWorkspaceFinalized(target)) {
    throw new Error("Revert requires a successfully committed task integration in this destination repository.");
  }
  commitDestination(root);
  if (gitResult(root, ["merge-base", "--is-ancestor", commit.oid, "HEAD"]).status !== 0) {
    throw new Error("The recorded integration commit is not in the current branch's history.");
  }
  const parents = gitText(root, ["rev-list", "--parents", "-n", "1", commit.oid]).split(" ");
  if (parents.length !== 2 || parents[1] !== commit.parent) throw new Error("Recorded integration commit does not match its saved parent.");
  for (const other of listWorkspaces()) {
    if (other.id === exceptId || other.reverts?.commit !== commit.oid || canonicalPath(other.destinationRoot) !== canonicalPath(root)) continue;
    if (other.retained && !isWorkspaceFinalized(other)) throw new Error(`A reversal is already being prepared in workspace ${other.id}. Resume or discard it first.`);
    if (other.integrationCommit?.status === "published" && gitResult(root, ["merge-base", "--is-ancestor", other.integrationCommit.oid, "HEAD"]).status === 0) {
      throw new Error(`This integration already has a recorded revert: ${other.integrationCommit.oid}`);
    }
  }
  return target;
}

/** Prepare a reversal against the current checkout, never reset its branch or
 * replay a historical whole-file snapshot over later work. */
export async function createRevertWorkspace(input: {
  workspaceId: string; destinationCwd: string; externalProject?: boolean; sourceSessionFile: string; reason: string;
}, signal?: AbortSignal): Promise<WorkspaceRecord> {
  const root = findGitRoot(input.destinationCwd);
  if (!root || workspaceForContext(input.destinationCwd)) throw new Error("Prepare a revert from the origin checkout, outside any active workspace.");
  if (!input.reason.trim() || input.reason.includes("\0") || Buffer.byteLength(input.reason) > 8192) throw new Error("A revert reason is required (maximum 8 KiB, no NUL bytes).");
  return withWorkspaceLock(input.workspaceId, async () => {
    checkCancellation(signal);
    const target = assertRevertTarget(root, input.workspaceId);
    const commit = target.integrationCommit!;
    const record = createWorkspaceLocked({ kind: "task", destinationCwd: input.destinationCwd, externalProject: input.externalProject,
      sourceSessionFile: input.sourceSessionFile, label: `revert-${commit.oid.slice(0, 8)}` }, root);
    record.reverts = { workspaceId: target.id, commit: commit.oid, reason: input.reason.trim(), prepared: false };
    saveWorkspace(record);
    // Reverse only this commit's delta; later compatible edits survive.
    const result = runMergeTree(root, commit.oid, record.baselineTree, record.baselineCommit, commit.parent);
    if (result.status !== 0) {
      record.lifecycle = "conflicted";
      record.integration = result.status === 1 ? "conflict" : "failed";
      record.integrationReason = result.stdout.toString("utf8") + result.stderr.toString("utf8");
      writeFileSync(record.conflictPath, record.integrationReason);
      saveWorkspace(record);
      return record;
    }
    const tree = mergedTreeId(result.stdout.toString("utf8"));
    const patch = gitBuffer(root, ["diff", "--binary", "--full-index", record.baselineTree, tree]);
    if (!patch.length) {
      record.integration = "failed";
      record.integrationReason = "The recorded change is already absent; no revert was prepared.";
      saveWorkspace(record);
      return record;
    }
    gitBuffer(record.worktreePath, ["apply", "--binary", "--whitespace=nowarn", "-"], { input: patch, may: ["files", "store"] });
    record.reverts.prepared = true;
    snapshotWorkspaceResult(record);
    return record;
  }, signal, true);
}

function cleanupGitDirectory(record: WorkspaceRecord): string {
  const visited = new Set<string>();
  let current: WorkspaceRecord | undefined = record;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    for (const path of [current.worktreePath, current.destinationRoot]) {
      if (!existsSync(path)) continue;
      // Not from Git: the answer becomes writable, and Git follows a planted commondir.
      try { return gitDirectories(canonicalPath(path)).common; } catch { /* Try the other one. */ }
    }
    // Older records can outlive both their worktree and their parent worktree.
    current = current.parentWorkspaceId ? loadWorkspace(current.parentWorkspaceId) : undefined;
  }
  throw new Error(`Could not locate the Git repository for ${record.label}.`);
}

export async function removeWorkspace(id: string, finalLifecycle: "integrated" | "discarded", sessionDeletion = false): Promise<WorkspaceRecord> {
  return withWorkspaceLock(id, async (record) => {
    assertManagedCleanup(record);
    assertCommitSettled(record);
    if (!record.retained && record.lifecycle !== "cleanup_failed") return record;
    if (sessionDeletion && record.retained) {
      assertWorkspaceAvailable(record);
      if (isWorkspaceFinalized(record)) {
        // Preserve the recorded integration snapshot and patch. A retained,
        // finalized worktree may have acquired new edits after failed cleanup.
        const current = captureWorktreeSnapshot(record, "deletion-check-" + randomUUID());
        try {
          if (current.tree !== record.resultTree) throw new Error(`Finalized workspace ${record.label} has newer changes; preserve them before deleting its thread.`);
        } finally { deleteRef(record.worktreePath, current.ref); }
      } else snapshotWorkspaceResult(record);
      // Capture/check and forced removal share the destination lock and have no
      // intervening await, so another managed writer cannot change the bytes.
    }
    // Integration may have won while a discard was waiting for the lock.
    // Cleanup must not relabel an already applied contribution as discarded.
    const lifecycle = isWorkspaceFinalized(record) ? "integrated" : finalLifecycle;
    if (lifecycle === "integrated" && !isWorkspaceFinalized(record)) {
      throw new Error(`Workspace ${id} has not been integrated.`);
    }
    if (lifecycle === "discarded" && !sessionDeletion && record.retained && record.discardUnconfirmed) {
      // The files can have changed since the first check, above all when a restart came in between.
      let safe = false;
      try { safe = discardLosesNothing(snapshotWorkspaceResult(record)); } catch { /* Keep what cannot be captured. */ }
      if (!safe) {
        record.lifecycle = "active";
        delete record.discardUnconfirmed;
        saveWorkspace(record);
        return record;
      }
    }
    return removeWorkspaceLocked(record, lifecycle);
  }, undefined, true);
}

// History has already been saved and reloaded. Fence re-entry into these worktrees
// without closing prompt or Bash admission in the surviving workspace.
export function assertHistoryWorkspaceAvailable(cwd: string): void {
  for (const path of historyCleanup.values()) {
    if (pathInside(path, cwd)) throw new Error(`Worktree cleanup is pending: ${path}`);
  }
}

export async function cleanupDeletedHistoryWorktrees(records: WorkspaceRecord[], activeCwd: string, warn: (message: string) => void): Promise<void> {
  const selected = records.filter(record => !historyCleanup.has(record.id));
  for (const record of selected) historyCleanup.set(record.id, record.worktreePath);
  for (const prior of selected) {
    try {
      const cleaned = await withWorkspaceLock(prior.id, async (record) => {
        assertManagedCleanup(record);
        assertCommitSettled(record);
        if (!record.retained && record.lifecycle !== "cleanup_failed") return record;
        if (pathInside(record.worktreePath, activeCwd)) throw new Error("Worktree still contains the active directory; keeping it.");
        assertRepositoryIdle([record.worktreePath]);
        if (record.retained) {
          assertWorkspaceAvailable(record);
          if (isWorkspaceFinalized(record)) {
            const check = await captureDiscardSnapshot(record, "deletion-check-" + randomUUID());
            try {
              if (check.tree !== record.resultTree) throw new Error("Finalized worktree has newer changes; preserve them before removal.");
            } finally { deleteRef(record.worktreePath, check.ref); }
          } else {
            const result = await captureDiscardSnapshot(record, "result");
            const patch = await gitAsync(record.worktreePath, ["diff", "--binary", "--full-index", "--unified=3", record.baselineTree, result.tree]);
            const changedFiles = await gitAsync(record.worktreePath, ["diff", "--no-renames", "--name-only", "-z", record.baselineTree, result.tree]);
            await writeFile(record.resultPatchPath, patch);
            record.changedFiles = splitNul(changedFiles);
            record.resultCommit = result.commit;
            record.resultTree = result.tree;
            record.resultRef = result.ref;
            saveWorkspace(record);
          }
        }
        assertRepositoryIdle([record.worktreePath]);
        return removeWorkspaceLocked(record, isWorkspaceFinalized(record) ? "integrated" : "discarded");
      });
      if (cleaned.lifecycle === "cleanup_failed") throw new Error(cleaned.integrationReason ?? cleaned.worktreePath);
    } catch (error) {
      warn(`History was updated, but could not finish cleanup of ${prior.label} (${prior.worktreePath}): ${String(error)}`);
    } finally {
      historyCleanup.delete(prior.id);
    }
  }
}

async function removeWorkspaceLocked(record: WorkspaceRecord, finalLifecycle: "integrated" | "discarded"): Promise<WorkspaceRecord> {
  try {
    if (retainedChildWorkspaces(record.id).length > 0) {
      throw new Error(`Join or discard child workspaces before removing ${record.label}.`);
    }
    // Cleanup only needs the shared repository, not the integration destination.
    const gitDir = cleanupGitDirectory(record);
    if (record.retained && existsSync(record.worktreePath)) {
      succeeded(gitDir, ["worktree", "remove", record.worktreePath], await removeWorktreeAsync(gitDir, record.worktreePath, gitOptions()));
    } else await rm(removedPath(record.worktreePath), { recursive: true, force: true });
    record.retained = false;
    record.lifecycle = finalLifecycle;
    saveWorkspace(record);
    deleteRef(gitDir, record.baselineRef);
    deleteRef(gitDir, record.resultRef);
    for (const { sourceRef } of record.publications ?? []) deleteRef(gitDir, sourceRef);
    const reviewPrefix = snapshotRef(record.id, "review") + "-";
    for (const ref of gitText(gitDir, ["for-each-ref", "--format=%(refname)", dirname(reviewPrefix)]).split("\n")) {
      if (ref.startsWith(reviewPrefix)) deleteRef(gitDir, ref);
    }
    delete record.integrationReason;
  } catch (error) {
    record.lifecycle = "cleanup_failed";
    record.integrationReason = error instanceof Error ? error.message : String(error);
  }
  saveWorkspace(record);
  return record;
}

export type WorkspaceCleanup = { workspaces: number; runs: number; failed: number };

/** Owner-only retention. The server fences session admission for the entire sweep. */
export async function cleanupWorkspaces(cutoff: number, protectedSessions: string[], protectedCwds: string[]): Promise<WorkspaceCleanup> {
  if (!Number.isFinite(cutoff) || cutoff > Date.now() - 7 * 24 * 60 * 60 * 1000) throw new Error("Invalid workspace retention cutoff");
  ensureDirectories();
  const result: WorkspaceCleanup = { workspaces: 0, runs: 0, failed: 0 };
  const safeId = (id: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
  const protectedSession = (path: string | undefined) => !!path && protectedSessions.some(file => sameSessionFile(file, path));
  // lstat never follows worktree symlinks. Directory times also catch deletions.
  const inactive = (path: string, recursive = false): boolean => {
    const pending = [path];
    while (pending.length) {
      const current = pending.pop()!;
      let info: ReturnType<typeof lstatSync>;
      try { info = lstatSync(current); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      if (Math.max(info.mtimeMs, info.ctimeMs) >= cutoff) return false;
      if (recursive && info.isDirectory()) for (const name of readdirSync(current)) pending.push(join(current, name));
    }
    return true;
  };
  type CleanupRun = { id: string; path: string; parentSessionFile?: string; childSessionFile?: string; workspaceId?: string;
    ownerPid?: number; settled: boolean; cleanupError: boolean };
  const runs = new Map<string, CleanupRun>();
  const runsRoot = join(WORKSPACE_ROOT, "runs");
  if (existsSync(runsRoot)) for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !safeId(entry.name)) continue;
    const path = join(runsRoot, entry.name);
    try {
      const data = JSON.parse(readFileSync(join(path, "status.json"), "utf8")) as Record<string, unknown>;
      if (data.runId !== entry.name) throw new Error("Invalid run record");
      const worktree = data.worktree as { workspaceId?: unknown } | null | undefined;
      runs.set(entry.name, { id: entry.name, path, parentSessionFile: typeof data.parentSessionFile === "string" ? data.parentSessionFile : undefined,
        childSessionFile: typeof data.childSessionFile === "string" ? data.childSessionFile : undefined,
        workspaceId: typeof worktree?.workspaceId === "string" ? worktree.workspaceId : undefined,
        ownerPid: typeof data.ownerPid === "number" && Number.isSafeInteger(data.ownerPid) && data.ownerPid > 0 ? data.ownerPid : undefined,
        settled: data.settled === true, cleanupError: !!data.cleanupError });
    } catch { result.failed++; }
  }
  const runExpired = (run: CleanupRun): boolean => run.settled && !run.cleanupError
    && !(run.ownerPid !== undefined && processAlive(run.ownerPid))
    && !protectedSession(run.parentSessionFile) && !protectedSession(run.childSessionFile)
    && (!run.parentSessionFile || inactive(run.parentSessionFile))
    && (!run.childSessionFile || inactive(run.childSessionFile)) && inactive(run.path, true);
  const recordExpired = (record: WorkspaceRecord): boolean => {
    if (!safeId(record.id) || !Number.isFinite(Date.parse(record.updatedAt)) || Date.parse(record.updatedAt) >= cutoff
      || record.threadBranch && !record.threadBranch.closed
      || record.managedCleanupPending || record.integrationCommit?.status === "prepared" || record.integrationCommit?.undo?.status === "prepared"
      || record.lifecycle === "integration_pending" || record.lifecycle === "discard_pending"
      || record.integrationReview && !isWorkspaceFinalized(record)
      || protectedSession(record.sourceSessionFile) || protectedSession(record.targetSessionFile)
      || protectedCwds.some(cwd => pathInside(record.worktreePath, cwd))) return false;
    if (lstatSync(record.worktreePath, { throwIfNoEntry: false })?.isSymbolicLink()
      || canonicalPath(record.worktreePath) !== canonicalPath(join(TREES_DIR, record.id))) throw new Error("Worktree is outside its managed location");
    const linkedRuns = [...runs.values()].filter(run => run.id === record.runId || run.workspaceId === record.id);
    if (record.runId && !runs.has(record.runId) && existsSync(join(runsRoot, record.runId))) return false;
    return linkedRuns.every(runExpired) && (!record.sourceSessionFile || inactive(record.sourceSessionFile))
      && (!record.targetSessionFile || inactive(record.targetSessionFile))
      && inactive(record.worktreePath, true) && inactive(join(ARTIFACTS_DIR, record.id), true);
  };
  // Remove children first, including finalized records whose ancestry locates Git.
  const records = listWorkspaces();
  const depth = (record: WorkspaceRecord): number => {
    const seen = new Set([record.id]);
    let parent = record.parentWorkspaceId;
    while (parent) {
      if (seen.has(parent)) throw new Error("Cyclic workspace ancestry");
      seen.add(parent);
      parent = records.find(record => record.id === parent)?.parentWorkspaceId;
    }
    return seen.size;
  };
  records.sort((left, right) => depth(right) - depth(left));
  for (const initial of records) {
    try {
      if (!recordExpired(initial)) continue;
      const removed = await withWorkspaceLock(initial.id, async record => {
        // Recheck activity after taking the same lock as integration and discard.
        if (!recordExpired(record) || listWorkspaces().some(child => child.parentWorkspaceId === record.id)) return false;
        assertManagedCleanup(record);
        assertCommitSettled(record);
        const gitDir = cleanupGitDirectory(record);
        if (existsSync(record.worktreePath)) succeeded(gitDir, ["worktree", "remove", record.worktreePath], removeWorktree(gitDir, record.worktreePath, gitOptions()));
        else rmSync(removedPath(record.worktreePath), { recursive: true, force: true });
        const prefix = `refs/ubipi/workspaces/${record.id}/`;
        for (const ref of gitText(gitDir, ["for-each-ref", "--format=%(refname)", prefix]).split("\n")) {
          if (ref.startsWith(prefix)) deleteRef(gitDir, ref);
        }
        rmSync(join(ARTIFACTS_DIR, record.id), { recursive: true, force: true });
        rmSync(recordPath(record.id));
        return true;
      });
      if (removed) result.workspaces++;
    } catch { result.failed++; }
  }
  for (const run of runs.values()) {
    try {
      if (listWorkspaces().some(record => record.runId === run.id || record.id === run.workspaceId) || !runExpired(run)) continue;
      rmSync(run.path, { recursive: true });
      result.runs++;
    } catch { result.failed++; }
  }
  return result;
}

function branchAt(cwd: string): string | undefined {
  const symbolic = gitTextOrUndefined(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (symbolic) {
    return symbolic;
  }
  const commit = gitTextOrUndefined(cwd, ["rev-parse", "--short", "HEAD"]);
  return commit ? `detached@${commit}` : undefined;
}

/** Check threads start from the shared clone itself, which has no branch of their own. */
export const isManagedCheckout = (root: string): boolean => basename(root) !== "clone" && pathInside(canonicalPath(REPOSITORIES_DIR), canonicalPath(root));
function managedBranch(root: string): string | undefined {
  return isManagedCheckout(root) ? branchAt(root) : undefined;
}

export function workspaceDisplayState(cwd: string, sessionFile?: string): WorkspaceDisplayState {
  const gitRoot = displayedGitRoot(cwd);
  // Git lists the main checkout first, even from nested Pi or external worktrees.
  const project = gitRoot
    ? gitTextOrUndefined(gitRoot, ["worktree", "list", "--porcelain", "-z"])?.match(/^worktree ([^\0]+)\0/)?.[1] ?? gitRoot
    : canonicalPath(cwd);
  const record = workspaceForContext(cwd, sessionFile);
  if (record) {
    return {
      id: record.id,
      kind: record.kind,
      baselineTree: record.kind === "task" ? record.baselineTree : undefined,
      name: basename(record.worktreePath),
      externalProject: record.externalProject ? basename(record.destinationRoot) : undefined,
      branch: branchAt(record.worktreePath),
      managedBranch: managedBranch(record.destinationRoot),
      path: record.worktreePath,
      cwd: canonicalPath(cwd),
      directory: record.destinationCwd,
      project,
      sessionFile,
      lifecycle: record.lifecycle,
      localCheckout: false,
    };
  }
  if (!gitRoot) {
    return {
      name: "Local checkout",
      path: canonicalPath(cwd),
      cwd: canonicalPath(cwd),
      directory: canonicalPath(cwd),
      project,
      sessionFile,
      lifecycle: "local",
      localCheckout: true,
    };
  }
  const gitDir = gitTextOrUndefined(gitRoot, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  const commonDir = gitTextOrUndefined(gitRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const externalWorktree = !!gitDir && !!commonDir && resolve(gitDir) !== resolve(commonDir);
  return {
    name: externalWorktree ? basename(gitRoot) : "Local checkout",
    branch: branchAt(gitRoot),
    managedBranch: managedBranch(gitRoot),
    path: gitRoot,
    cwd: canonicalPath(cwd),
    directory: canonicalPath(cwd),
    project,
    sessionFile,
    lifecycle: externalWorktree ? "external" : "local",
    localCheckout: !externalWorktree,
  };
}

export function formatWorkspaceRecord(record: WorkspaceRecord): string {
  const lines = [
    `${record.label} (${record.kind}, ${record.lifecycle})`,
    `- id: ${record.id}`,
    `- worktree: ${record.worktreePath}`,
    `- cwd: ${record.workspaceCwd}`,
    `- destination: ${record.destinationRoot}`,
    `- baseline: ${record.baselineCommit}`,
    `- integration: ${record.integration}${record.integrationReason ? ` (${record.integrationReason})` : ""}`,
    ...(record.integrationCommit ? [`- commit (${record.integrationCommit.status}): ${record.integrationCommit.oid}`] : []),
    ...(record.integrationCommit?.push ? [`- ${record.integrationCommit.push.message}`] : []),
    ...(record.integrationCommit?.undo ? [`- undo (${record.integrationCommit.undo.status}): ${record.integrationCommit.undo.reason}`] : []),
    ...(record.startedFrom ? [`- started from: ${record.startedFrom.ref} of ${record.startedFrom.repo}`] : []),
    ...(record.reverts ? [`- reverts: ${record.reverts.commit} (${record.reverts.reason})`] : []),
    `- result patch: ${record.resultPatchPath}`,
    `- application patch: ${record.applicationPatchPath}`,
  ];
  if (record.threadBranch) {
    const { remote, ref, published, attempts, closed, deletionFailedAt, pr } = record.threadBranch;
    if (pr) lines.push(`- GitHub PR: ${pr.url} into ${pr.target}${pr.mergeCommit ? ` (merged as ${pr.mergeCommit})` : ""}`);
    const state = closed === "deleted" ? "deleted" : closed === "moved" ? "changed by someone else and left alone"
      : publishedWorkMerged(record) ? "this workspace's work is merged" : "not merged";
    lines.push(`- thread branch: ${ref} on ${remote} at ${(published ?? attempts?.at(-1))?.commit} (${state}${deletionFailedAt && !closed ? `; deleting it failed at ${deletionFailedAt} and is tried again` : ""})`);
  }
  if (record.sourceSessionFile) lines.push(`- source thread: ${record.sourceSessionFile}`);
  if (record.targetSessionFile) lines.push(`- child thread: ${record.targetSessionFile}`);
  if (record.changedFiles.length > 0) lines.push(`- changed files: ${record.changedFiles.join(", ")}`);
  if (record.includedIgnoredFiles?.length) {
    lines.push(`- included ignored files (outside Git patch): ${record.includedIgnoredFiles.map((file) => file.path).join(", ")}`);
  }
  if (record.unpreservedFiles && record.unpreservedFiles.length > 0) {
    lines.push(`- ignored untracked files (not in patch): ${record.unpreservedFiles.join(", ")}`);
  }
  return lines.join("\n");
}

export function workspaceArtifactDir(id: string): string {
  ensureDirectories();
  const path = join(ARTIFACTS_DIR, safeRefSegment(id));
  mkdirSync(path, { recursive: true });
  return path;
}

export function workspaceStorageRoot(): string {
  ensureDirectories();
  return WORKSPACE_ROOT;
}
