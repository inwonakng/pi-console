import { executionCwd, executionContext } from "./shared/execution-cwd";
import { getAccessMode } from "./shared/access-state";
import { resolveToolPath } from "./shared/paths";
import { serviceManaged, serviceUi } from "./shared/service-ui";
import { assertBashTransitionAllowed, withBashTransition } from "./shared/bash-jobs";
import { registerServiceOperation } from "./shared/service-operation";
import {
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionCommandContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type TOptional, type TString } from "typebox";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceToolBlock } from "./shared/workspace-policy";
import { directGitHubDelivery, directPushBlock, previewDirectPush, previewPush, type PushPlan } from "./shared/workspace-commits";
import { withBashIdle } from "./shared/bash-sandbox";
import { canonicalPath, pathInside, requestPermission } from "./shared/permissions";
import { requestSubagentWorkspace } from "./shared/spawn-protocol";
import { prepareProjectView, projectHome, projectTask, restoreProjectView, updateProjectLink } from "./shared/project-workspace";
import { projectView, setProjectView, projectCanPublish, projectHasRepos } from "./shared/project-memory";
import { callId, projectRequest } from "./shared/project-request";
import { PROJECT_PROPOSALS, PROJECT_ROLE } from "./shared/project-tools.mjs";
import { threadRemote, type ProjectThread } from "./shared/thread-branch";
import { projectTrustReady } from "./shared/project-trust";
import { hasRunningSubagents, subagentHistoryBlockReason, subagentWorkspaceBlockReason } from "./shared/subagent-state";
import {
  getIntegrationMode,
  parseIntegrationMode,
  setIntegrationMode,
  type IntegrationMode,
} from "./shared/integration-state";
import { getInteractionMode } from "./shared/interaction-mode";
import { notifyWorkspaceIntegration } from "./shared/notifications";
import { loadSessionSetting, saveSessionSetting } from "./shared/session-settings";
import { readExtensionSettings } from "./shared/read-extension-settings.mjs";
import { activeLocation, moveToLocation, publishWorkspaceState, returnLocation, workspaceCwdNotice } from "./shared/workspace-navigation";
import {
  createTaskWorkspace,
  withSandboxIdle,
  syncWorkspaceDestination, CheckoutRefreshUncertain,
  createRevertWorkspace,
  previewWorkspaceUndo,
  undoWorkspaceIntegration,
  beginWorkspaceContinuation,
  clearWorkspaceContinuation,
  createBranchWorkspace,
  getWorkspaceContinuation,
  getWorkspaceTransitionError,
  displayedGitRoot,
  findGitRoot,
  formatWorkspaceRecord,
  formatIntegrationSummary,
  getExpectedWorkspaceMissing,
  getPendingWorkspaceId,
  integrateWorkspace,
  requireWorkspaceReview,
  WorkspaceReviewRequired,
  mergeWorkspacePr,
  publishWorkspaceBranch,
  publishedBranches,
  privateBranch,
  deleteFinishedBranches,
  abandonBranch,
  includeNewIgnoredFiles,
  isManagedCheckout,
  repositoryStatus,
  isWorkspaceFinalized,
  taskWorkspacesForSession,
  listWorkspaces,
  loadWorkspace,
  prepareWorkspaceDiscard,
  previewWorkspaceIntegration,
  removeWorkspace as removeTaskWorkspace,
  retainedChildWorkspaces,
  sameSessionFile,
  updateWorkspace,
  setExpectedWorkspaceMissing,
  setPendingWorkspace,
  setWorkspaceTransitionError,
  workspaceDisplayState,
  workspaceForContext,
  workspaceStorageRoot,
  type PublishedBranch,
  type PublishOptions,
  type WorkspaceDisplayState,
  type WorkspaceRecord,
} from "./shared/workspace";

const WORKSPACE_ACTIONS = ["refresh", "enter", "status", "list", "integrate", "discard", "revert", "undo", "publish", "open_pr", "merge_pr"] as const;
type WorkspaceAction = (typeof WORKSPACE_ACTIONS)[number];
/** Publishing switches nothing, but its snapshot also needs commands and subagents to have ended. */
const TRANSITION_ACTIONS = new Set<WorkspaceAction>(["enter", "integrate", "discard", "revert", "undo", "publish", "open_pr", "merge_pr"]);

// Its own directory is no repository, but it can enter the project's.
const projectThread = process.env[PROJECT_PROPOSALS] === "1" && process.env[PROJECT_ROLE] !== "coordinator";
// Subagents move into a worktree the parent thread owns and integrates.
const subagent = !!process.env.UBIPI_SPAWN_SUBAGENT_ID;
const SUBAGENT_GUIDANCE = [
  "With write access and no worktree, call workspace with action=enter as the only tool call in that response before editing the repository. Wait for the cwd switch. Reuse that worktree for the rest of the assignment and its corrections.",
  "Subagents can only use action=enter (without other parameters) and action=status. The parent thread integrates or discards your changes after spawn_report.",
];

const REVIEW_ACTION = "Review / modify";
const PUSH_ACTION = "Commit, push and return";
const RETURN_ACTION = "Not yet — return to thread";
const DISCARD_KEEP_ACTION = "Discard, keep the remote branch";
const DISCARD_DELETE_ACTION = "Discard and delete the remote branch";
const INTEGRATION_ICONS: Record<IntegrationMode, string> = {
  ask: "?",
  allowed: "✓",
  "allowed-push": "↑",
};
const INTEGRATION_SETTING = "integration";
const REVIEW_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../scripts/review-workspace.sh");

type ProcessResult = {
  status: number;
  stdout: string;
  stderr: string;
};

function runProcess(command: string, args: string[]): ProcessResult {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? result.error?.message ?? "",
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function reviewCommand(record: WorkspaceRecord): string {
  return ["bash", shellQuote(REVIEW_SCRIPT), shellQuote(record.worktreePath), shellQuote(record.baselineCommit)].join(" ");
}

function ignoredReviewNote(record: WorkspaceRecord): string {
  return record.includedIgnoredFiles?.length
    ? `\nIncluded ignored files are not shown in the Git diff; review them directly in the worktree:\n${record.includedIgnoredFiles.map((file) => `- ${join(record.worktreePath, file.path)}`).join("\n")}`
    : "";
}

function tmuxPane(): string | undefined {
  const pane = process.env.TMUX_PANE;
  if (!pane) {
    return undefined;
  }
  const result = runProcess("tmux", ["display-message", "-p", "-t", pane, "#{pane_id}"]);
  return result.status === 0 && result.stdout.trim() === pane ? pane : undefined;
}

function launchWorkspaceReview(record: WorkspaceRecord): { launched: boolean; reason?: string } {
  if (!process.env.TMUX) {
    const block = process.env.REX_BLOCK;
    if (!block) return { launched: false };
    const binDir = process.env.REX_BIN_DIR;
    const server = process.env.REX_SERVER;
    const result = runProcess(binDir ? join(binDir, "rex") : "rex", [
      "--autostart=false", ...(server ? ["--server", server] : []),
      "run", "-s", block, "-b", block, "--split=right", "--ratio", "50", "-c", record.worktreePath,
      "--shell=none", "--env", "PATH", "--focus=true", "--json", "--", "bash", REVIEW_SCRIPT, record.worktreePath, record.baselineCommit,
    ]);
    return result.status === 0 ? { launched: true }
      : { launched: false, reason: result.stderr.trim() || "Rex could not open the reviewer block" };
  }

  const sourcePane = tmuxPane();
  if (!sourcePane) {
    return { launched: false };
  }

  const splitResult = runProcess("tmux", [
    "split-window",
    "-h",
    "-P",
    "-F",
    "#{pane_id}",
    "-t",
    sourcePane,
    "-c",
    record.worktreePath,
    reviewCommand(record),
  ]);
  const reviewPane = splitResult.stdout.trim();
  if (splitResult.status !== 0 || !reviewPane.startsWith("%")) {
    return { launched: false, reason: splitResult.stderr.trim() || "tmux did not return the reviewer pane id" };
  }

  runProcess("tmux", ["select-pane", "-t", reviewPane]);
  return { launched: true };
}

function retainedForManualReview(record: WorkspaceRecord, reason?: string) {
  const prefix = reason ? `Could not open a reviewer split: ${reason}\n\n` : "";
  return {
    content: [{
      type: "text" as const,
      text: `${prefix}Workspace retained without integration. Review it from another terminal with:\n\n\`\`\`sh\n${reviewCommand(record)}\n\`\`\`${ignoredReviewNote(record)}\n\nRequest integration again when the review is complete.`,
    }],
    details: record,
  };
}

function sessionFile(ctx: ExtensionContext): string | undefined {
  return ctx.sessionManager.getSessionFile();
}

function displayLabel(state: WorkspaceDisplayState): string {
  const branch = state.branch ? ` (${state.branch})` : "";
  return `${state.name}${branch}`;
}

const MODE_NOTICE = "ubipi-workspace-integration-mode";

function integrationNotice() {
  const content = {
    ask: "Integration mode: ask. Task integration and workspace discard require confirmation.",
    allowed: "Integration mode: allowed. Local integration and discard are pre-authorized. PR merges require confirmation.",
    "allowed-push": "Integration mode: allowed-push. Task integration, discard and PR merges are pre-authorized. Follow the workspace delivery policy.",
  }[getIntegrationMode()];
  return { customType: MODE_NOTICE, content, display: false };
}

function publishIntegrationMode(ctx: ExtensionContext): void {
  const mode = getIntegrationMode();
  ctx.ui.setStatus(
    "ubipi-integration-mode",
    ctx.mode === "rpc" ? `Integration: ${mode}` : INTEGRATION_ICONS[mode],
  );
}

function restoreIntegrationMode(ctx: ExtensionContext): void {
  const stored = loadSessionSetting(ctx, INTEGRATION_SETTING);
  setIntegrationMode(parseIntegrationMode(typeof stored === "string" ? stored : undefined)
    ?? readExtensionSettings()["integration-mode"]?.default ?? "ask");
  publishIntegrationMode(ctx);
}

function queueCommand(pi: ExtensionAPI, command: string): void {
  pi.sendUserMessage(command, {
    deliverAs: "followUp",
    expandPromptTemplates: true,
  });
}

function publishWorkspaceContinuation(ctx: ExtensionContext, workspaceId: string): void {
  const file = sessionFile(ctx);
  if (!file) throw new Error("Workspace switching requires a persisted thread.");
  setPendingWorkspace(workspaceId);
  beginWorkspaceContinuation(file);
  publishWorkspaceState(ctx);
}

function taskForCurrentContext(ctx: ExtensionContext): WorkspaceRecord | undefined {
  const active = workspaceForContext(executionCwd(ctx), sessionFile(ctx));
  return active?.kind === "task" && sameSessionFile(active.sourceSessionFile, sessionFile(ctx)) ? active : undefined;
}

function returnPending(record: WorkspaceRecord | undefined): boolean {
  return record?.kind === "task"
    && (record.lifecycle === "integration_pending" || record.lifecycle === "discard_pending");
}

function checkRequestedIgnoredFiles(record: WorkspaceRecord, paths: string[] | undefined): void {
  if (!paths?.length) return;
  const included = new Set((record.includedIgnoredFiles ?? []).map((file) => file.path));
  if (paths.some((path) => !path || path.startsWith("/") || path.includes("\0")
    || !included.has(relative(record.destinationRoot, resolve(record.destinationCwd, path))))) {
    throw new Error("Existing ignored files must be selected on the first enter call. Resume without ignoredFiles; newly created ignored files can be selected with ignoredFiles on action=integrate.");
  }
}

function formatStatus(ctx: ExtensionContext): string {
  const state = workspaceDisplayState(executionCwd(ctx), sessionFile(ctx));
  const lines = [
    `Workspace: ${displayLabel(state)}`,
    `- lifecycle: ${state.lifecycle}`,
    `- cwd: ${state.cwd}`,
    `- path: ${state.path}`,
    `- thread: ${state.sessionFile ?? "ephemeral"}`,
    `- storage: ${workspaceStorageRoot()}`,
  ];
  if (state.id) lines.push(`- id: ${state.id}`);
  for (const linked of taskWorkspacesForSession(sessionFile(ctx))) {
    if (linked.id === state.id) continue;
    lines.push(`- retained task: ${linked.id} (${linked.lifecycle}) at ${linked.worktreePath}`);
  }
  const pendingWorkspaceId = getPendingWorkspaceId();
  if (pendingWorkspaceId) lines.push(`- transition queued: ${pendingWorkspaceId}`);
  const missing = getExpectedWorkspaceMissing();
  if (missing) lines.push(`- missing expected workspace: ${missing}`);
  return lines.join("\n");
}

async function statusWithRepositories(ctx: ExtensionContext, record?: WorkspaceRecord): Promise<string> {
  const roots = [...new Set((record ? [record.worktreePath, record.destinationRoot] : [findGitRoot(executionCwd(ctx)) ?? executionCwd(ctx)]).map(canonicalPath))];
  const authorizations = await Promise.all(roots.map((scope) => requestPermission(executionContext(ctx), { kind: "read", scope }, "workspace",
    { text: `Inspect repository status outside the command sandbox: ${scope}`, filetype: "text" }, () => {})));
  const inspect = async () => {
    for (const authorization of authorizations) await authorization.validate();
    return [record ? formatWorkspaceRecord(record) : formatStatus(ctx),
      "Repository status (host view, after sandbox cleanup):",
      ...roots.map(repositoryStatus)].join("\n\n");
  };
  return process.platform === "linux" ? withSandboxIdle(roots, ctx.signal, inspect) : withBashIdle(inspect);
}

function workspaceList(offset = 0, limit = 20) {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Workspace list offset must be a non-negative safe integer.");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("Workspace list limit must be an integer between 1 and 50.");
  }
  const all = listWorkspaces();
  const records = all.slice(offset, offset + limit).map((record) => {
    const file = record.targetSessionFile ?? record.sourceSessionFile;
    // Pi uses timestamp_id.jsonl; owner-managed sessions use id.jsonl.
    const sessionId = file ? basename(file, ".jsonl").replace(/^\d{4}-\d{2}-\d{2}T[^_]+_/, "") : undefined;
    return { id: record.id, sessionId };
  });
  const nextOffset = offset + records.length < all.length ? offset + records.length : null;
  const lines = records.length > 0
    ? [`Workspaces ${offset + 1}-${offset + records.length} of ${all.length} (newest first):`,
      ...records.map((record) => `${record.id} | thread: ${record.sessionId ?? "unknown"}`)]
    : [all.length === 0 ? "No ubipi workspaces." : `No workspaces at offset ${offset} (${all.length} total).`];
  lines.push("Details: workspace action=status id=<workspace-id>, or /ubipi-workspace status <workspace-id>.");
  if (nextOffset !== null) {
    lines.push(`Next page: workspace action=list offset=${nextOffset} limit=${limit}, or /ubipi-workspace list ${nextOffset} ${limit}.`);
  }
  return { text: lines.join("\n"), details: { records, total: all.length, offset, limit, nextOffset } };
}

