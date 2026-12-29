import { executionCwd } from "./shared/execution-cwd";
import { serviceUi } from "./shared/service-ui";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { execFile, spawnSync } from "child_process";
import { promisify } from "node:util";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { appendFile } from "fs/promises";
import { dirname, join, relative, resolve, sep } from "path";
import { createHash } from "crypto";
import { HOOKS_OFF } from "./shared/git-sandbox.mjs";
import { cleanupDeletedHistoryWorktrees, historyWorkspaceDiscardWarning, loadWorkspace, sameSessionFile, workspaceForContext } from "./shared/workspace";
import { locationForEntry, moveToLocation } from "./shared/workspace-navigation";
import { collectDeletedIds, locationWorkspaceId, planSessionDeletion, readSessionRecords, readSessionSnapshot, recordId, workspaceIdsRemovedWithSubtree, workspacesRemovedWithSubtree, writeJsonlFile } from "./shared/session-deletion";
import { subagentHistoryBlockReason, subagentWorkspaceBlockReason } from "./shared/subagent-state";
import { pathInside, resolveToolPath } from "./shared/paths";
import { hasPermission } from "./shared/permissions";
import { registerBashFileChanges, registerCheckpointEnrollment, type SnapshotState } from "./shared/checkpoint-enrollment";
import { assertBashTransitionAllowed, withBashTransition } from "./shared/bash-jobs";

type FileRecord = {
	path: string;
	before: SnapshotState;
	after: SnapshotState;
};

type TurnRecord = {
	version: 1;
	sessionFile: string | undefined;
	baseEntryId: string | null;
	entryId?: string;
	workspaceId: string;
	timestamp: string;
	files: FileRecord[];
};

type FileState = {
	before: SnapshotState;
	unavailable?: string;
	bash?: true;
};

type TurnState = {
	baseEntryId: string | null;
	workspaceId: string;
	cwd: string;
	root: string;
	files: Map<string, FileState>;
};

const HISTORY_DIR = join(getAgentDir(), "history");
const SNAPSHOT_GIT_DIR = join(HISTORY_DIR, "objects.git");

let turn: TurnState | undefined;

function assertOk(value: unknown, message: string): asserts value {
	if (!value) {
		throw new Error(message);
	}
}

function markHistoryChanged(ctx: ExtensionCommandContext) {
	ctx.ui.setStatus("nvpi-history-changed", new Date().toISOString());
}

const execGit = promisify(execFile);
const gitFlags = ["--no-optional-locks", "--no-pager", ...HOOKS_OFF, "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null"];

function gitEnv() {
	const env = { ...process.env };
	for (const name of Object.keys(env)) if (name.startsWith("GIT_")) delete env[name];
	return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1" };
}

function runGit(args: string[], options: { cwd?: string; input?: Buffer; binary?: boolean } = {}) {
	const result = spawnSync("git", [...gitFlags, ...args], {
		env: gitEnv(),
		cwd: options.cwd,
		input: options.input,
		encoding: options.binary || options.input ? undefined : "utf-8",
	});
	if (result.status !== 0) {
		const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf-8") : result.stderr;
		throw new Error(`git ${args.join(" ")} failed: ${stderr || result.error?.message || "unknown error"}`);
	}
	return result.stdout;
}

function ensureSnapshotStore() {
	mkdirSync(HISTORY_DIR, { recursive: true });
	if (!existsSync(SNAPSHOT_GIT_DIR)) {
		runGit(["init", "--bare", "--template=", "--object-format=sha1", SNAPSHOT_GIT_DIR]);
	}
}

