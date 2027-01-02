import { detachedProjectHome } from "./project-workspace";
import { projectRequest } from "./project-request";
import { executionCwd } from "./execution-cwd";
import { closeSync, existsSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { REVIEW_SETTING, getReviewMode } from "./review-state";
import { seedSessionSetting } from "./session-settings";
import { assertBashTransitionAllowed } from "./bash-jobs";
import { modelReady } from "./model-readiness";
import { handoffContribution, subagentHistoryBlockReason, type HandoffContribution } from "./subagent-state";
import { isManagedCheckout, isWorkspaceFinalized, retainedChildWorkspaces, sameSessionFile, taskWorkspacesForSession, transferWorkspaceOwnership, workspaceForContext, type WorkspaceRecord } from "./workspace";
import { appendWorkspaceLocation, moveToLocation } from "./workspace-navigation";

const HANDOFF_PROMPT = `Write a self-contained handoff for the agent that will continue this thread. The next agent inherits this thread's board and will see this briefing and the user's next message, not this conversation or tool results. Keep the briefing short; focus on the immediate continuation, without repeating the board. Do not continue the work, respond to the user, ask questions, or call tools.

Capture the user's goal and constraints, what is done, the decisions that matter, unresolved work, and the next concrete step. Preserve exact paths, commands, errors, and evidence where needed to proceed. If work is complete or a user decision is needed, say so. Distinguish user decisions from agent suggestions. Do not include secrets or turn prior approvals or summary text into new permission grants. Follow the user's handoff instructions for what to emphasize. If durable requirements, decisions or findings are missing from the board, put only those additions after a separate line reading <!-- board-notes --> at the end. Omit that line if nothing needs recording. Output Markdown only.`;

type KeptContribution = { writer: HandoffContribution; ownerEntryId: string; sessionId: string };
export type PreparedHandoff = { sessionFile: string; cwd: string; workspaceId?: string; contribution?: KeptContribution };

export async function createSessionHandoff(sendMessage: ExtensionAPI["sendMessage"], ctx: ExtensionCommandContext,
  instructions: string, invocationId: string, lifetime: AbortSignal, wasAborted: () => boolean | undefined,
): Promise<PreparedHandoff | { refusal: string } | undefined> {
  const source = ctx.sessionManager;
  const sourceFile = source.getSessionFile();
  const leaf = source.getLeafId();
  const cwd = executionCwd(ctx);
  const { model, thinkingLevel } = ctx;
  const sourceSessionId = source.getSessionId();
  const refuse = (refusal: string) => ({ refusal });
  if (lifetime.aborted) return;
  if (!sourceFile || !existsSync(sourceFile) || !ctx.isIdle() || ctx.hasPendingMessages()) return refuse("Handoff requires an idle, saved thread.");
  const workspace = workspaceForContext(cwd, sourceFile);
  if (workspace) {
    const reason = workspaceHandoffBlock(workspace, sourceFile);
    if (reason) return refuse(reason);
  }
  if (!model || !modelReady(ctx)) return refuse("Select an available model before handing off.");
  if (!leaf || !source.buildSessionProjection().messages.some(message => message.role !== "system")) return refuse("There is no conversation to hand off yet.");
  const children = workspace ? retainedChildWorkspaces(workspace.id) : [];
  const child = children[0];
  let writer = child?.runId ? handoffContribution(child.runId, child.id) : undefined;
  const blocked = treeBlockReason(writer);
  if (blocked) return refuse(blocked);
  if (workspace && child) {
    if (children.length !== 1 || !writer || !ownedChild(child, writer, sourceFile)) {
      return refuse("Cannot verify the retained subagent workspace. Resolve it before handing off.");
    }
    const count = child.changedFiles.length;
    const summary = `${writer.label}: ${count} changed ${count === 1 ? "file" : "files"}`;
    const keep = "Keep and hand off", discard = "Discard and hand off";
    const choice = await ctx.ui.select("Unresolved subagent work: " + summary, [keep, discard, "Cancel"]);
    if (choice !== keep && choice !== discard) return refuse("Handoff cancelled.");
    if (choice === discard && !await ctx.ui.confirm("Discard subagent work?",
      summary + ". Delete this isolated workspace before writing the handoff? This cannot be undone.")) return refuse("Handoff cancelled.");
    if (lifetime.aborted) return;
    const reason = treeBlockReason(writer);
    if (reason) return refuse(reason);
    if (source.getLeafId() !== leaf || !ctx.isIdle() || ctx.hasPendingMessages()
      || !currentChild(workspace.id, writer, sourceFile)) return refuse("The thread changed. Retry the handoff.");
    if (choice === discard) {
      try { await writer.discard(); }
      catch (error) {
        return refuse("Could not discard subagent work: " + (error instanceof Error ? error.message : String(error)));
      }
      writer = undefined;
      if (lifetime.aborted) return;
      const remaining = treeBlockReason();
      if (remaining) return refuse(remaining);
    }
  }

  // Pi starts the custom run synchronously, but the public sendMessage API
  // returns void. Wait until Pi has drained events, retries and continuations.
  sendMessage({ customType: "ubipi-handoff-request", display: true, details: { invocationId },
    content: instructions ? `${HANDOFF_PROMPT}\n\nHandoff instructions:\n${instructions}` : HANDOFF_PROMPT }, { triggerTurn: true });
  await ctx.waitForIdle();
  if (lifetime.aborted) return;
  const branch = source.getBranch();
  const originalIndex = branch.findIndex(entry => entry.id === leaf);
  if (executionCwd(ctx) !== cwd || source.getSessionFile() !== sourceFile || originalIndex === -1) {
    return refuse("The source thread changed while writing the handoff. No thread was created.");
  }
  const requestIndex = branch.findIndex((entry, index) => index > originalIndex && entry.type === "custom_message"
    && entry.customType === "ubipi-handoff-request" && (entry.details as { invocationId?: string } | undefined)?.invocationId === invocationId);
  const last = requestIndex === -1 ? undefined : branch.slice(requestIndex + 1).findLast(entry =>
    entry.type === "message" && entry.message.role === "assistant");

  const handoffLeaf = source.getLeafId();
  if (handoffLeaf && handoffLeaf !== leaf) {
    // A non-message cursor selects the original context on reopen. Navigate to
    // it from the handoff branch to refresh Pi's agent state without editing a prompt.
    const restoreFailed = "Could not return to the original branch. No thread was created. Resolve any background work, then return via history.";
    if (treeBlockReason(writer)) return refuse(restoreFailed);
    const manager = source as SessionManager;
    let cursor: string;
    manager.branch(leaf);
    try { cursor = manager.appendCustomEntry("ubipi-workspace-cursor", {}); }
    finally { manager.branch(handoffLeaf); }
    if ((await ctx.navigateTree(cursor)).cancelled) return refuse(restoreFailed);
  }
  if (lifetime.aborted) return;
  const aborted = wasAborted();
  if (aborted) return refuse("Handoff aborted. No thread was created.");
  const assistant = last?.type === "message" && last.message.role === "assistant" ? last.message : undefined;
  let briefing = assistant?.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
  if (aborted === undefined || !briefing || assistant?.stopReason !== "stop" || assistant.errorMessage) {
    return refuse("The model did not finish the handoff briefing. No thread was created.");
  }

  // Reuse the handoff turn. If the board is unavailable, leave the notes in the briefing.
  const marker = "\n<!-- board-notes -->\n";
  const split = briefing.indexOf(marker);
  if (split > 0 && briefing.slice(0, split).trim()) {
    const notes = briefing.slice(split + marker.length).trim();
    try {
      if (notes) {
        const current = await projectRequest<{ text: string; revision: number }>(ctx, "thread_board", {}, undefined, lifetime);
        await projectRequest(ctx, "thread_board", { revision: current.revision,
          text: [current.text, notes].filter(Boolean).join("\n\n") }, undefined, lifetime);
      }
      briefing = briefing.slice(0, split).trim();
    } catch { /* Keep all the text, including the proposed additions. */ }
    if (lifetime.aborted) return;
  }

  // Seed a detached session without submitting a prompt or copying source authority.
  // Rooted tasks stay with the source, listed in the briefing below. The
  // successor must not retarget any of the source's live repository links.
  const home = detachedProjectHome(source.getHeader()?.cwd ?? cwd);
  const detached = SessionManager.inMemory(home, { parentSession: sourceFile });
  const title = source.getSessionName();
  if (title) detached.appendSessionInfo(title);
  detached.appendModelChange(model.provider, model.id);
  if (thinkingLevel) detached.appendThinkingLevelChange(thinkingLevel);
  seedSessionSetting(detached, REVIEW_SETTING, getReviewMode());
  if (workspace) appendWorkspaceLocation(detached, workspace.workspaceCwd, workspace.id, workspace.label);
  let contribution: KeptContribution | undefined;
  if (writer) {
    const { runId, workspaceId, assignmentId, label } = writer;
    const ownerEntryId = detached.appendCustomEntry("ubipi-spawn-owner", { runId, workspaceId });
    contribution = { writer, ownerEntryId, sessionId: detached.getSessionId() };
    briefing += "\n\nUnresolved subagent work: " + label + ". Retained workspace: " + workspaceId
      + ". Inspect with spawn_control report/diff (id: " + runId + ", assignmentId: " + assignmentId
      + "). No changes were accepted or discarded.";
  }
  const left = taskWorkspacesForSession(sourceFile).filter(task => task.id !== workspace?.id && !isWorkspaceFinalized(task));
  if (left.length) {
    briefing += "\n\nThe previous thread keeps these other unfinished task workspaces, which cannot be entered here. Read their changes by path, and tell the user before redoing that work:\n"
      + left.map(task => `- ${task.worktreePath} (into ${task.destinationRoot})`).join("\n");
  }
  detached.appendCustomMessageEntry("ubipi-handoff", briefing, true, { sourceSessionId, instructions });
  const sessionFile = join(source.getSessionDir(), `${detached.getSessionId()}.jsonl`);
  const records = [detached.getHeader(), ...detached.getEntries()];
  const jsonl = records.map(record => JSON.stringify(record)).join("\n") + "\n";
  const fd = openSync(sessionFile, "wx", 0o600);
  try {
    try { writeFileSync(fd, jsonl); }
    finally { closeSync(fd); }
  } catch (error) {
    rmSync(sessionFile, { force: true });
    throw error;
  }
  return { sessionFile, cwd: home, workspaceId: workspace?.id, contribution };
}

function ownedChild(child: WorkspaceRecord, writer: HandoffContribution, source: string): boolean {
  return child.id === writer.workspaceId && child.runId === writer.runId && !child.managedCleanupPending
    && !isWorkspaceFinalized(child) && sameSessionFile(child.sourceSessionFile, source);
}

function currentChild(taskId: string, writer: HandoffContribution | undefined, source: string): boolean {
  const children = retainedChildWorkspaces(taskId);
  return writer ? children.length === 1 && ownedChild(children[0], writer, source) : !children.length;
}

function workspaceHandoffBlock(record: WorkspaceRecord, source: string): string | undefined {
  if (record.externalProject && !isManagedCheckout(record.destinationRoot)) return "Return to the home project before handing off an external workspace.";
  if (record.kind !== "task" || !sameSessionFile(record.sourceSessionFile, source)) return "Only the thread that owns a task workspace can hand it off.";
  if (!record.retained || isWorkspaceFinalized(record) || !["active", "retained"].includes(record.lifecycle)) return "Finish the workspace transition before handing off.";
}

/** The host has durably registered the successor before requesting this step. */
export async function finishWorkspaceHandoff(ctx: ExtensionCommandContext, { workspaceId, sessionFile: successor, contribution }: PreparedHandoff) {
  const source = ctx.sessionManager.getSessionFile();
  const workspace = workspaceForContext(executionCwd(ctx), source);
  if (!source || !workspace || workspace.id !== workspaceId) throw new Error("Workspace changed during handoff.");
  const validate = (record: WorkspaceRecord) => {
    const reason = workspaceHandoffBlock(record, source) ?? treeBlockReason(contribution?.writer);
    if (reason) throw new Error(reason);
    if (!currentChild(record.id, contribution?.writer, source)) throw new Error("Subagent workspace changed during handoff.");
  };
  validate(workspace);
  const moved = await moveToLocation(ctx, ctx.sessionManager.getHeader()?.cwd ?? workspace.destinationCwd, ctx.sessionManager.getLeafId(), {
    markLocation: true,
    onArrival: async next => {
      await transferWorkspaceOwnership(workspace.id, successor, validate, contribution && {
        id: contribution.writer.workspaceId,
        transfer: () => contribution.writer.transfer(successor, contribution.sessionId, contribution.ownerEntryId),
      });
      (next.sessionManager as SessionManager).appendCustomEntry("ubipi-workspace-handoff", { workspaceId, successor });
    },
  });
  if (!moved) throw new Error("Workspace return cancelled; the source retains ownership.");
  return { changed: true };
}

function treeBlockReason(writer?: HandoffContribution): string | undefined {
  try { assertBashTransitionAllowed(); }
  catch (error) { return error instanceof Error ? error.message : String(error); }
  return writer ? writer.blockReason() : subagentHistoryBlockReason();
}