async function confirmDestructive(
  ctx: ExtensionContext,
  title: string,
  message: string,
  approved: boolean | undefined,
  alwaysConfirm = false,
): Promise<boolean> {
  if (!alwaysConfirm && getIntegrationMode() !== "ask") return true;
  if (getInteractionMode(ctx) === "interactive") {
    const dialogTitle = ctx.mode === "rpc"
      ? JSON.stringify({ kind: "ubipi_confirmation", prompt: title, resumable: true })
      : title;
    return serviceUi(ctx).confirm(dialogTitle, message, { signal: ctx.signal });
  }
  return approved === true;
}

function assertTransitionAllowed(): void {
  assertBashTransitionAllowed();
  if (hasRunningSubagents()) {
    throw new Error("Cannot change workspaces while subagents or their cleanup are active. Use spawn_control join/join_all, or stop them and wait for cleanup, then retry this workspace action.");
  }
  const blocked = subagentHistoryBlockReason();
  if (blocked) throw new Error(blocked);
}

async function deleteUnmergedBranch(branch: PublishedBranch, workspaceId: string): Promise<string> {
  const { ref, repo, records } = branch, { remote } = records[0]!.threadBranch!;
  const later = "A later workspace action deletes it once the Git remote points there again.";
  switch (await abandonBranch(branch)) {
    case "deleted": return `Deleted the remote branch ${ref}.`;
    case "moved": return `The remote branch ${ref} was changed by someone else and left alone.`;
    case "elsewhere": return `The remote branch ${ref} was not deleted: the Git remote ${remote} now points to another repository. The branch is still on ${repo}. ${later}`;
    case "no-remote": return `The remote branch ${ref} was not deleted: this checkout no longer has the Git remote ${remote}. The branch is still on ${repo}. ${later}`;
    default: return `The remote branch ${ref} could not be deleted now. A later workspace action tries again; action=status id=${workspaceId} shows its state.`;
  }
}

/** Push the active workspace to its thread's branch. Only commits of the user that are not on the remote need an answer. */
async function publishBranch(record: WorkspaceRecord, thread: ProjectThread, options: PublishOptions, ctx: ExtensionContext, signal: AbortSignal): Promise<{ text: string; published?: { ref: string; commit: string } }> {
  const approved = new Set<string>();
  while (true) {
    // The mode can change while a question is open.
    if (getAccessMode() === "readonly") throw new Error("Publishing is blocked in readonly mode. Nothing was pushed.");
    assertBashTransitionAllowed();
    const result = await publishWorkspaceBranch(record.id, thread, options, approved, signal);
    if (result.status === "conflict") {
      return { text: result.privateCheckout ? `Nothing was pushed: this workspace's changes conflict with the current commit of the thread's private checkout, or with uncommitted edits that were there when the workspace was created. Those edits are never published. Resolve the conflict in the workspace, or ask the user how to separate them.\n\n${result.diagnostics}`
        : `Nothing was pushed: this workspace's changes conflict with uncommitted edits that were in the original checkout when the workspace was created. Those edits are never published, so the changes must also apply without them. Ask the user how to separate them.\n\n${result.diagnostics}` };
    }
    const target = `- remote: ${result.remote}\n- ref: ${result.ref}`;
    if (result.status !== "unpushed") {
      return { text: `${result.status === "published" ? "Published this workspace's current state." : "Already published; nothing has changed since."}\n${target}\n- commit: ${result.commit}`,
        published: { ref: result.ref, commit: result.commit } };
    }
    const { commits } = result, many = commits.length !== 1;
    const listed = commits.slice(0, 50).map(({ oid, subject }) => `${oid.slice(0, 12)} ${subject}`).join("\n")
      + (commits.length > 50 ? `\n(${commits.length - 50} older commits omitted)` : "");
    if (!await confirmDestructive(ctx, "Publish your local commits too?",
      `${record.destinationRoot} has ${commits.length} commit${many ? "s" : ""} that ${result.remote} does not have. Publishing this thread's work also publishes ${many ? "them" : "it"}:\n\n${listed}\n\n${target}`, undefined, true)) {
      return { text: `Nothing was pushed: publishing ${commits.length} unpushed local commit${many ? "s" : ""} of the user was not approved.\n\n${listed}` };
    }
    signal.throwIfAborted();
    for (const { oid } of commits) approved.add(oid);
  }
}