function hashSessionFile(sessionFile: string | undefined) {
	const value = sessionFile || "ephemeral";
	return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function historyFile(sessionFile: string | undefined) {
	mkdirSync(HISTORY_DIR, { recursive: true });
	return join(HISTORY_DIR, `${hashSessionFile(sessionFile)}.jsonl`);
}

function isHistoryIgnoredPath(path: string) {
	const normalized = path.replace(/\\/g, "/");
	const spawnRoot = `${CONFIG_DIR_NAME}/spawn`;
	return normalized === spawnRoot || normalized.startsWith(`${spawnRoot}/`);
}

function isSafeWorkspacePath(root: string, path: string): boolean {
	const canonicalRoot = realpathSync(root);
	let ancestor = dirname(path);
	while (true) {
		try {
			// A dangling symlink is an existing ancestor, not a missing directory
			// we can skip. Only the leaf may be treated as a symlink object.
			lstatSync(ancestor);
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			const parent = dirname(ancestor);
			if (parent === ancestor) return false;
			ancestor = parent;
		}
	}
	try {
		return pathInside(canonicalRoot, realpathSync(ancestor));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") throw error;
		return false;
	}
}

function hasBashSymlinkAncestor(root: string, path: string): boolean {
	let ancestor = root;
	// Check from the root down, without first traversing a possible alias. Raw
	// Bash trees omit descendants under any symlink, even an in-root one.
	for (const part of dirname(path).split(sep)) {
		if (part === ".") continue;
		ancestor = join(ancestor, part);
		try {
			const stats = lstatSync(ancestor);
			if (stats.isSymbolicLink()) return true;
			if (!stats.isDirectory()) return false;
		} catch (error) {
			if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
			throw error;
		}
	}
	return false;
}

function normalizePath(root: string, cwd: string, path: string): string | undefined {
	const absolute = resolveToolPath(path, cwd);
	// History observes worktree changes; access-mode authorizes external writes.
	if (!pathInside(root, absolute) || !isSafeWorkspacePath(root, absolute)) {
		return undefined;
	}
	return relative(root, absolute) || ".";
}

// Git paths and persisted enrollment paths are already literal filesystem
// names, not tool input. In particular, Unicode spaces must not be rewritten.
function normalizeLiteralPath(root: string, cwd: string, path: string): string | undefined {
	const absolute = resolve(cwd, path);
	return pathInside(root, absolute) ? relative(root, absolute) || "." : undefined;
}

function canReadHistoryRoot(root: string, cwd: string): boolean {
	try { return hasPermission({ kind: "read", scope: root }, cwd); }
	catch { return false; }
}

function absolutePath(root: string, path: string) {
	const resolvedPath = resolve(root, path);
	assertOk(pathInside(root, resolvedPath), `Refusing to restore outside workspace: ${path}`);
	assertOk(isSafeWorkspacePath(root, resolvedPath), `Refusing to follow a path outside workspace: ${resolvedPath}`);
	return resolvedPath;
}

function currentFileState(root: string, path: string): Exclude<SnapshotState, { kind: "file" }> | { kind: "file"; path: string; mode: number } {
	const filePath = absolutePath(root, path);
	let stats;
	try {
		stats = lstatSync(filePath);
	} catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { kind: "missing" };
		throw error;
	}
	if (stats.isSymbolicLink()) {
		return { kind: "symlink", target: readlinkSync(filePath) };
	}
	if (!stats.isFile()) {
		return { kind: "unsupported", reason: stats.isDirectory() ? "directory" : "special file" };
	}
	return { kind: "file", path: filePath, mode: stats.mode & 0o777 };
}

function snapshotCurrentFile(root: string, path: string): SnapshotState {
	ensureSnapshotStore();
	const state = currentFileState(root, path);
	if (state.kind !== "file") return state;
	const blob = runGit(["--git-dir", SNAPSHOT_GIT_DIR, "hash-object", "--no-filters", "-w", state.path]);
	return { kind: "file", blob: String(blob).trim(), mode: state.mode };
}

function sameState(left: SnapshotState, right: SnapshotState) {
	if (left.kind !== right.kind) return false;
	// Unsupported states cannot establish equality or rollback coverage.
	if (left.kind === "unsupported") return false;
	if (left.kind === "missing") return true;
	if (left.kind === "symlink") return left.target === (right as { kind: "symlink"; target: string }).target;
	const other = right as { kind: "file"; blob: string; mode: number };
	return left.blob === other.blob && left.mode === other.mode;
}

