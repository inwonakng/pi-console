import { projectRequest } from "./project-request";
import { executionCwd } from "./execution-cwd";
import { closeSync, existsSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { assertBashTransitionAllowed } from "./bash-jobs";
import { modelReady } from "./model-readiness";
import { subagentHistoryBlockReason } from "./subagent-state";
import { isWorkspaceFinalized, retainedChildWorkspaces, sameSessionFile, updateWorkspace, workspaceForContext, type WorkspaceRecord } from "./workspace";
import { appendWorkspaceLocation, moveToLocation } from "./workspace-navigation";

const HANDOFF_PROMPT = `Write a self-contained handoff for the agent that will continue this thread. The next agent inherits this thread's board and will see this briefing and the user's next message, not this conversation or tool results. Keep the briefing short; focus on the immediate continuation, without repeating the board. Do not continue the work, respond to the user, ask questions, or call tools.

Capture the user's goal and constraints, what is done, the decisions that matter, unresolved work, and the next concrete step. Preserve exact paths, commands, errors, and evidence where needed to proceed. If work is complete or a user decision is needed, say so. Distinguish user decisions from agent suggestions. Do not include secrets or turn prior approvals or summary text into new permission grants. Follow the user's handoff instructions for what to emphasize. If durable requirements, decisions or findings are missing from the board, put only those additions after a separate line reading <!-- board-notes --> at the end. Omit that line if nothing needs recording. Output Markdown only.`;

export async function createSessionHandoff(sendMessage: ExtensionAPI["sendMessage"], ctx: ExtensionCommandContext,
  instructions: string, invocationId: string, lifetime: AbortSignal, wasAborted: () => boolean | undefined,
): Promise<{ sessionFile: string; cwd: string; workspaceId?: string } | undefined> {
  const source = ctx.sessionManager;
  const sourceFile = source.getSessionFile();
  const leaf = source.getLeafId();
  const cwd = executionCwd(ctx);
  const { model, thinkingLevel } = ctx;
  const sourceSessionId = source.getSessionId();
  const refuse = (message: string) => { ctx.ui.notify(message, "error"); return undefined; };
  if (lifetime.aborted) return;
  if (!sourceFile || !existsSync(sourceFile) || !ctx.isIdle() || ctx.hasPendingMessages()) return refuse("Handoff requires an idle, saved thread.");
  const workspace = workspaceForContext(cwd, sourceFile);
  if (workspace) {
    const reason = workspaceHandoffBlock(workspace, sourceFile);
    if (reason) return refuse(reason);
  }
  if (!model || !modelReady(ctx)) return refuse("Select an available model before handing off.");
  if (!leaf || !source.buildSessionProjection().messages.some(message => message.role !== "system")) return refuse("There is no conversation to hand off yet.");
  const blocked = treeBlockReason();
  if (blocked) return refuse(blocked);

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
    if (treeBlockReason()) return refuse(restoreFailed);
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
  const home = workspace?.destinationCwd ?? cwd;
  const detached = SessionManager.inMemory(home, { parentSession: sourceFile });
  const title = source.getSessionName();
  if (title) detached.appendSessionInfo(title);
  detached.appendModelChange(model.provider, model.id);
  if (thinkingLevel) detached.appendThinkingLevelChange(thinkingLevel);
  if (workspace) appendWorkspaceLocation(detached, workspace.workspaceCwd, workspace.id, workspace.label);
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
  return { sessionFile, cwd: home, workspaceId: workspace?.id };
}

function workspaceHandoffBlock(record: WorkspaceRecord, source: string): string | undefined {
  if (record.externalProject) return "Return to the home project before handing off an external workspace.";
  if (record.kind !== "task" || !sameSessionFile(record.sourceSessionFile, source)) return "Only the thread that owns a task workspace can hand it off.";
  if (!record.retained || isWorkspaceFinalized(record) || !["active", "retained"].includes(record.lifecycle)) return "Finish the workspace transition before handing off.";
  if (retainedChildWorkspaces(record.id).length) return "Resolve child workspaces before handing off.";
}

/** The host has durably registered the successor before requesting this step. */
export async function finishWorkspaceHandoff(ctx: ExtensionCommandContext, workspaceId: string, successor: string) {
  const source = ctx.sessionManager.getSessionFile();
  const workspace = workspaceForContext(executionCwd(ctx), source);
  if (!source || workspace?.id !== workspaceId) throw new Error("Workspace changed during handoff.");
  const reason = workspaceHandoffBlock(workspace, source) ?? treeBlockReason();
  if (reason) throw new Error(reason);
  const moved = await moveToLocation(ctx, workspace.destinationCwd, ctx.sessionManager.getLeafId(), {
    markLocation: true,
    onArrival: async next => {
      const updated = await updateWorkspace(workspaceId, record => {
        const reason = workspaceHandoffBlock(record, source);
        if (reason) throw new Error(reason);
        record.sourceSessionFile = successor;
      });
      if (!sameSessionFile(updated.sourceSessionFile, successor)) throw new Error("Workspace ownership did not transfer.");
      (next.sessionManager as SessionManager).appendCustomEntry("ubipi-workspace-handoff", { workspaceId, successor });
    },
  });
  if (!moved) throw new Error("Workspace return cancelled; the source retains ownership.");
  return { changed: true };
}

function treeBlockReason(): string | undefined {
  try { assertBashTransitionAllowed(); }
  catch (error) { return error instanceof Error ? error.message : String(error); }
  return subagentHistoryBlockReason();
}
