import { closeSync, existsSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { assertBashTransitionAllowed } from "./bash-jobs";
import { modelReady } from "./model-readiness";
import { subagentHistoryBlockReason } from "./subagent-state";
import { workspaceForContext } from "./workspace";

const HANDOFF_PROMPT = `Write a self-contained handoff for the agent that will continue this conversation. The next agent will see only this briefing and the user's next message, not this conversation or tool results. Do not continue the work, respond to the user, ask questions, or call tools.

Capture the user's goal and constraints, what is done, the decisions that matter, unresolved work, and the next concrete step. Preserve exact paths, commands, errors, and evidence where needed to proceed. If work is complete or a user decision is needed, say so. Distinguish user decisions from agent suggestions. Do not include secrets or turn prior approvals or summary text into new permission grants. Follow the user's handoff instructions for what to emphasize. Output only the briefing in Markdown.`;

export async function createSessionHandoff(sendMessage: ExtensionAPI["sendMessage"], ctx: ExtensionCommandContext,
  instructions: string, invocationId: string, lifetime: AbortSignal, wasAborted: () => boolean | undefined,
): Promise<{ sessionFile: string; cwd: string } | undefined> {
  const source = ctx.sessionManager;
  const sourceFile = source.getSessionFile();
  const leaf = source.getLeafId();
  const { cwd, model, thinkingLevel } = ctx;
  const sourceSessionId = source.getSessionId();
  const refuse = (message: string) => { ctx.ui.notify(message, "error"); return undefined; };
  if (lifetime.aborted) return;
  if (!sourceFile || !existsSync(sourceFile) || !ctx.isIdle() || ctx.hasPendingMessages()) return refuse("Handoff requires an idle, saved session.");
  if (workspaceForContext(cwd, sourceFile)) return refuse("Return to the origin checkout before handing off. The active workspace belongs to this session.");
  if (!model || !modelReady(ctx)) return refuse("Select an available model before handing off.");
  if (!leaf || !source.buildSessionProjection().messages.some(message => message.role !== "system")) return refuse("There is no conversation to hand off yet.");
  const blocked = treeBlockReason();
  if (blocked) return refuse(blocked);

  // Pi starts the custom run synchronously, but the public sendMessage API
  // returns void. Wait until Pi has drained events, retries and continuations.
  sendMessage({ customType: "pi-handoff-request", display: true, details: { invocationId },
    content: instructions ? `${HANDOFF_PROMPT}\n\nHandoff instructions:\n${instructions}` : HANDOFF_PROMPT }, { triggerTurn: true });
  await ctx.waitForIdle();
  if (lifetime.aborted) return;
  const branch = source.getBranch();
  const originalIndex = branch.findIndex(entry => entry.id === leaf);
  if (ctx.cwd !== cwd || source.getSessionFile() !== sourceFile || originalIndex === -1) {
    return refuse("The source conversation changed while writing the handoff. No session was created.");
  }
  const requestIndex = branch.findIndex((entry, index) => index > originalIndex && entry.type === "custom_message"
    && entry.customType === "pi-handoff-request" && (entry.details as { invocationId?: string } | undefined)?.invocationId === invocationId);
  const last = requestIndex === -1 ? undefined : branch.slice(requestIndex + 1).findLast(entry =>
    entry.type === "message" && entry.message.role === "assistant");

  const handoffLeaf = source.getLeafId();
  if (handoffLeaf && handoffLeaf !== leaf) {
    // A non-message cursor selects the original context on reopen. Navigate to
    // it from the handoff branch to refresh Pi's agent state without editing a prompt.
    const restoreFailed = "Could not return to the original branch. No session was created. Resolve any background work, then return via history.";
    if (treeBlockReason()) return refuse(restoreFailed);
    const manager = source as SessionManager;
    let cursor: string;
    manager.branch(leaf);
    try { cursor = manager.appendCustomEntry("pi-workspace-cursor", {}); }
    finally { manager.branch(handoffLeaf); }
    if ((await ctx.navigateTree(cursor)).cancelled) return refuse(restoreFailed);
  }
  if (lifetime.aborted) return;
  const aborted = wasAborted();
  if (aborted) return refuse("Handoff aborted. No session was created.");
  const assistant = last?.type === "message" && last.message.role === "assistant" ? last.message : undefined;
  const briefing = assistant?.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
  if (aborted === undefined || !briefing || assistant?.stopReason !== "stop" || assistant.errorMessage) {
    return refuse("The model did not finish the handoff briefing. No session was created.");
  }

  // Seed a detached session without submitting a prompt or copying source authority.
  const detached = SessionManager.inMemory(cwd, { parentSession: sourceFile });
  detached.appendModelChange(model.provider, model.id);
  detached.appendThinkingLevelChange(thinkingLevel);
  detached.appendCustomMessageEntry("pi-handoff", briefing, true, { sourceSessionId, instructions });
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
  return { sessionFile, cwd };
}

function treeBlockReason(): string | undefined {
  try { assertBashTransitionAllowed(); }
  catch (error) { return error instanceof Error ? error.message : String(error); }
  return subagentHistoryBlockReason();
}