async function appendRecord(sessionFile: string | undefined, record: TurnRecord) {
	const path = historyFile(sessionFile);
	await withFileMutationQueue(path, async () => {
		await appendFile(path, `${JSON.stringify(record)}\n`, "utf-8");
	});
}

function readRecords(sessionFile: string | undefined) {
	const path = historyFile(sessionFile);
	if (!existsSync(path)) {
		return [] as TurnRecord[];
	}
	return readFileSync(path, "utf-8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as TurnRecord);
}

// Older records only identify the leaf before turn_start, which precedes saving
// the user prompt. Resolve their final assistant/tool-result entry from the tree and completion time.
function recordEntryId(record: TurnRecord, entries: SessionEntry[]): string | undefined {
	if (record.entryId) return record.entryId;
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	let owner: string | undefined;
	for (const entry of entries) {
		if (entry.id === record.baseEntryId || entry.type !== "message"
			|| (entry.message.role !== "assistant" && entry.message.role !== "toolResult")
			|| entry.timestamp > record.timestamp) continue;
		let ancestor: SessionEntry | undefined = entry;
		while (ancestor && ancestor.id !== record.baseEntryId) {
			ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
		}
		if (record.baseEntryId === null || ancestor) owner = entry.id;
	}
	return owner;
}

function branchIdsAfter(entries: SessionEntry[], targetId: string | null) {
	const ids = new Set<string>();
	const targetIndex = targetId ? entries.findIndex((entry) => entry.id === targetId) : -1;
	assertOk(!targetId || targetIndex >= 0, `Could not find target entry: ${targetId}`);
	const startIndex = targetId ? targetIndex + 1 : 0;
	for (const entry of entries.slice(startIndex)) {
		ids.add(entry.id);
	}
	return ids;
}

function restoreBlob(blob: string, path: string) {
	const output = runGit(["--git-dir", SNAPSHOT_GIT_DIR, "cat-file", "-p", blob], { binary: true });
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, output);
}

function removeCurrentPath(path: string) {
	let stats;
	try {
		stats = lstatSync(path);
	} catch {
		return;
	}
	if (stats.isDirectory() && !stats.isSymbolicLink()) {
		rmdirSync(path);
	} else {
		unlinkSync(path);
	}
}

function restoreState(root: string, path: string, state: SnapshotState) {
	assertOk(state.kind !== "unsupported", `Cannot restore unsupported history path: ${path}`);
	const filePath = absolutePath(root, path);
	if (state.kind === "missing") {
		removeCurrentPath(filePath);
		return;
	}
	mkdirSync(dirname(filePath), { recursive: true });
	removeCurrentPath(filePath);
	if (state.kind === "symlink") {
		symlinkSync(state.target, filePath);
		return;
	}
	restoreBlob(state.blob, filePath);
	chmodSync(filePath, state.mode);
}

function restorePlan(records: TurnRecord[]) {
	const planned = new Map<string, FileRecord>();
	for (const record of records) {
		for (const file of record.files) {
			if (isHistoryIgnoredPath(file.path)) {
				continue;
			}
			// Check every record before folding, including gaps between supported states.
			const unsupported = file.before.kind === "unsupported" ? file.before
				: file.after.kind === "unsupported" ? file.after : undefined;
			assertOk(!unsupported,
				`Revert blocked; rollback was not recorded for ${file.path} (${unsupported?.reason}). History was not changed.`);
			const existing = planned.get(file.path);
			planned.set(file.path, {
				path: file.path,
				before: existing ? existing.before : file.before,
				after: file.after,
			});
		}
	}
	return Array.from(planned.values());
}

async function validateCurrentState(root: string, files: FileRecord[]) {
	const conflicts: string[] = [];
	for (const file of files) {
		const state = currentFileState(root, file.path);
		const current: SnapshotState = state.kind !== "file" ? state : { kind: "file", mode: state.mode,
			blob: (await execGit("git", [...gitFlags, "--git-dir", SNAPSHOT_GIT_DIR, "hash-object", "--no-filters", state.path], { env: gitEnv() })).stdout.trim() };
		if (!sameState(current, file.after)) {
			conflicts.push(file.path);
		}
	}
	return conflicts;
}