export default function workspaceExtension(pi: ExtensionAPI) {
  let runtimeCancellation = new AbortController();
  pi.on("session_shutdown", () => runtimeCancellation.abort());
  pi.on("agent_start", (_event, ctx) => {
    const continuation = getWorkspaceContinuation(sessionFile(ctx));
    if (continuation?.phase === "starting") {
      clearWorkspaceContinuation(continuation);
      // Hooks precede the public event. The owner clears its handoff atomically
      // with agent_start; publishing a clear here would introduce an idle gap.
    }
  });
  let refreshReferences = true;
  const unavailableView = (ctx: ExtensionContext, error: unknown) => {
    const warning = "Cannot prepare project repositories: " + (error instanceof Error ? error.message : String(error));
    const cached = projectView(ctx.cwd) ?? [];
    setProjectView(ctx.cwd, cached.length ? cached.map(repo => ({ ...repo, warning })) : [{ name: "project", url: "", warning }]);
  };
  const restoreWorkspace = (event: { reason: string }, ctx: ExtensionContext) => {
    if (!projectTrustReady() || getWorkspaceTransitionError(sessionFile(ctx))) {
      publishWorkspaceState(ctx);
      return;
    }
    runtimeCancellation = new AbortController();
    restoreIntegrationMode(ctx);
    const envWorkspaceId = process.env.UBIPI_WORKSPACE_ID;
    if (envWorkspaceId) {
      const record = loadWorkspace(envWorkspaceId);
      const missing = !record || !record.retained || !existsSync(record.worktreePath);
      setExpectedWorkspaceMissing(missing ? envWorkspaceId : undefined);
    } else if (!process.env.UBIPI_SPAWN_EXECUTION_CWD) {
      setExpectedWorkspaceMissing(undefined);
      try {
        const location = activeLocation(ctx);
        if (projectThread && !subagent && location.cwd === ctx.cwd && projectHome(ctx.cwd)) {
          try { restoreProjectView(ctx); }
          catch (error) { unavailableView(ctx, error); }
          refreshReferences = true;
        }
        const pendingId = getPendingWorkspaceId();
        if ((event.reason === "startup" || event.reason === "resume")
          && location.workspace && returnPending(location.workspace)
          && sameSessionFile(location.workspace.sourceSessionFile, sessionFile(ctx))
          && location.cwd === executionCwd(ctx) && (!pendingId || pendingId === location.workspace.id)) {
          const workspaceId = location.workspace.id;
          publishWorkspaceContinuation(ctx, workspaceId);
          // A restore switch emits session_start before its replacement callback returns.
          // Defer the return so it does not start a nested session replacement.
          setTimeout(() => queueCommand(pi, `/ubipi-workspace-return ${workspaceId}`), 0);
        } else if (!pendingId && location.cwd !== executionCwd(ctx)) {
          setPendingWorkspace(location.workspace?.id ?? "restore");
          queueCommand(pi, "/ubipi-workspace-restore");
        }
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        setExpectedWorkspaceMissing("unavailable");
      }
    }
    refreshWorkspaceTool(ctx);
    publishWorkspaceState(ctx);
  };
  pi.on("session_start", restoreWorkspace);

  pi.on("session_tree", (_event, ctx) => {
    restoreIntegrationMode(ctx);
    refreshWorkspaceTool(ctx, true);
  });

  pi.on("session_before_fork", (_event, ctx) => {
    if (!workspaceForContext(executionCwd(ctx), sessionFile(ctx))) return;
    ctx.ui.notify("A workspace belongs to one thread. Use the tree for another branch, or return to the origin checkout before forking.", "warning");
    return { cancel: true };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (projectThread && !subagent && projectCanPublish() && projectHome(executionCwd(ctx)) && ctx.cwd === executionCwd(ctx)) {
      try {
        await prepareProjectView(ctx, refreshReferences && getAccessMode() !== "readonly" && readExtensionSettings().workspace?.["auto-pull"] !== false, runtimeCancellation.signal);
        refreshReferences = false;
      } catch (error) {
        if (!runtimeCancellation.signal.aborted) unavailableView(ctx, error);
      }
      publishWorkspaceState(ctx);
    }
    refreshWorkspaceTool(ctx);
    // This event holds a prompt snapshot from before tool registration refreshed it.
    const options = event.systemPromptOptions;
    options.toolGuidelines.workspace = pi.getActiveTools().includes("workspace")
      ? pi.getAllTools().find((tool) => tool.name === "workspace")?.promptGuidelines ?? []
      : [];

    // Keep the global context file and the project's own: ancestors of the
    // repository (or of a non-Git cwd) differ between an origin and its worktree.
    const root = executionCwd(ctx) === ctx.cwd ? toolDirectory?.gitRoot : displayedGitRoot(ctx.cwd);
    const agentDir = canonicalPath(getAgentDir());
    const project = canonicalPath(root ?? ctx.cwd);
    options.contextFiles = options.contextFiles.filter((file) => {
      // Compare directories: context files are often symlinks into dotfiles.
      const directory = canonicalPath(dirname(file.path));
      return directory === agentDir || pathInside(project, directory);
    });

    // Providers that fold system updates into the prefix would otherwise rewrite
    // the entire history on each switch. Only normalize checkout-local paths.
    if (!root && !projectThread) return;
    const initial = ctx.sessionManager.getHeader()?.cwd ?? ctx.cwd;
    options.sections.cwd = `Initial directory: ${JSON.stringify(initial)}. The latest working directory notice supersedes it. Resolve relative paths in the current checkout.`;
    const repos = projectView(executionCwd(ctx));
    if (repos) options.sections.cwd += "\nProject repositories (use rg --follow for links). Read each repository's AGENTS.md before working there; its instructions apply only within it.\n" +
      repos.map(r => r.name + ": " + (r.id ?? (r.path ? "reference" : "unavailable")) + (r.warning ? " (refresh needed: " + r.warning + ")" : "")).join("\n");
    for (const file of options.contextFiles) {
      if (root && pathInside(root, file.path)) file.path = relative(ctx.cwd, file.path);
    }

    // Persist the notice alongside the next prompt, never starting a turn just
    // for a setting change. Compare only the active, post-compaction branch.
    if (subagent || !options.toolGuidelines.workspace.length) return;
    const last = ctx.sessionManager.buildContextEntries().findLast(entry => entry.type === "custom_message" && entry.customType === MODE_NOTICE);
    const message = integrationNotice();
    if (last?.type !== "custom_message" || last.content !== message.content) return { message };
  });

  pi.on("context", (event, ctx) => {
    // Compaction or a mode change during a run can bypass before_agent_start.
    const messages = event.messages;
    const last = messages.findLast(message => message.role === "custom" && message.customType === "workspace-continuation");
    const notice = workspaceCwdNotice(ctx);
    const hasLocation = last?.role === "custom" && typeof last.content === "string" && last.content.endsWith(notice);
    const initial = messages.length;
    if (!hasLocation && (last || executionCwd(ctx) !== ctx.sessionManager.getHeader()?.cwd)) {
      messages.push({ role: "custom", customType: "workspace-cwd", display: false, timestamp: Date.now(), content: notice });
    }
    if (!subagent && (toolDirectory?.gitRoot || projectThread) && pi.getActiveTools().includes("workspace")) {
      const mode = messages.findLast(message => message.role === "custom" && message.customType === MODE_NOTICE);
      const current = integrationNotice();
      if (mode?.role !== "custom" || mode.content !== current.content) {
        messages.push({ role: "custom", timestamp: Date.now(), ...current });
      }
    }
    if (messages.length !== initial) return { messages };
  });

  pi.on("tool_call", (event, ctx) => {
    return workspaceToolBlock(event.toolName, event.input as Record<string, unknown>, executionContext(ctx));
  });

  const projectApprovalKey = (ctx: ExtensionContext, root: string) => `workspace-project:${ctx.sessionManager.getSessionId()}:${root}`;
  const approveProject = async (ctx: ExtensionContext, root: string) => {
    const key = projectApprovalKey(ctx, root);
    if (getAccessMode() === "readonly") throw new Error("Workspace entry is blocked in readonly mode.");
    if (getAccessMode() === "full" || loadSessionSetting(ctx, key) === true) return;
    const approved = await confirmDestructive(ctx, "Enter an external project?",
      `Allow workspaces for ${root} in this thread? ubipi may fetch and fast-forward this checkout before creating a Git worktree. Integration and pushing follow your integration mode.`, undefined, true);
    if (!approved || ctx.signal?.aborted || getAccessMode() === "readonly") throw new Error("External project entry was not approved.");
    saveSessionSetting(pi, key, true);
  };

  /** Where to undo or revert an integration. A project thread cannot move to the checkout it integrated into without a task
   * there, so name that checkout if the service says it is this thread's. An open task in that checkout still refuses. */
  const integrationCheckout = async (ctx: ExtensionContext, id: string, signal?: AbortSignal): Promise<string> => {
    const cwd = executionCwd(ctx), root = loadWorkspace(id)?.destinationRoot;
    if (!projectThread || !root || !isManagedCheckout(root) || findGitRoot(cwd) === root || taskForCurrentContext(ctx)?.destinationRoot === root) return cwd;
    const open = taskWorkspacesForSession(sessionFile(ctx)).find(task => task.destinationRoot === root && !isWorkspaceFinalized(task));
    if (open) throw new Error(`Integrate or discard the unfinished task ${open.id} in that repository first.`);
    const { repos } = await projectRequest<ProjectThread>(ctx, "thread", {}, undefined, signal);
    const { path } = await projectRequest<{ path: string }>(ctx, "repository", { repo: threadRemote(root, repos).repo }, undefined, signal);
    if (canonicalPath(path) !== canonicalPath(root)) throw new Error("That integration is in another thread's checkout.");
    return root;
  };

  const enterWorkspace = async (args: string, ctx: ExtensionCommandContext) => {
      const file = sessionFile(ctx);
      const continuation = getWorkspaceContinuation(file);
      const record = loadWorkspace(args.trim());
      const owned = subagent ? record?.kind === "child" && record.id === process.env.UBIPI_WORKSPACE_ID
        : record?.kind === "task" && sameSessionFile(record.sourceSessionFile, sessionFile(ctx));
      if (!record || !owned || !record.retained || isWorkspaceFinalized(record)) {
        setPendingWorkspace(undefined);
        if (continuation) clearWorkspaceContinuation(continuation);
        publishWorkspaceState(ctx);
        throw new Error(`Task workspace is unavailable: ${args.trim()}`);
      }
      try {
        await ctx.waitForIdle();
        const moved = await moveToLocation(ctx, record.workspaceCwd, ctx.sessionManager.getLeafId(), {
          markLocation: true,
          workspaceId: record.id,
          workspaceLabel: record.label,
          sendMessage: pi.sendMessage,
          continueWith: "Continue the task in the new workspace.",
          onArrival: (nextCtx) => {
            setPendingWorkspace(undefined);
            setExpectedWorkspaceMissing(undefined);
            publishWorkspaceState(nextCtx);
            nextCtx.ui.notify(`Entered workspace ${record.label}.`, "info");
          },
        });
        if (!moved) throw new Error("Workspace switch was cancelled.");
        return moved;
      } catch (error) {
        // A subagent outside its worktree stays barred from the parent thread's checkout.
        if (subagent) delete process.env.UBIPI_WORKSPACE_ID;
        const pendingContinuation = getWorkspaceContinuation(file);
        if (!pendingContinuation || pendingContinuation === continuation) {
          const transitionPending = getPendingWorkspaceId() !== undefined;
          setPendingWorkspace(undefined);
          if (pendingContinuation) clearWorkspaceContinuation(pendingContinuation);
          if (transitionPending || pendingContinuation) publishWorkspaceState(ctx);
        }
        await updateWorkspace(record.id, (current) => {
          current.lifecycle = "retained";
          current.integrationReason = error instanceof Error ? error.message : String(error);
        });
        throw error;
      }
  };
  pi.registerCommand("ubipi-workspace-enter", { description: "Internal command that moves the current thread into its task worktree",
    handler: async (args, ctx) => { await enterWorkspace(args, ctx); } });

  pi.registerCommand("ubipi-workspace-restore", {
    description: "Restore the current branch's execution workspace after resuming Pi",
    handler: async (_args, ctx) => {
      const file = sessionFile(ctx);
      try {
        await ctx.waitForIdle();
        const location = activeLocation(ctx);
        if (location.cwd !== executionCwd(ctx)) {
          const moved = await moveToLocation(ctx, location.cwd, ctx.sessionManager.getLeafId(), {
            saveCursor: false,
            restore: true,
            onArrival: (nextCtx) => {
              setPendingWorkspace(undefined);
              publishWorkspaceState(nextCtx);
            },
          });
          if (!moved) throw new Error("Workspace restoration was cancelled.");
        } else {
          setPendingWorkspace(undefined);
          publishWorkspaceState(ctx);
        }
      } catch (error) {
        if (file && !getWorkspaceTransitionError(file)) {
          setWorkspaceTransitionError(file, `Workspace restoration failed: ${error instanceof Error ? error.message : String(error)} Resolve the cause, then restart the thread to retry.`);
        }
        const transitionPending = getPendingWorkspaceId() !== undefined;
        setPendingWorkspace(undefined);
        // A failed replacement may already have invalidated this context.
        try { if (transitionPending) publishWorkspaceState(ctx); } catch { /* Preserve the switch error. */ }
        throw error;
      }
    },
  });

  const returnWorkspace = async (args: string, ctx: ExtensionCommandContext) => {
      const file = sessionFile(ctx);
      const continuation = getWorkspaceContinuation(file);
      const id = args.trim();
      try {
        const record = loadWorkspace(id);
        if (!record || record.kind !== "task" || !sameSessionFile(record.sourceSessionFile, sessionFile(ctx))
          || (record.lifecycle !== "integration_pending" && record.lifecycle !== "discard_pending")
          || taskForCurrentContext(ctx)?.id !== id) {
          throw new Error(`No completed return transition for task workspace: ${id}`);
        }
        await ctx.waitForIdle();
        const lifecycle = record.lifecycle === "discard_pending" ? "discarded" : "integrated";
        const target = returnLocation(ctx, id);
        const moved = await moveToLocation(ctx, target.cwd, ctx.sessionManager.getLeafId(), {
          workspaceId: target.workspace?.id,
          workspaceLabel: target.workspace?.label,
          markLocation: true,
          sendMessage: pi.sendMessage,
          continueWith: lifecycle === "integrated"
            ? "Report the integration result, then continue any remaining work in the previous location."
            : "Report that the workspace was discarded and continue only if work remains.",
          onArrival: async (nextCtx) => {
            const cleaned = await removeTaskWorkspace(id, lifecycle);
            setPendingWorkspace(undefined);
            publishWorkspaceState(nextCtx);
            nextCtx.ui.notify(cleaned.lifecycle === "cleanup_failed"
              ? `Returned to the previous location, but cleanup failed: ${cleaned.integrationReason ?? cleaned.worktreePath}`
              : `${lifecycle === "integrated" ? "Integrated" : "Discarded"} ${record.label} and returned to the previous location.`,
              cleaned.lifecycle === "cleanup_failed" ? "warning" : "info");
          },
        });
        if (!moved) throw new Error("Return to the previous location was cancelled; the workspace was retained.");
        return moved;
      } catch (error) {
        const pendingContinuation = getWorkspaceContinuation(file);
        if (!pendingContinuation || pendingContinuation === continuation) {
          if (file && !getWorkspaceTransitionError(file)) {
            setWorkspaceTransitionError(file, `Workspace return failed: ${error instanceof Error ? error.message : String(error)} Resolve the cause, then restart the thread to retry.`);
          }
          const transitionPending = getPendingWorkspaceId() !== undefined;
          setPendingWorkspace(undefined);
          if (pendingContinuation) clearWorkspaceContinuation(pendingContinuation);
          try { if (transitionPending || pendingContinuation) publishWorkspaceState(ctx); } catch { /* Preserve the switch error. */ }
        }
        const retained = loadWorkspace(id);
        if (retained?.retained && returnPending(retained)) {
          await updateWorkspace(id, (current) => {
            current.integrationReason = error instanceof Error ? error.message : String(error);
          });
        }
        throw error;
      }
  };
  pi.registerCommand("ubipi-workspace-return", { description: "Internal command that returns this thread to its origin checkout",
    handler: async (args, ctx) => { await returnWorkspace(args, ctx); } });

  pi.registerCommand("ubipi-workspace-publish", {
    description: "Publish the current workspace state to the active host",
    handler: async (_args, ctx) => {
      restoreWorkspace({ reason: "resume" }, ctx);
    },
  });

  pi.registerCommand("ubipi-workspace-review", {
    description: "Review the current thread's workspace diff",
    handler: async (_args, ctx) => {
      const record = workspaceForContext(executionCwd(ctx), sessionFile(ctx));
      if (!record) {
        ctx.ui.notify("No workspace is available for the current thread.", "warning");
        return;
      }
      if (!existsSync(record.worktreePath)) {
        ctx.ui.notify(`Workspace path is missing: ${record.worktreePath}`, "warning");
        return;
      }

      const note = ignoredReviewNote(record);
      if (note) ctx.ui.notify(note.trim(), "warning");
      const review = launchWorkspaceReview(record);
      if (!review.launched) {
        const prefix = review.reason ? `Could not open a reviewer split: ${review.reason}\n\n` : "";
        ctx.ui.notify(
          `${prefix}Review the workspace from another terminal with:\n\n${reviewCommand(record)}${note}`,
          review.reason ? "warning" : "info",
        );
      }
    },
  });

  const applyIntegrationMode = async (mode: IntegrationMode, ctx: ExtensionContext) => {
    const changed = mode !== getIntegrationMode();
    setIntegrationMode(mode);
    if (changed) saveSessionSetting(pi, INTEGRATION_SETTING, mode);
    publishIntegrationMode(ctx);
    refreshWorkspaceTool(ctx, true);
    return { mode: getIntegrationMode() };
  };
  registerServiceOperation(pi, "integration.set", ({ mode }, ctx) => applyIntegrationMode(mode, ctx));
  registerServiceOperation(pi, "integration.cycle", ({ modes }, ctx) => applyIntegrationMode(modes[(modes.indexOf(getIntegrationMode()) + 1) % modes.length]!, ctx));

  pi.registerCommand("ubipi-integration-mode", {
    description: "Set workspace integration, push and discard policy: /ubipi-integration-mode ask|allowed|allowed-push",
    handler: async (args, ctx) => {
      const requestedMode = parseIntegrationMode(args);
      if (!requestedMode) {
        ctx.ui.notify("Usage: /ubipi-integration-mode ask|allowed|allowed-push", "warning");
        publishIntegrationMode(ctx);
        return;
      }

      await applyIntegrationMode(requestedMode, ctx);
      ctx.ui.notify(`Integration mode: ${getIntegrationMode()}`, "info");
    },
  });

  pi.registerCommand("ubipi-workspace", {
    description: "Show workspace details (status [id]) or a compact page (list [offset] [limit])",
    handler: async (args, ctx) => {
      const [action = "status", first, second, ...extra] = args.trim() ? args.trim().split(/\s+/) : [];
      if (action === "status" && second === undefined) {
        const record = first ? loadWorkspace(first) : undefined;
        if (first && !record) {
          ctx.ui.notify(`Unknown workspace: ${first}`, "warning");
          return;
        }
        publishWorkspaceState(ctx);
        ctx.ui.notify(await statusWithRepositories(ctx, record ?? workspaceForContext(executionCwd(ctx), sessionFile(ctx))), "info");
        return;
      }
      if (action === "list" && extra.length === 0) {
        try {
          ctx.ui.notify(workspaceList(first === undefined ? undefined : Number(first), second === undefined ? undefined : Number(second)).text, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        }
        return;
      }
      ctx.ui.notify("Usage: /ubipi-workspace status [id] | list [offset] [limit]", "warning");
    },
  });

  type WorkspaceParams = { action: WorkspaceAction; id?: string; repo?: string; projectDir?: string; offset?: number; limit?: number; ignoredFiles?: string[]; localOnly?: boolean; approved?: boolean; commitMessage?: string; checkpoint?: boolean; reason?: string };
  type Move = (action: "enter" | "return", id: string) => Promise<void>;
  let executeWorkspace: (callId: string, params: WorkspaceParams, signal: AbortSignal | undefined, update: unknown, ctx: ExtensionContext, move?: Move) => Promise<{ content: { type: "text"; text: string }[]; details: unknown; terminate?: boolean; cleanupAttempted?: boolean }>;
  class RepositoryEntryRefused extends Error {}
  async function finishProjectTask(ctx: ExtensionContext, record: WorkspaceRecord, message: string) {
    try {
      updateProjectLink(ctx, record, true);
      publishWorkspaceState(ctx);
      const cleaned = await removeTaskWorkspace(record.id, "integrated");
      if (cleaned.lifecycle === "cleanup_failed") message += " Cleanup pending: " + cleaned.integrationReason;
      return { content: [{ type: "text" as const, text: message }], details: cleaned, cleanupAttempted: true };
    } catch (error) {
      return { content: [{ type: "text" as const, text: message + " Cleanup pending: " + String(error) }], details: record, cleanupAttempted: true };
    }
  }
  const registerWorkspaceTool = (available: boolean, guidance: string[], publishes = false, hasRepos = false) => pi.registerTool({
    name: "workspace",
    defaultActive: false,
    label: "Workspace",
    exposure: available ? "direct" : "hidden",
    description: "Create/reuse a task worktree, inspect, integrate or discard. Undo removes a confirmed local integration at its branch tip, preserving working files and unrelated staging. Revert prepares a reversal commit when retaining history is explicitly requested. List returns workspace/thread IDs, newest first (default 20, max 50); status shows commit metadata and host-side Git status for the worktree and origin after sandbox cleanup."
      + " Ordinary threads deliver to GitHub default branches through open_pr unless direct push is explicitly configured. open_pr publishes the task and opens or reuses its PR. merge_pr merges that exact publication on approval and returns without reapplying it."
      + (publishes ? " Publish pushes the active workspace to this thread's own branch. Supply commitMessage for finished work or checkpoint=true for an intermediate WIP snapshot." : ""),
    promptSnippet: "Manage the current task's isolated Git worktree and integration lifecycle.",
    promptGuidelines: subagent ? SUBAGENT_GUIDANCE : [
      "Before editing a different Git repository, use workspace action=enter projectDir=<absolute checkout path> instead of writing directly. Use projectDir or id to switch between unfinished tasks. Integrate each separately; integration or discard returns to the previous unfinished task or thread home.",
      "Before making implementation changes with edit or write inside the git repository containing the current thread cwd, call workspace with action=enter as the only tool call in that assistant response, unless the current thread is already in an associated workspace. Ignored context files (AGENTS.md, CLAUDE.md) and the project .pi directory are carried over automatically and integrated like selected ignored files; installed .pi packages are shared, not integrated. To edit other existing ignored files, provide their paths relative to the original cwd in ignoredFiles on the first enter call; those files are copied and later integrated. Wait for the cwd switch before using more tools.",
      "Temporary probes, scripts, and generated artifacts may be created under $TMPDIR without entering a workspace; keep them outside the repository and remove them when finished.",
      "Call workspace with action=status when the expected workspace is missing, its lifecycle is unclear, or sandboxed git status reports unexpected files. Status inspects the host view after sandbox cleanup; sandbox protection placeholders are not evidence that real files appeared in the checkout.",
      "To preserve newly created ignored files, provide ignoredFiles on action=integrate, with paths relative to the original cwd. They must be ignored in the worktree and absent from the origin. You may also reserve absent paths on the first enter call. Keep these files in the worktree; do not manually copy them into the origin before integration. They are copied outside the Git commit after the ignore rule is applied.",
      "Switching workspaces leaves subagents in their original directories. Resolve dependent subagents before integrating or discarding their workspace.",
      "When workspace integration commits are enabled, supply commitMessage describing what changed and why. Leave pushing to the workspace tool; never push separately on your own.",
      "If committing could expose sensitive files, secrets, or has another safety concern, use question to ask the user before integration, even when integration is pre-authorized. Describe the concern without exposing secret values. If question is unavailable, cancelled, or the user declines, retain the workspace without integrating or committing. Integration permission does not approve a questionable commit.",
      "To remove an accidental local integration commit, use action=undo with its workspace id and a reason from the origin checkout. Undo requires explicit user confirmation even in allowed mode; approved=true is only for user-confirmed undo when no interactive UI is available, after disclosing the commit, branch and publication uncertainty. It removes only the recorded branch-tip commit, leaves working files unchanged and preserves unrelated staging. Known-pushed commits are refused; local remote-tracking refs cannot prove a commit was never pushed. Do not run reset/amend or other history rewriting directly.",
      "Use action=revert only when the user explicitly wants a reversal commit retaining the original history. Review and verify the prepared reversal, then follow the workspace delivery policy. Undo and revert do not restore included ignored-file updates; undo does not purge reflogs, saved refs or artifacts. Fix requests normally use a new corrective workspace and commit.",
      ...(hasRepos ? ["At a project workspace, read repositories directly by name. Use enter repo=<name> before editing, refresh repo=<name> to fast-forward a clean reference, and select a task by repo or id for delivery. Project links change in place; keep using the same relative paths. Outside a project workspace, enter switches directories. Do not clone project repositories yourself."] : []),
      ...guidance,
      "Call workspace with action=integrate, action=discard, or action=revert as the only tool call in that assistant response when the action changes the active workspace. Wait for the cwd switch before using more tools.",
    ],
    parameters: Type.Object({
      action: StringEnum(WORKSPACE_ACTIONS.filter(action => (publishes || action !== "publish") && (hasRepos || action !== "refresh")), { description: "Workspace lifecycle action." }),
      projectDir: Type.Optional(Type.String({ minLength: 1, description: "Enter only, instead of id. Git checkout path (relative to the thread home or absolute). Switch to its retained task workspace or create one at its root." })),
      ...(hasRepos ? { repo: Type.Optional(Type.String({ minLength: 1, description: "Select a project repository by name or URL instead of id or projectDir." })) } : {}) as { repo: TOptional<TString> },
      id: Type.Optional(Type.String({ description: "Workspace id for enter, status, integration, or discard; undo and revert require the original integration's workspace id." })),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "List only: zero-based offset (default 0). Use nextOffset from the previous page." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "List only: number of entries per page (default 20, maximum 50)." })),
      ignoredFiles: Type.Optional(Type.Array(Type.String(), { description: "Paths relative to the original cwd. Enter: copy existing ignored files or reserve absent paths. Integrate: select newly created ignored files absent from the origin. Selected files are copied separately, never committed." })),
      localOnly: Type.Optional(Type.Boolean({ description: "Integrate only: keep changes local without offering or attempting a push, even in allowed-push mode." })),
      approved: Type.Optional(Type.Boolean({ description: "User approval when no interactive UI is available: required for undo in every mode, and for integration/discard in ask mode. Does not bypass interactive confirmation." })),
      commitMessage: Type.Optional(Type.String({ minLength: 1, maxLength: 16384, description: publishes
        ? "For open_pr or finished publish: a descriptive title, blank line, and body explaining what changed and why. For integrate: required when automatic commits are enabled; reverts get a default message."
        : "For open_pr: title, blank line and body. Integration commit message: describe the changes and why. Required when automatic commits are enabled; reverts get a default message." })),
      checkpoint: Type.Optional(Type.Boolean({ description: "Project publish only: set true for an intermediate WIP snapshot instead of supplying commitMessage." })),
      reason: Type.Optional(Type.String({ minLength: 1, maxLength: 8192, description: "Undo/revert only: why the recorded integration should be undone. id identifies that integration's workspace." })),
    }),
    executionMode: "sequential",
    execute: executeWorkspace = async (_toolCallId, params, signal, _onUpdate, ctx, move: Move | undefined = undefined): ReturnType<typeof executeWorkspace> => {
      const action = params.action as WorkspaceAction;
      if (params.projectDir !== undefined && (action !== "enter" || params.id !== undefined || !params.projectDir.trim() || params.projectDir.includes("\0"))) {
        throw new Error("projectDir requires action=enter, a valid directory, and no id.");
      }
      const view = projectView(executionCwd(ctx));
      if (params.repo !== undefined && (params.id || params.projectDir || (!view && action !== "enter" && action !== "refresh") || ["undo", "revert", "list"].includes(action))) {
        throw new Error("Use repo instead of id or projectDir for project workspace actions.");
      }
      const removeWorkspace = async (id: string, lifecycle: "discarded") => {
        const discarded = await removeTaskWorkspace(id, lifecycle);
        if (discarded.lifecycle !== "active" && view?.some(r => r.id === id) && updateProjectLink(ctx, discarded, true)) publishWorkspaceState(ctx);
        return discarded;
      };
      if (view && params.repo && !view.some(r => r.name === params.repo!.toLowerCase() || r.url === params.repo)) {
        throw new RepositoryEntryRefused("Unknown project repository: " + params.repo);
      }
      const currentTask = () => view ? projectTask(ctx, params.repo, params.id) : taskForCurrentContext(ctx);
      if (action === "refresh") {
        if (subagent || !params.repo || getAccessMode() === "readonly") throw new Error("Refresh requires a repository and write access in the parent thread.");
        assertTransitionAllowed();
        const operation = signal ? AbortSignal.any([signal, runtimeCancellation.signal]) : runtimeCancellation.signal;
        const { path } = await projectRequest<{ path: string }>(ctx, "repository", { repo: params.repo }, undefined, operation);
        if (!isManagedCheckout(path)) throw new Error("Refresh requires a managed checkout.");
        const item = view?.find(r => r.checkout === path);
        try {
          await syncWorkspaceDestination(path, operation);
          if (item) delete item.warning;
          if (view && !item) await prepareProjectView(ctx, false, operation);
        } catch (error) {
          if (item && !item.id) item.warning = String(error);
          throw error;
        } finally { publishWorkspaceState(ctx); }
        return { content: [{ type: "text", text: "Refreshed " + params.repo }], details: { path } };
      }
      if (action === "status") {
        const record = params.id ? loadWorkspace(params.id) : workspaceForContext(executionCwd(ctx), sessionFile(ctx));
        if (params.id && !record) throw new Error(`Unknown workspace: ${params.id}`);
        const text = view && !params.id ? (await Promise.all(view.filter(r => !params.repo || r.name === params.repo.toLowerCase() || r.url === params.repo).map(async r => {
          const header = r.name + ": " + (r.warning ?? (r.id ? "editing" : "reference"));
          return r.id ? header + "\n" + await statusWithRepositories(ctx, projectTask(ctx, r.name)) : header;
        }))).join("\n\n") : await statusWithRepositories(ctx, record);
        publishWorkspaceState(ctx);
        return { content: [{ type: "text", text }], details: record ?? workspaceDisplayState(executionCwd(ctx), sessionFile(ctx)) };
      }
      if (action === "list") {
        const { text, details } = workspaceList(params.offset, params.limit);
        return { content: [{ type: "text", text }], details };
      }
      if (subagent) {
        if (action !== "enter") throw new Error("Subagents can only enter or inspect a workspace; the parent thread integrates and discards changes.");
        if (Object.keys(params).some(key => key !== "action")) throw new Error("Subagents enter the parent thread's workspace; action=enter takes no other parameters.");
        const assigned = process.env.UBIPI_WORKSPACE_ID;
        if (assigned) return { content: [{ type: "text", text: `Already in workspace ${assigned}.` }], details: loadWorkspace(assigned) };
        assertBashTransitionAllowed();
        const record = loadWorkspace(await requestSubagentWorkspace(ctx, signal));
        if (!record) throw new Error("The parent thread's workspace record is unavailable.");
        process.env.UBIPI_WORKSPACE_ID = record.id;
        publishWorkspaceContinuation(ctx, record.id);
        queueCommand(pi, `/ubipi-workspace-enter ${record.id}`);
        return { content: [{ type: "text", text: `Workspace ${record.label} is ready. Cwd switch to ${record.workspaceCwd} is queued; wait before using repository tools.` }], details: record, terminate: true };
      }
      if (params.commitMessage !== undefined && action !== "integrate" && action !== "publish" && action !== "open_pr") throw new Error("commitMessage only applies to action=integrate, action=open_pr or action=publish.");
      if (params.localOnly !== undefined && action !== "integrate") throw new Error("localOnly only applies to action=integrate.");
      if (params.checkpoint !== undefined && action !== "publish") throw new Error("checkpoint only applies to action=publish.");
      if (params.reason !== undefined && action !== "revert" && action !== "undo") throw new Error("reason only applies to action=undo or action=revert.");
      if (params.ignoredFiles !== undefined && action !== "enter" && action !== "integrate") {
        throw new Error("ignoredFiles only applies to action=enter or action=integrate.");
      }
      if (action === "enter" || action === "integrate" || action === "discard") assertBashTransitionAllowed();
      else if (TRANSITION_ACTIONS.has(action)) assertTransitionAllowed();
      if (action === "open_pr" || action === "merge_pr") {
        if (Object.keys(params).some(key => key !== "action" && !(view && (key === "repo" || key === "id")) && !(action === "open_pr" && key === "commitMessage"))) {
          throw new Error("open_pr requires only commitMessage. merge_pr takes no additional parameters.");
        }
        const active = currentTask();
        if (!active) throw new Error("Enter the active task workspace first.");
        const operation = signal ? AbortSignal.any([signal, runtimeCancellation.signal]) : runtimeCancellation.signal;
        const mode = getIntegrationMode();
        const authorize = async (): Promise<ProjectThread> => {
          const thread = serviceManaged(ctx) ? await projectRequest<ProjectThread>(ctx, "pr_thread", {}, undefined, operation)
            : { threadId: ctx.sessionManager.getSessionId(), name: pi.getSessionName() ?? "", managed: false };
          if (thread.managed) throw new Error("Managed threads publish their branch. Only the coordinator may deliver it with project_merge.");
          if (getAccessMode() === "readonly" || getIntegrationMode() !== mode) throw new Error("Readonly access or changed integration permissions. Check the current mode.");
          return thread;
        };
        const thread = await authorize();
        if (action === "open_pr") {
          const result = await publishBranch(active, thread, { commitMessage: params.commitMessage, openPr: true }, ctx, operation);
          const record = loadWorkspace(active.id);
          if (view && record && updateProjectLink(ctx, record)) publishWorkspaceState(ctx);
          const url = result.published && record?.threadBranch?.pr?.url;
          return { content: [{ type: "text", text: url ? `${result.text}\n- pull request: ${url}` : result.text }], details: record };
        }
        const { record, text } = await mergeWorkspacePr(active.id, thread, operation, async (question, diff) => {
          if (mode === "allowed-push") return;
          const approval = await requestPermission({ ...ctx, signal: operation }, { kind: "tool", scope: "merge_pr" }, "merge_pr",
            { text: diff, filetype: "diff" }, () => {}, false, { question });
          await approval.validate();
        }, async () => { await authorize(); });
        void deleteFinishedBranches(record.destinationRoot).catch(() => {});
        if (view) return finishProjectTask(ctx, record, text);
        publishWorkspaceContinuation(ctx, record.id);
        if (move) await move("return", record.id);
        else queueCommand(pi, `/ubipi-workspace-return ${record.id}`);
        return { content: [{ type: "text", text: `${text} Return queued; wait before using more tools.` }], details: record, terminate: true };
      }
      if (action === "publish") {
        if (Object.keys(params).some((key) => key !== "action" && !(view && (key === "repo" || key === "id")) && key !== "commitMessage" && key !== "checkpoint")) {
          throw new Error("action=publish takes only commitMessage or checkpoint=true and publishes the active task workspace to the thread's own branch.");
        }
        const active = currentTask();
        if (!active) throw new Error("Enter the task workspace to publish first.");
        const publishing = signal ? AbortSignal.any([signal, runtimeCancellation.signal]) : runtimeCancellation.signal;
        const { text } = await publishBranch(active, await projectRequest(ctx, "thread", {}, undefined, publishing),
          { commitMessage: params.commitMessage, checkpoint: params.checkpoint }, ctx, publishing);
        return { content: [{ type: "text", text }], details: loadWorkspace(active.id) };
      }
      if (action === "undo") {
        if (!params.id || !params.reason?.trim() || params.reason.includes("\0") || Buffer.byteLength(params.reason) > 8192) {
          throw new Error("Undo requires the recorded integration's workspace id and a reason (maximum 8 KiB, no NUL bytes).");
        }
        const cwd = await integrationCheckout(ctx, params.id, signal);
        const preview = await previewWorkspaceUndo(params.id, cwd, signal);
        const target = loadWorkspace(params.id)!;
        const prompt = `Remove ${target.integrationCommit!.oid} from ${preview.branch}?${target.integrationCommit!.undo ? "\nResume the interrupted undo." : ""}\n\nAffected paths:\n${preview.files.map(path => JSON.stringify(path)).join("\n")}\n\nReason: ${params.reason}\n\nWorking files stay unchanged; the commit's changes become unstaged (new files become untracked). Unrelated staging is preserved. Ignored-file updates are not restored. Reflogs, saved refs and artifacts may retain the commit.\n\nRemote-tracking refs may be stale. Confirm that this commit has not been pushed or shared.`;
        const confirmed = await confirmDestructive(ctx, "Remove local integration commit?", prompt, params.approved, true);
        if (!confirmed) return { content: [{ type: "text", text: `Commit undo was not approved; no branch or index changes were made.${getInteractionMode(ctx) === "noninteractive" ? `\n\n${prompt}` : ""}` }], details: undefined };
        assertBashTransitionAllowed();
        const record = await undoWorkspaceIntegration({ id: params.id, cwd, reason: params.reason, expected: preview }, signal);
        publishWorkspaceState(ctx);
        return { content: [{ type: "text", text: `Removed ${record.integrationCommit!.oid} from ${preview.branch}. Working files were left unchanged and unrelated staging preserved. The removed commit may remain in reflogs, saved refs and artifacts.\n\n${formatWorkspaceRecord(record)}` }], details: record };
      }
      if (action === "revert") {
        if (!params.id || !params.reason) throw new Error("Revert requires the recorded integration's workspace id and a reason.");
        const source = sessionFile(ctx);
        if (!source) throw new Error("Revert requires a persisted Pi session.");
        const destinationCwd = await integrationCheckout(ctx, params.id, signal);
        assertBashTransitionAllowed();
        const record = await createRevertWorkspace({ workspaceId: params.id, reason: params.reason,
          destinationCwd, externalProject: findGitRoot(destinationCwd) !== findGitRoot(ctx.sessionManager.getHeader()?.cwd ?? ctx.cwd) || undefined, sourceSessionFile: source }, signal);
        if (view && record.reverts?.prepared && updateProjectLink(ctx, record)) {
          publishWorkspaceState(ctx);
          return { content: [{ type: "text", text: formatWorkspaceRecord(record) }], details: record };
        }
        if (!record.reverts?.prepared) return {
          content: [{ type: "text", text: `Revert was not prepared; the destination was not changed. Inspect or discard the retained workspace.\n${formatWorkspaceRecord(record)}` }],
          details: record,
        };
        publishWorkspaceContinuation(ctx, record.id);
        if (move) await move("enter", record.id);
        else queueCommand(pi, `/ubipi-workspace-enter ${record.id}`);
        return { content: [{ type: "text", text: `Prepared reversal of ${record.reverts.commit}. Review and verify before integrating; integration creates a new commit, never rewrites history. Ignored-file changes from the original integration are not reversed.\n\n${formatWorkspaceRecord(record)}\n\nCwd switch queued; wait before using repository tools.` }], details: record, terminate: true };
      }
      if (action === "enter") {
        const source = sessionFile(ctx);
        if (!source) throw new Error("Task workspaces require a persisted Pi session.");
        const active = taskForCurrentContext(ctx);
        if (process.env.UBIPI_SPAWN_AGENT || (!active && workspaceForContext(executionCwd(ctx), source))) {
          throw new Error("Assigned subagents and unrelated worktrees cannot enter task workspaces.");
        }
        const home = ctx.sessionManager.getHeader()?.cwd ?? ctx.cwd;
        const homeRoot = findGitRoot(home);
        let { projectDir } = params;
        if (params.repo !== undefined) {
          try {
            projectDir = (await projectRequest<{ path: string }>(ctx, "repository", { repo: params.repo }, undefined, signal)).path;
          } catch (error) {
            throw new RepositoryEntryRefused(error instanceof Error ? error.message : String(error), { cause: error });
          }
          if (view && !view.some(r => r.checkout === projectDir && r.path)) throw new RepositoryEntryRefused("Repository link unavailable. Use refresh before entering.");
          if (getAccessMode() === "readonly") {
            return { content: [{ type: "text", text: `This thread is readonly. Its checkout of ${params.repo} is at ${projectDir}; read it there. Changes need a mode that allows editing, then the same call again.` }], details: undefined };
          }
          assertBashTransitionAllowed();
          const root = findGitRoot(projectDir);
          // The user approved the project's repositories by adding them. This also covers returning by id or path.
          if (root && root !== homeRoot && loadSessionSetting(ctx, projectApprovalKey(ctx, root)) !== true) saveSessionSetting(pi, projectApprovalKey(ctx, root), true);
        }
        let destinationCwd = home;
        let record = params.id ? loadWorkspace(params.id) : active;
        if (params.id && !record) throw new Error(`Unknown task workspace: ${params.id}`);
        if (projectDir !== undefined) {
          const requested = canonicalPath(resolveToolPath(projectDir, home));
          const root = findGitRoot(requested);
          if (!root || workspaceForContext(requested) || pathInside(workspaceStorageRoot(), requested)) {
            throw new Error("projectDir must identify a Git checkout outside managed worktrees.");
          }
          destinationCwd = root === homeRoot ? home : root;
          record = taskWorkspacesForSession(source).find(item => item.destinationRoot === root && !isWorkspaceFinalized(item));
        }
        if (record) {
          if (record.kind !== "task" || !sameSessionFile(record.sourceSessionFile, source)) {
            throw new Error(`Workspace ${record.id} is not a task owned by this thread.`);
          }
          if (!record.retained || isWorkspaceFinalized(record) || returnPending(record)) {
            throw new Error(`Workspace ${record.id} cannot be re-entered.`);
          }
          checkRequestedIgnoredFiles(record, params.ignoredFiles);
          if (active?.id === record.id && existsSync(record.worktreePath)) {
            publishWorkspaceState(ctx);
            return { content: [{ type: "text", text: `Already in task workspace.\n${formatWorkspaceRecord(record)}` }], details: record };
          }
        }
        const destinationRoot = record?.destinationRoot ?? findGitRoot(destinationCwd);
        if (!destinationRoot) throw new Error(`A Git checkout is required for workspace entry.${projectHasRepos() ? " Name one of the project's repositories with repo." : ""}`);
        const externalProject = record?.externalProject || destinationRoot !== homeRoot;
        if (externalProject) await approveProject(ctx, destinationRoot);
        if (getAccessMode() !== "readonly") void deleteFinishedBranches(destinationRoot).catch(() => {});
        if (!record) {
          const checkCheckout = () => {
            if (getAccessMode() === "readonly") throw new Error("Workspace entry is blocked in readonly mode.");
            if (findGitRoot(destinationCwd) !== destinationRoot || canonicalPath(destinationRoot) !== destinationRoot) {
              throw new Error("Project checkout changed during workspace entry. Retry with its current path.");
            }
          };
          checkCheckout();
          const operationSignal = signal ? AbortSignal.any([signal, runtimeCancellation.signal]) : runtimeCancellation.signal;
          if (readExtensionSettings().workspace?.["auto-pull"] !== false) {
            try {
              await syncWorkspaceDestination(destinationRoot, operationSignal);
            } catch (error) {
              operationSignal.throwIfAborted();
              const reason = error instanceof Error ? error.message : String(error);
              const proceed = await confirmDestructive(ctx, "Continue with the local checkout?",
                `Could not fast-forward ${destinationRoot}:\n${reason}\n\nCreate the workspace without syncing?`, undefined, true);
              if (!proceed) return { content: [{ type: "text", text: `Workspace entry cancelled. ${reason}` }], details: undefined, terminate: true };
            }
            operationSignal.throwIfAborted();
          }
          record = await createTaskWorkspace(destinationRoot, {
            kind: "task", destinationCwd, sourceSessionFile: source, ignoredFiles: params.ignoredFiles,
            externalProject: externalProject || undefined,
          }, operationSignal, () => {
            assertBashTransitionAllowed();
            checkCheckout();
          });
        }
        if (!existsSync(record.worktreePath)) {
          setExpectedWorkspaceMissing(record.id);
          throw new Error(`Retained workspace record points to a missing path: ${record.worktreePath}`);
        }
        if (view && updateProjectLink(ctx, record)) {
          publishWorkspaceState(ctx);
          return { content: [{ type: "text", text: "Ready at " + view.find(r => r.id === record.id)!.name + "/. Cwd unchanged. Read repository instructions before editing.\n" + formatWorkspaceRecord(record) }], details: record };
        }
        publishWorkspaceContinuation(ctx, record.id);
        if (move) await move("enter", record.id);
        else queueCommand(pi, `/ubipi-workspace-enter ${record.id}`);
        return {
          content: [{
            type: "text",
            text: `Workspace ${record.label} is ready. Cwd switch to ${record.workspaceCwd} is queued; wait before using repository tools.`,
          }],
          details: record,
          terminate: true,
        };
      }

      let selected = params.id ? loadWorkspace(params.id) : view ? currentTask() : workspaceForContext(executionCwd(ctx), sessionFile(ctx));
      if (!selected) {
        throw new Error(`No workspace available for action=${action}.`);
      }
      const conflict = subagentWorkspaceBlockReason(action === "integrate"
        ? [selected.worktreePath, selected.destinationRoot] : [selected.worktreePath]);
      if (conflict) throw new Error(conflict);
      if (action === "integrate") {
        if (selected.kind !== "task") {
          throw new Error("Top-level workspace integration only applies to task workspaces; child workspaces integrate through spawn_control.");
        }
        const active = currentTask();
        if (retainedChildWorkspaces(selected.id).length) {
          throw new Error(`Join or discard child workspaces before integrating ${selected.id}.`);
        }
        if (!active || active.id !== selected.id) {
          throw new Error(`Enter task workspace ${selected.id} before integrating it.`);
        }
        if (params.ignoredFiles?.length) selected = await includeNewIgnoredFiles(selected.id, params.ignoredFiles);
        await requireWorkspaceReview(selected.id, signal);
        const integrationMode = getIntegrationMode();
        const shouldCommit = integrationMode === "allowed-push" || selected.integrationCommit !== undefined || selected.reverts !== undefined
          || readExtensionSettings().workspace?.["auto-commit"] === true;
        let commitMessage = selected.integrationCommit?.message ?? (shouldCommit ? params.commitMessage : undefined);
        if (!commitMessage && selected.reverts) {
          commitMessage = `Revert ${selected.reverts.commit.slice(0, 12)}\n\n${selected.reverts.reason}`;
        }
        const requestMessage = () => serviceUi(ctx).input(JSON.stringify({ kind: "ubipi_input", prompt: "Commit message: what changed and why?", resumable: true }), undefined, { signal: ctx.signal });
        if (shouldCommit && !commitMessage) {
          if (getInteractionMode(ctx) !== "interactive") throw new Error("Automatic integration commits require commitMessage; retain the workspace until one is provided.");
          commitMessage = await requestMessage();
          if (!commitMessage?.trim()) return { content: [{ type: "text", text: "No commit message supplied. Workspace retained without integration." }], details: selected, terminate: true };
        }
        const localAction = commitMessage ? "Commit and return" : "Integrate and return";
        let decision = integrationMode !== "ask" || params.approved === true ? localAction : RETURN_ACTION;
        let push: PushPlan | undefined;
        const operationSignal = signal ? AbortSignal.any([signal, runtimeCancellation.signal]) : runtimeCancellation.signal;
        if (integrationMode === "ask" && getInteractionMode(ctx) === "interactive") {
          let firstPrompt = true;
          while (true) {
            const preview = await previewWorkspaceIntegration(selected.id, operationSignal);
            const plan = params.localOnly ? undefined : previewPush(selected.destinationRoot, selected.integrationCommit);
            const canPush = plan && !("skip" in plan) && await previewDirectPush(selected.destinationRoot, plan, operationSignal);
            const pushNote = canPush ? `Push destination: ${plan.target.label}.` + (plan.ahead
              ? ` Pushing also publishes ${plan.ahead} existing unpushed commit${plan.ahead === 1 ? "" : "s"}.` : "") : "";
            if (firstPrompt) {
              notifyWorkspaceIntegration(ctx);
              firstPrompt = false;
            }
            const prompt = `Apply ${selected.label} to ${selected.destinationRoot}?${commitMessage ? `\n\nCreate local commit:\n${commitMessage}` : ""}${ignoredReviewNote(selected)}${selected.includedIgnoredFiles?.length ? "\nIgnored-file updates stay outside the commit and Git undo." : ""}`;
            decision = await serviceUi(ctx).select(
              JSON.stringify({
                kind: "ubipi_compact_select", prompt, notify: false, resumable: true,
                preview: pushNote ? `${pushNote}\n\n${preview}` : preview, preview_kind: "workspace_summary",
              }),
              [localAction, ...(canPush ? [PUSH_ACTION] : []), REVIEW_ACTION, RETURN_ACTION],
              { signal: ctx.signal },
            ) ?? RETURN_ACTION;
            if (decision === PUSH_ACTION) {
              if (!canPush) decision = RETURN_ACTION;
              else if (!shouldCommit) {
                commitMessage = await requestMessage();
                if (!commitMessage?.trim()) decision = RETURN_ACTION;
              }
            }
            if ((decision === localAction || decision === PUSH_ACTION) && await previewWorkspaceIntegration(selected.id, operationSignal) !== preview) {
              if (!shouldCommit) commitMessage = undefined;
              ctx.ui.notify("Workspace or destination changes updated the integration summary. Review the refreshed preview before integrating.", "warning");
              continue;
            }
            if (decision === PUSH_ACTION) push = plan;
            if (decision !== REVIEW_ACTION) {
              break;
            }
            const review = launchWorkspaceReview(selected);
            if (!review.launched) {
              return retainedForManualReview(selected, review.reason);
            }
          }
        }
        if (decision !== localAction && decision !== PUSH_ACTION) {
          return {
            content: [{ type: "text", text: "Workspace retained without integration." }],
            details: selected,
            terminate: true,
          };
        }
        if (integrationMode === "allowed-push" && !params.localOnly) push = previewPush(selected.destinationRoot, selected.integrationCommit);
        if (push) {
          const block = await directPushBlock(selected.destinationRoot, push, operationSignal);
          if (block) {
            // The manual Integrate command can still finish locally. Keep an agent's task open for PR delivery.
            if (!move && !selected.integrationCommit) throw new Error(`${block} For local work only, use integrate with localOnly=true.`);
            push = { skip: block };
          }
          if (integrationMode === "allowed-push" && !("skip" in push) && push.ahead > 0 && !await confirmDestructive(ctx, "Push existing commits too?",
            `Pushing to ${push.target.label} would publish ${push.ahead} existing unpushed commit${push.ahead === 1 ? "" : "s"} along with this integration. Decline to keep the integration local.`, undefined, true)) {
            push = { skip: "Publishing existing commits was not approved." };
          }
        }
        if (getIntegrationMode() !== integrationMode) throw new Error("Integration mode changed. Retry with the current settings.");
        assertBashTransitionAllowed();
        const integrated = await integrateWorkspace(selected.id, operationSignal, { commitMessage, push });
        if (integrated.integration !== "applied" && integrated.integration !== "none") {
          return {
            content: [{
              type: "text",
              text: `Workspace was retained; integration=${integrated.integration}.\n${formatWorkspaceRecord(integrated)}${integrated.integrationReview?.applied ? `\n\nAlready applied in this attempt:\n${formatIntegrationSummary(integrated)}` : ""}`,
            }],
            details: integrated,
          };
        }
        // Not awaited: the remote may be slow or offline, and a later workspace action tries again.
        if (view) return finishProjectTask(ctx, integrated, formatIntegrationSummary(integrated));
        void deleteFinishedBranches(integrated.destinationRoot).catch(() => {});
        const result = integrated.integrationCommit?.push;
        if (result) ctx.ui.notify(result.message, result.status === "pushed" ? "info" : "warning");
        publishWorkspaceContinuation(ctx, integrated.id);
        if (move) await move("return", integrated.id);
        else queueCommand(pi, `/ubipi-workspace-return ${integrated.id}`);
        return {
          content: [{
            type: "text",
            text: `${integrated.integration === "none" ? "No changes needed in" : "Applied the task contribution to"} ${integrated.destinationRoot}.\n\n${formatIntegrationSummary(integrated)}\n\nThe return cwd switch is queued; wait before using more tools.`,
          }],
          details: integrated,
          terminate: true,
        };
      }

      if (selected.kind === "task" && retainedChildWorkspaces(selected.id).length) {
        throw new Error(`Join or discard child workspaces before discarding ${selected.id}.`);
      }
      const prepared = await prepareWorkspaceDiscard(selected.id);
      const changed = prepared.changedFiles.length > 0 ? prepared.changedFiles.join("\n") : "(no changed files)";
      const included = prepared.includedIgnoredFiles?.length
        ? `\n\nIncluded ignored files (not in the recovery patch):\n${prepared.includedIgnoredFiles.map((file) => file.path).join("\n")}`
        : "";
      const unpreserved = prepared.unpreservedFiles && prepared.unpreservedFiles.length > 0
        ? `\n\nIgnored untracked files not included in the recovery patch:\n${prepared.unpreservedFiles.join("\n")}`
        : "";
      const question = `Discard ${prepared.label} and remove its worktree?`;
      const contents = `Workspace changes:\n${changed}${included}${unpreserved}\n\nRecovery patch: ${prepared.resultPatchPath}`;
      const branch = prepared.threadBranch && !prepared.threadBranch.closed
        ? publishedBranches(listWorkspaces()).find(({ records }) => records.some(({ id }) => id === prepared.id)) : undefined;
      const unmerged = branch && !branch.merged ? branch : undefined;
      const localNote = unmerged && privateBranch(prepared.destinationRoot)
        ? `\n\nIts commits also stay on the local branch in ${prepared.destinationRoot}, so a later publish includes them again.` : "";
      let confirmed: boolean, deleteBranch = false;
      if (unmerged && getIntegrationMode() === "ask" && getInteractionMode(ctx) === "interactive") {
        const others = unmerged.records.length - 1;
        const decision = await serviceUi(ctx).select(JSON.stringify({ kind: "ubipi_compact_select", notify: false, resumable: true,
          preview: contents,
          prompt: `${question}\n\nThis thread published work that is not merged:\n- repository: ${unmerged.repo}\n- ref: ${unmerged.ref}\n- commit: ${unmerged.commit}${others ? `\nThe branch also has work from ${others} other workspace${others === 1 ? "" : "s"} of this thread.` : ""}${localNote}` }),
        [DISCARD_KEEP_ACTION, DISCARD_DELETE_ACTION, RETURN_ACTION], { signal: ctx.signal });
        deleteBranch = decision === DISCARD_DELETE_ACTION;
        confirmed = deleteBranch || decision === DISCARD_KEEP_ACTION;
      } else confirmed = await confirmDestructive(ctx, "Discard workspace?", `${question}\n\n${contents}`, params.approved);
      if (!confirmed) {
        return { content: [{ type: "text", text: "Workspace discard was not approved." }], details: prepared };
      }
      assertBashTransitionAllowed();
      const branchNote = !unmerged ? "" : !deleteBranch ? `\n\nThe remote branch ${unmerged.ref} was kept; its work is not merged.${localNote}`
        : `\n\n${await deleteUnmergedBranch(unmerged, prepared.id)}${localNote}`;
      const active = workspaceForContext(executionCwd(ctx), sessionFile(ctx));
      if (prepared.kind === "task" && active?.id === prepared.id) {
        await withBashTransition(async () => {
          await updateWorkspace(prepared.id, (current) => {
            assertBashTransitionAllowed();
            current.lifecycle = "discard_pending";
          });
          publishWorkspaceContinuation(ctx, prepared.id);
        });
        if (move) await move("return", prepared.id);
        else queueCommand(pi, `/ubipi-workspace-return ${prepared.id}`);
        return {
          content: [{
            type: "text",
            text: `Discard approved. The return cwd switch is queued; wait before using more tools.${branchNote}`,
          }],
          details: prepared,
          terminate: true,
        };
      }
      const discarded = await removeWorkspace(prepared.id, "discarded");
      return {
        content: [{ type: "text", text: discarded.lifecycle === "cleanup_failed"
          ? `Discard cleanup incomplete (${discarded.retained ? "worktree retained" : "worktree removed"}): ${discarded.integrationReason ?? discarded.worktreePath}. Recovery patch: ${discarded.resultPatchPath}${branchNote}`
          : `Discarded ${discarded.label}. Recovery patch: ${discarded.resultPatchPath}${branchNote}` }],
        details: discarded,
        cleanupAttempted: true,
      };
    },
  });

  /** Offered together with publishing, which it includes. Never registered in sessions that cannot use it. */
  const registerCheckTool = (available: boolean) => pi.registerTool({
    name: "check_on_host", label: "Check on another host", executionMode: "sequential", exposure: available ? "direct" : "hidden",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    description: "Have something checked on another host, for example a test that only runs on a Mac. This automatically publishes a checkpoint of the active task workspace to this thread's own branch, and a separate thread on that host runs the check at exactly that commit, in a worktree of its own. It returns at once; the result arrives later as a message, also when the host is offline now or the check cannot run. Do not poll or wait for it. A check must be safe to run again. What it changes is thrown away, so it cannot fix anything.",
    parameters: Type.Object({
      repo: Type.Optional(Type.String({ description: "Project repository when several tasks are open." })),
      host: Type.String({ description: "Name or ID of the other host." }),
      run: Type.String({ description: "What to run, with everything needed: the check thread does not see this conversation, and its worktree has no ignored files or installed dependencies. At most 16 KiB." }),
      expect: Type.String({ description: "What should happen if the work is correct. At most 16 KiB." }),
    }),
    async execute(toolCallId, { repo, host, run, expect }, signal, _update, ctx) {
      const operationSignal = signal ? AbortSignal.any([signal, runtimeCancellation.signal]) : runtimeCancellation.signal;
      assertTransitionAllowed();
      const active = projectTask(ctx, repo) ?? taskForCurrentContext(ctx);
      if (!active) throw new Error("Enter the task workspace to check first.");
      const thread = await projectRequest<ProjectThread>(ctx, "thread", {}, undefined, operationSignal);
      const check = { host, repo: threadRemote(active.destinationRoot, thread.repos).repo, run, expect };
      // What is known to be impossible is refused before anything is pushed.
      const target = await projectRequest<string>(ctx, "check_target", check, undefined, operationSignal);
      const { text, published } = await publishBranch(active, thread, { checkpoint: true }, ctx, operationSignal);
      if (published) await projectRequest(ctx, "check", { ...check, ...published }, callId(ctx, toolCallId), operationSignal);
      return { content: [{ type: "text", text: `${published ? `Requested a check on ${target}. The result will arrive as a message. If your turn ends before that, say in your reply that this check is pending.` : "No check was requested."}\n\n${text}` }], details: loadWorkspace(active.id) };
    },
  });

  let toolContext: string | undefined;
  let checksOffered = false;
  let toolDirectory: { cwd: string; active?: WorkspaceRecord; gitRoot?: string; autoCommit: boolean } | undefined;
  function refreshWorkspaceTool(ctx: ExtensionContext, reuseDirectory = false): void {
    // Tree navigation restores branch settings, but does not change the runtime's directory.
    if (!reuseDirectory || toolDirectory?.cwd !== executionCwd(ctx)) {
      toolDirectory = {
        cwd: executionCwd(ctx),
        active: workspaceForContext(executionCwd(ctx), sessionFile(ctx)),
        gitRoot: displayedGitRoot(executionCwd(ctx)),
        autoCommit: readExtensionSettings().workspace?.["auto-commit"] === true,
      };
    }
    const { active, gitRoot, autoCommit } = toolDirectory;
    // Keep recovery available when a previously assigned workspace is missing.
    const hasRepos = projectHasRepos();
    const available = !!gitRoot || projectThread || !!getExpectedWorkspaceMissing();
    // The project extension gets eligibility from the service before every run.
    const publishes = projectCanPublish();
    // Without the workspace tool there is nothing to publish.
    const checks = available && publishes && pi.getActiveTools().includes("workspace");
    if (checks !== checksOffered) registerCheckTool(checksOffered = checks);
    const guidance = [
      directGitHubDelivery()
        ? "Ordinary threads can use workspace integrate for direct GitHub delivery unless the user requests a PR."
        : "For changes intended for a GitHub default branch, use a PR even in allowed-push mode. Use workspace integrate for non-GitHub remotes or to stay on the current feature branch. Do not retarget feature work to the default branch without a user request. For local work only, use integrate with localOnly=true.",
      "For a PR, use workspace open_pr with commitMessage (title, blank line, body), review and correct via open_pr, then merge_pr alone and wait for the return. Never bypass a failed PR merge. Managed workers publish for their coordinator and must not merge. Direct edits outside a task workspace need no integration.",
      autoCommit || getIntegrationMode() === "allowed-push" || active?.reverts || active?.integrationCommit
        ? "Workspace integration commits are enabled. Supply a descriptive commitMessage. Revert integrations always create a commit."
        : "Automatic integration commits are disabled by user configuration; normal integration applies changes uncommitted.",
      "The workspace tool enforces the current integration mode for task integration and discard. Follow the latest mode notice.",
      ...(publishes ? ["When sharing finished work for review, call workspace action=publish with commitMessage: a short, specific title followed by a blank line and a body explaining what changed and why. Use workspace action=publish with checkpoint=true only to share an intermediate snapshot, and omit commitMessage. Publishing creates or updates the thread's own remote branch, returns the remote, ref and commit, and never changes the user's own checkout. In a project checkout that ubipi made, the same commit also goes on its local branch, and integration then adds only later edits. The branch is deleted once its work is on the remote's default branch, or integrated and pushed. Never push that branch, or any other, yourself."] : []),
    ];
    const nextContext = JSON.stringify([available, guidance, hasRepos]);
    if (nextContext === toolContext) return;
    registerWorkspaceTool(available, guidance, publishes, hasRepos);
    toolContext = nextContext;
  }

  // Let native defaultTools select it at startup. session_start resolves whether
  // the directory supports workspaces before any model request is made.
  registerWorkspaceTool(true, []);
  // The service's last step before a check thread gets its task. It starts no turn, and it can be repeated: a start is retried
  // until its task is delivered. A refusal is an answer for the thread that asked, not a failure of this session.
  registerServiceOperation(pi, "workspace.checkout", async ({ repo, ref, commit }, ctx) => {
    const checkout = ctx.sessionManager.getHeader()?.cwd, source = sessionFile(ctx);
    if (!checkout || !source) return;
    let record = taskWorkspacesForSession(source).find(({ startedFrom }) => startedFrom?.commit === commit);
    if (!record || taskForCurrentContext(ctx)?.id !== record.id) {
      try {
        record ??= await createBranchWorkspace({ checkout, repos: [repo], repo, ref, commit, ancestor: true, sourceSessionFile: source }, runtimeCancellation.signal);
      } catch (error) { return { changed: false, status: (error instanceof Error ? error.message : String(error)).slice(0, 512) }; }
      if (!await moveToLocation(ctx, record.workspaceCwd, ctx.sessionManager.getLeafId(), { markLocation: true, workspaceId: record.id, workspaceLabel: record.label })) {
        throw new Error("Workspace switch was cancelled.");
      }
    }
    return { changed: true, workspaceId: record.id, commit };
  });
  for (const operation of ["workspace.refresh", "workspace.enter", "workspace.integrate", "workspace.discard", "workspace.revert", "workspace.undo"] as const) {
    registerServiceOperation(pi, operation, async (payload, ctx) => {
      if (!ctx.isIdle()) return;
      const action = operation.slice("workspace.".length) as "refresh" | "enter" | "integrate" | "discard" | "revert" | "undo";
      const selected = payload.id ? loadWorkspace(payload.id) : workspaceForContext(executionCwd(ctx), sessionFile(ctx));
      if (payload.id && !selected) return;
      if (selected && (selected.kind !== "task" || action !== "revert" && action !== "undo" && !sameSessionFile(selected.sourceSessionFile, sessionFile(ctx)))) return;
      let moved = false;
      let refusal: string | undefined;
      const result = await executeWorkspace("service", { ...payload, action }, ctx.signal, undefined, ctx, async (transition, id) => {
        if (transition === "enter") await enterWorkspace(id, ctx);
        else await returnWorkspace(id, ctx);
        moved = true;
      }).catch((error: unknown) => {
        if (error instanceof RepositoryEntryRefused || action === "refresh" && !(error instanceof CheckoutRefreshUncertain)) {
          refusal = error instanceof Error ? error.message : String(error);
          return;
        }
        if (!(error instanceof WorkspaceReviewRequired)) throw error;
        ctx.ui.notify(error.message, "warning");
      });
      if (!result) return refusal ? { refusal } : undefined;
      if (action === "refresh") return { changed: true };
      const record = result.details as WorkspaceRecord;
      const current = record?.id ? loadWorkspace(record.id) : undefined;
      if (action === "undo") return current?.integrationCommit?.status === "undone"
        ? { changed: true, workspaceId: current.id, commit: current.integrationCommit.oid, status: "undone" } : undefined;
      const cleanupIncomplete = current?.lifecycle === "cleanup_failed" && (moved || result.cleanupAttempted === true);
      const linked = (action === "enter" || action === "revert" && current?.reverts?.prepared === true)
        && !!current && projectView(executionCwd(ctx))?.some(repo => repo.id === current.id);
      const changed = moved || linked || result.cleanupAttempted === true && !!current
        && (current.lifecycle === "integrated" || current.lifecycle === "discarded" || cleanupIncomplete && !current.retained);
      const commitData = { commit: current?.integrationCommit?.oid, reverts: current?.reverts?.commit, push: current?.integrationCommit?.push };
      if (cleanupIncomplete) {
        return { changed, workspaceId: current.id, lifecycle: current.lifecycle, integration: current.integration, status: "cleanup_incomplete", ...commitData };
      }
      if (action === "revert" && current && !moved && !linked) return { changed: true, workspaceId: current.id, lifecycle: current.lifecycle, integration: current.integration, status: "revert_not_prepared", ...commitData };
      if (!changed && !(action === "enter" && current?.lifecycle === "active")) {
        if (current?.integrationReview?.applied) throw new Error("Workspace integration may be partially applied; inspect retained review data");
        return;
      }
      return { changed, workspaceId: current?.id, lifecycle: current?.lifecycle, integration: current?.integration, ...commitData };
    });
  }
}