type HistoryOutcome = { changed: true; status: "applied" | "cleanup_incomplete" };
async function revertAfter(ctx: ExtensionCommandContext, targetId: string | null, selected: SessionEntry | undefined, isRuntimeActive: () => boolean): Promise<HistoryOutcome | undefined> {
	assertBashTransitionAllowed();
	if (!ctx.isIdle()) {
		ctx.ui.notify("Wait for Pi to finish before reverting session history.", "warning");
		return;
	}
	const sessionFile = ctx.sessionManager.getSessionFile();
	assertOk(sessionFile, "Reverting history requires a persisted session.");
	const sourceLeaf = ctx.sessionManager.getLeafId();
	const branch = ctx.sessionManager.getBranch();
	const afterIds = branchIdsAfter(branch, targetId);
	const { contents, records } = readSessionSnapshot(sessionFile);
	const deletedIds = selected
		? collectDeletedIds(records, selected.id)
		: targetId ? collectDeletedIds(records, targetId)
			: new Set(records.filter((record) => record.type !== "session").map(recordId).filter((id): id is string => !!id));
	if (!selected && targetId) deletedIds.delete(targetId);
	if (deletedIds.size === 0) {
		ctx.ui.notify("No history to revert.", "info");
		return;
	}
	const plan = planSessionDeletion(records, deletedIds, targetId);
	const target = locationForEntry(ctx, targetId);
	const removedWorkspaceIds = workspaceIdsRemovedWithSubtree(records, deletedIds);
	const referenced = removedWorkspaceIds.map((id) => {
		const record = loadWorkspace(id);
		assertOk(record, `Cannot revert: workspace record ${id} is missing.`);
		assertOk(record.kind === "task" && sameSessionFile(record.sourceSessionFile, sessionFile),
			`Cannot revert workspace ${id}: it does not belong to this conversation.`);
		return record;
	});
	// Applied changes cannot be undone by deleting their worktree, even if another branch references it.
	const retainedBefore = new Set(branch.filter((entry) => !afterIds.has(entry.id))
		.map(locationWorkspaceId).filter(Boolean));
	const introduced = branch.filter((entry) => afterIds.has(entry.id))
		.map(locationWorkspaceId)
		.filter((id): id is string => !!id && !retainedBefore.has(id))
		.map((id) => {
			const workspace = loadWorkspace(id);
			assertOk(workspace, `Cannot revert: workspace record ${id} is missing.`);
			return workspace;
		});
	if ([...referenced, ...introduced].some((record) => record.integration === "applied")) {
		ctx.ui.notify("Cannot revert an already integrated workspace; its changes were applied to the destination checkout.", "error");
		return;
	}
	const discarded = workspacesRemovedWithSubtree(records, deletedIds, sessionFile);
	// Only active-path snapshots are rolled back. Inactive descendants are deleted, not replayed.
	const entries = ctx.sessionManager.getEntries();
	const snapshots = readRecords(sessionFile).map((record) => ({ record, entryId: recordEntryId(record, entries) }));
	for (const { record, entryId } of snapshots) {
		assertOk(entryId || (record.baseEntryId !== targetId && !afterIds.has(record.baseEntryId ?? "")),
			"Cannot determine which turn owns an older rollback record; history was not changed.");
	}
	const rollbackRecords = snapshots.filter(({ entryId }) => entryId && afterIds.has(entryId))
		.map(({ record }) => record).filter((record) => !removedWorkspaceIds.includes(record.workspaceId));
	const rollback = [...new Set(rollbackRecords.map((record) => record.workspaceId))].map((id) => {
		const workspace = loadWorkspace(id);
		assertOk(workspace?.retained && existsSync(workspace.worktreePath), `Rollback workspace ${id} is unavailable.`);
		assertOk(workspace.kind === "task" && sameSessionFile(workspace.sourceSessionFile, sessionFile),
			`Rollback workspace ${id} does not belong to this conversation.`);
		return { workspace, files: restorePlan(rollbackRecords.filter((record) => record.workspaceId === id)) };
	});
	const conflict = () => subagentHistoryBlockReason(deletedIds) ?? subagentWorkspaceBlockReason([
		...discarded.map(workspace => workspace.worktreePath),
		...rollback.filter(item => item.files.length).map(item => item.workspace.worktreePath),
	]);
	const reason = conflict();
	if (reason) { ctx.ui.notify(reason, "warning"); return; }
	const validateFiles = async () => {
		const conflicts: string[] = [];
		for (const { workspace, files } of rollback) {
			for (const path of await validateCurrentState(workspace.worktreePath, files)) conflicts.push(`${workspace.label}: ${path}`);
		}
		assertOk(conflicts.length === 0, `Revert blocked; files changed since the agent turn:\n${conflicts.join("\n")}`);
	};
	const fileCount = rollback.reduce((count, item) => count + item.files.length, 0);
	const filePreview = rollback.filter(({ files }) => files.length > 0).map(({ workspace, files }) =>
		`${workspace.label}:
${files.map(({ path, before, after }) => {
			const action = before.kind === "missing" ? "remove" : after.kind === "missing" ? "restore deleted file" : "restore previous state";
			return `- ${action}: ${JSON.stringify(path)}`;
		}).join("\n")}`).join("\n\n");
	const approved = await serviceUi(ctx).confirm(
		JSON.stringify({ kind: "nvpi_confirmation", prompt: "Permanently revert history?", notify: false, inline: false }),
		`Delete ${deletedIds.size} history entries${selected ? ", including the selected message and every branch beneath it" : " after the selected point"}? This cannot be undone through the tree.\n`
		+ `Restore ${fileCount} recorded file change(s) on the active path.\n${filePreview ? `\n${filePreview}\n\n` : ""}`
		+ `Continue in ${target.cwd}.\n`
		+ (discarded.length ? historyWorkspaceDiscardWarning(discarded) : "No worktree will be discarded."));
	if (!approved) return;
	assertBashTransitionAllowed();
	assertOk(isRuntimeActive() && ctx.sessionManager.getSessionFile() === sessionFile
		&& ctx.sessionManager.getLeafId() === sourceLeaf, "Session history changed; select the subtree again.");
	return withBashTransition(async () => {
		let historyDeleted = false;
		let filesRestored = false;
		let cleanupIncomplete = false;
		let arrivalUi: ExtensionCommandContext["ui"] | undefined;
		ctx.ui.setStatus("nvpi-history-revert", "pending");
		try {
			try { await validateFiles(); }
			catch (error) {
				ctx.ui.setStatus("nvpi-history-revert", undefined);
				ctx.ui.notify(String(error), "warning");
				return;
			}
			const moved = await moveToLocation(ctx, target.cwd, plan.desiredLeafId, {
				reload: true,
				saveCursor: false,
				beforeSwitch: async () => {
					assertBashTransitionAllowed();
					assertOk(isRuntimeActive() && ctx.isIdle() && !conflict(),
						"Pi or a subagent became busy; revert cancelled.");
					assertOk(ctx.sessionManager.getSessionFile() === sessionFile && ctx.sessionManager.getLeafId() === sourceLeaf,
						"Session history changed; select the subtree again.");
					const validateSession = () => assertOk(
						readFileSync(sessionFile, "utf8") === contents,
						"Session history changed while preparing revert; select the rollback point again.");
					validateSession();
					for (const { workspace, files } of rollback) {
						for (const file of files) {
							await withFileMutationQueue(absolutePath(workspace.worktreePath, file.path), async () => {
								assertBashTransitionAllowed();
								assertOk(sameState(snapshotCurrentFile(workspace.worktreePath, file.path), file.after),
									`File changed while preparing revert: ${file.path}`);
								filesRestored = true;
								restoreState(workspace.worktreePath, file.path, file.before);
							});
						}
					}
					await withFileMutationQueue(sessionFile, async () => {
						assertBashTransitionAllowed();
						validateSession();
						writeJsonlFile(sessionFile, plan.records);
						historyDeleted = true;
					});
				},
				onArrival: async (nextCtx) => {
					const warnings: string[] = [];
					try {
						const path = historyFile(sessionFile);
						await withFileMutationQueue(path, async () => {
							writeJsonlFile(path, readRecords(sessionFile).filter((record) => {
								const entryId = recordEntryId(record, entries);
								return !entryId || !deletedIds.has(entryId);
							}));
						});
					} catch (error) {
						warnings.push(`Could not prune rollback records: ${error instanceof Error ? error.message : String(error)}`);
					}
					arrivalUi = nextCtx.ui;
					cleanupIncomplete = warnings.length > 0;
					nextCtx.ui.setStatus("nvpi-history-revert", "complete");
					markHistoryChanged(nextCtx);
					nextCtx.ui.notify(warnings.length
						? `History was permanently reverted, but cleanup is incomplete:\n${warnings.join("\n")}`
						: `Permanently reverted ${deletedIds.size} history entries and ${fileCount} recorded file change(s).`,
						warnings.length ? "warning" : "info");
				},
			});
			if (!moved) {
				// Cancellation happens before runtime replacement, so ctx is still live.
				// Restore its original tree before allowing it to append anything else.
				try {
					await withFileMutationQueue(sessionFile, async () => {
						assertBashTransitionAllowed();
						assertOk(JSON.stringify(readSessionRecords(sessionFile)) === JSON.stringify(plan.records),
							"Session changed after the revert commit; refusing to overwrite concurrent entries.");
						writeJsonlFile(sessionFile, records);
						const manager = ctx.sessionManager as SessionManager;
						manager.setSessionFile(sessionFile);
						if (sourceLeaf) manager.branch(sourceLeaf); else manager.resetLeaf();
						historyDeleted = false;
					});
				} catch (error) {
					throw new Error(`Reload was cancelled and the original history could not be restored; Pi is shutting down to prevent stale history writes: ${error instanceof Error ? error.message : String(error)}`);
				}
				for (const { workspace, files } of rollback) {
					for (const file of files) {
						await withFileMutationQueue(absolutePath(workspace.worktreePath, file.path), async () => {
							assertBashTransitionAllowed();
							assertOk(sameState(snapshotCurrentFile(workspace.worktreePath, file.path), file.before),
								`File changed after revert was cancelled: ${file.path}`);
							restoreState(workspace.worktreePath, file.path, file.after);
						});
					}
				}
				filesRestored = false;
				ctx.ui.setStatus("nvpi-history-revert", undefined);
				ctx.ui.notify("Revert cancelled. Original history and files were restored; no worktrees were removed.", "warning");
			}
			if (!moved) return;
			if (discarded.length) void cleanupDeletedHistoryWorktrees(discarded, target.cwd, message => arrivalUi?.notify(message, "warning"));
			return { changed: true, status: cleanupIncomplete ? "cleanup_incomplete" : "applied" };
		} catch (error) {
			// A switch can throw before teardown as well as after it. Only the former
			// leaves an old runtime able to append beneath deleted entries.
			if (isRuntimeActive()) {
				ctx.ui.setStatus("nvpi-history-revert", undefined);
				if (historyDeleted) ctx.shutdown();
			}
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(historyDeleted
				? `History was deleted, but revert could not finish: ${reason}. Restart or resume ${sessionFile} before continuing; inspect workspace cleanup.`
				: `Revert stopped without deleting history: ${reason}${filesRestored ? ". File restoration started and may be partial; inspect the affected files." : ""}`);
		}
	});
}

export async function revertSubtree(ctx: ExtensionCommandContext, entryId: string, isRuntimeActive: () => boolean): Promise<HistoryOutcome | undefined> {
	assertOk(isRuntimeActive(), "Session changed; select the subtree again.");
	const entry = ctx.sessionManager.getEntry(entryId);
	assertOk(entry, `Unknown tree entry: ${entryId}`);
	assertOk(ctx.sessionManager.getBranch().some((item) => item.id === entryId),
		"Undo work is only available for a subtree on the active conversation path.");
	return revertAfter(ctx, entry.parentId, entry, isRuntimeActive);
}

export default function historyExtension(pi: ExtensionAPI) {
	let runtimeActive = true;
	pi.on("session_shutdown", () => { runtimeActive = false; });

	const ENROLLMENT = "nvpi-checkpoint-enrollment";
	const enrolledPaths = (ctx: ExtensionContext, workspaceId: string): Set<string> => {
		const paths = new Set<string>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== ENROLLMENT) continue;
			const data = entry.data as { version?: number; workspaceId?: string; path?: string } | undefined;
			if (data?.version === 1 && data.workspaceId === workspaceId && typeof data.path === "string") paths.add(data.path);
		}
		return paths;
	};
	const unsubscribe = registerCheckpointEnrollment((ctx, path) => {
		if (!runtimeActive) return;
		const workspace = workspaceForContext(executionCwd(ctx), ctx.sessionManager.getSessionFile());
		if (workspace?.kind !== "task" || !sameSessionFile(workspace.sourceSessionFile, ctx.sessionManager.getSessionFile())) return;
		const normalized = normalizePath(workspace.worktreePath, executionCwd(ctx), path);
		if (normalized === undefined || isHistoryIgnoredPath(normalized)) return;
		// Capture before the first authorized filesystem operation, even when the
		// edit is a no-op or a later syscall fails. Denied calls never reach here.
		if (turn?.workspaceId === workspace.id && !turn.files.has(normalized)) {
			turn.files.set(normalized, { before: snapshotCurrentFile(turn.root, normalized) });
		}
		if (!enrolledPaths(ctx, workspace.id).has(path)) {
			pi.appendEntry(ENROLLMENT, { version: 1, workspaceId: workspace.id, path });
		}
	});
	const unsubscribeBash = registerBashFileChanges((ctx, changes) => {
		if (!runtimeActive || !turn) return;
		try {
			const workspace = workspaceForContext(executionCwd(ctx), ctx.sessionManager.getSessionFile());
			if (workspace?.kind !== "task" || workspace.id !== turn.workspaceId
				|| !sameSessionFile(workspace.sourceSessionFile, ctx.sessionManager.getSessionFile())) return;
			const enrolled = enrolledPaths(ctx, workspace.id);
			for (const change of changes) {
				const normalized = normalizeLiteralPath(turn.root, executionCwd(ctx), change.canonicalPath);
				// A Bash repository can contain the task workspace, rather than being
				// rooted at it. An unavailable-coverage marker must still block this turn.
				if (normalized === undefined) {
					if (change.before.kind === "unsupported") {
						turn.files.set(".", { before: change.before, unavailable: change.before.reason });
					}
					continue;
				}
				if (isHistoryIgnoredPath(normalized)) continue;
				const unavailable = change.before.kind === "unsupported" ? change.before.reason
					: hasBashSymlinkAncestor(turn.root, normalized) ? "symlink ancestor after Bash change"
					: !isSafeWorkspacePath(turn.root, resolve(turn.root, normalized)) ? "unsafe ancestor after Bash change" : undefined;
				// Earlier edit/write/bash calls own the original before-state this turn,
				// but never erase evidence of incomplete coverage or an unsafe ancestor.
				const state: FileState = turn.files.get(normalized) ?? { before: change.before };
				state.bash = true;
				if (unavailable) state.unavailable = unavailable;
				turn.files.set(normalized, state);
				if (state.unavailable) continue;
				if (!enrolled.has(change.canonicalPath)) {
					pi.appendEntry(ENROLLMENT, { version: 1, workspaceId: workspace.id, path: change.canonicalPath });
					enrolled.add(change.canonicalPath);
				}
			}
		} catch (error) {
			// Observation cannot fail the Bash result, nor may a partial enrollment
			// be mistaken for complete rollback coverage.
			const reason = `Bash checkpoint enrollment failed: ${error instanceof Error ? error.message : String(error)}`;
			turn.files.set(".", { before: { kind: "unsupported", reason }, unavailable: reason });
		}
	});
	pi.on("session_shutdown", () => { unsubscribe(); unsubscribeBash(); turn = undefined; });

	pi.on("turn_start", (_event, ctx) => {
		turn = undefined;
		const workspace = workspaceForContext(executionCwd(ctx), ctx.sessionManager.getSessionFile());
		if (workspace?.kind !== "task" || !sameSessionFile(workspace.sourceSessionFile, ctx.sessionManager.getSessionFile())
			|| !existsSync(workspace.worktreePath)) return;
		turn = {
			baseEntryId: ctx.sessionManager.getLeafId(), workspaceId: workspace.id,
			cwd: executionCwd(ctx), root: workspace.worktreePath, files: new Map(),
		};
		// Old Bash enrollment can cover paths above cwd. Do not re-read them
		// after authority narrows; a partial baseline cannot support a rewind.
		if (!canReadHistoryRoot(turn.root, executionCwd(ctx))) {
			const reason = "workspace root is not readable under the current history observation policy";
			turn.files.set(".", { before: { kind: "unsupported", reason }, unavailable: reason });
			return;
		}
		// Enrollment follows only the active branch. Legacy rollback FileRecords
		// are intentionally never enrollment evidence.
		for (const path of enrolledPaths(ctx, workspace.id)) {
			const normalized = normalizeLiteralPath(turn.root, turn.cwd, path);
			if (normalized !== undefined && !isHistoryIgnoredPath(normalized)
				&& isSafeWorkspacePath(turn.root, resolve(turn.root, normalized))) {
				turn.files.set(normalized, { before: snapshotCurrentFile(turn.root, normalized) });
			}
		}
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!turn) {
			return;
		}
		const rootReadable = canReadHistoryRoot(turn.root, executionCwd(ctx));
		const readFailure = "workspace root is no longer readable under the current history observation policy";
		if (!rootReadable) {
			turn.files.set(".", { before: { kind: "unsupported", reason: readFailure }, unavailable: readFailure });
		}
		const files: FileRecord[] = [];
		const unsupportedPaths: string[] = [];
		for (const [path, state] of turn.files) {
			if (isHistoryIgnoredPath(path)) {
				continue;
			}
			let after: SnapshotState;
			try {
				// A replaced ancestor can alias another in-root path as well as escape
				// the workspace. Never follow it for Bash coverage, including when a
				// later call introduced the symlink after this path was enrolled.
				after = !rootReadable ? { kind: "unsupported", reason: readFailure }
					: state.unavailable ? { kind: "unsupported", reason: state.unavailable }
					: state.bash && hasBashSymlinkAncestor(turn.root, path) ? { kind: "unsupported", reason: "symlink ancestor after Bash change" }
					: snapshotCurrentFile(turn.root, path);
			} catch (error) {
				after = { kind: "unsupported", reason: `snapshot failed: ${error instanceof Error ? error.message : String(error)}` };
			}
			const unsupported = state.before.kind === "unsupported" ? state.before
				: after.kind === "unsupported" ? after : undefined;
			if (unsupported) unsupportedPaths.push(`${path} (${unsupported.reason})`);
			if (!sameState(state.before, after)) {
				files.push({ path, before: state.before, after });
			}
		}
		if (files.length > 0) {
			await appendRecord(ctx.sessionManager.getSessionFile(), {
				version: 1,
				sessionFile: ctx.sessionManager.getSessionFile(),
				baseEntryId: turn.baseEntryId,
				entryId: event.toolResultEntryIds.at(-1) ?? event.messageEntryId,
				workspaceId: turn.workspaceId,
				timestamp: new Date().toISOString(),
				files,
			});
		}
		turn = undefined;
		if (unsupportedPaths.length > 0) {
			ctx.ui.notify(
				`History: rollback unavailable for unsupported paths:\n${unsupportedPaths.join("\n")}\n`
				+ "Agent execution can continue. Reverting across these changes will be blocked.",
				"warning",
			);
		}
	});

	pi.registerCommand("nvpi-revert-after", {
		description: "Permanently delete descendants after an active-branch entry id and undo recorded file changes",
		handler: async (args, ctx) => {
			const targetId = args.trim() || null;
			await revertAfter(ctx, targetId, undefined, () => runtimeActive);
		},
	});
}
