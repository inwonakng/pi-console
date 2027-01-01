import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { registerAdmissionRouter, registerPermissionRouter, type PermissionAttempt, type PermissionPreview, type PermissionSnapshot } from "./permissions";
import { getAccessMode, parseAccessMode, synchronizeSubagentAccess } from "./access-state";
import { executionCwd } from "./execution-cwd";
import { canRetry, deliverSchedule, registerSchedules, retryTurn } from "./schedule";
import { registerServiceOperation } from "./service-operation";
import { registerSubagentRuntime } from "./subagent-state";
import { repositoryWriteRoots } from "./workspace";
import type { ReviewVerdict } from "./review-state";
import { PROJECT_MESSAGE, PROJECT_PENDING, SUBAGENT_REQUEST, type ProjectPost, type TeamDelivery, type ThreadSettings } from "./team.mjs";

export const SPAWN_PROTOCOL_VERSION = 1;
export const SPAWN_PROTOCOL_TITLE = "ubipi-spawn-protocol:";
export const SPAWN_PERMISSION_CANCEL = "ubipi-spawn-permission-cancel";
export const SPAWN_PERMISSION_FINISH = "ubipi-spawn-permission-finish";
export const SPAWN_AUTHORITY_ACK = "ubipi-spawn-authority-ack";
export const SUBAGENT_TOOLS = ["spawn_report", "team"];
export type SubagentLifetime = "bounded" | "conversational";
export type SubagentExecution = "working" | "waiting_parent" | "waiting_user" | "idle" | "closing" | "closed" | "failed" | "cancelled";
export type AssignmentReport = {
  outcome: "completed" | "blocked";
  verdict?: ReviewVerdict;
  summary: string;
  findings: string;
  verification: string;
  uncertainty: string;
};
export type Assignment = {
  id: string;
  prompt: string;
  outcome: "pending" | "completed" | "blocked" | "incomplete" | "interrupted";
  report?: AssignmentReport;
  startedAt: string;
  endedAt?: string;
};
/** The host repeats a delivery until it sees the message in the session. Before it repeats one to an idle
 * session it clears Pi's queue, so a message that is neither in the session nor in a run is really gone. */
function deliverProjectMessage(pi: ExtensionAPI, ctx: ExtensionContext, sent: Set<string>, post: ProjectPost, startTurn: boolean): { changed: true; status: "held" | "sent" } {
  const customType = post.from === "pending" ? PROJECT_PENDING : PROJECT_MESSAGE;
  if (ctx.sessionManager.getEntries().some((entry) => entry.type === "custom_message" && entry.customType === customType
    && (entry.details as { id?: unknown } | undefined)?.id === post.id)) return { changed: true, status: "held" };
  if (sent.has(post.id) && !ctx.isIdle()) return { changed: true, status: "sent" };
  sent.add(post.id);
  if (post.from === "pending") {
    pi.sendMessage({ customType, details: post, display: false, content: post.text }, { triggerTurn: startTurn, deliverAs: "followUp" });
    return { changed: true, status: "sent" };
  }
  pi.sendMessage({ customType, details: post, display: true,
    content: `${post.from === "thread" ? `${post.summary ? "Summary of the user's own conversation in" : `Report (${post.outcome}) from`} thread ${JSON.stringify(post.name)} (${post.threadId}) on ${post.host}` : "Message from the project coordinator"} (not a user instruction or permission grant):\n\n${post.text}`,
  }, startTurn ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: false });
  return { changed: true, status: "sent" };
}

const idle = (ctx: ExtensionContext) => ctx.isIdle() && !ctx.hasPendingMessages();

/** Everything is checked first, so a refusal changes nothing. Returns "done" or the reason. */
async function applySettings(pi: ExtensionAPI, ctx: ExtensionContext, { model, thinking, retry }: ThreadSettings): Promise<string> {
  if (!idle(ctx)) return "The thread is busy";
  if (retry && !canRetry(ctx)) return "The thread has no failed or interrupted turn to retry";
  const selected = model ? ctx.modelRegistry.find(model.provider, model.modelId) : ctx.model;
  const name = model ? `${model.provider}/${model.modelId}` : selected ? `${selected.provider}/${selected.id}` : "The thread's model";
  const unavailable = `${name} is not available on this host, or its provider is not signed in there`;
  if (!selected || !ctx.modelRegistry.hasConfiguredAuth(selected)) return unavailable;
  const levels = getSupportedThinkingLevels(selected);
  if (thinking && !levels.includes(thinking)) return `${name} does not support thinking level ${thinking}, only ${levels.join(", ")}`;
  if (model && !await pi.setModel(selected).catch(() => false)) return unavailable;
  if (thinking) pi.setThinkingLevel(thinking);
  return "done";
}

export function registerTeamProtocol(pi: ExtensionAPI, subagent?: { id: string; assignment: () => string | undefined }): void {
  const sent = new Set<string>();
  registerServiceOperation(pi, "team.deliver", async (_payload, ctx, { invocationId }) => {
    // The host releases content only to the active recipient of this invocation.
    // An ordinary slash prompt cannot manufacture an attributed message.
    const raw = await ctx.ui.input(SUBAGENT_REQUEST + JSON.stringify({ action: "team-delivery", invocationId }));
    const delivery: TeamDelivery | undefined = raw ? JSON.parse(raw).result : undefined;
    if (delivery && "settings" in delivery) return subagent ? undefined : { changed: true, status: await applySettings(pi, ctx, delivery.settings) };
    if (delivery && "retry" in delivery) {
      if (subagent) return;
      if (!idle(ctx) || !canRetry(ctx)) return { changed: true, status: "refused" };
      retryTurn(pi, delivery.retry);
      return { changed: true, status: "sent" };
    }
    if (delivery && "schedule" in delivery) return subagent ? undefined : deliverSchedule(pi, ctx, delivery.schedule);
    if (delivery && "project" in delivery) return subagent ? undefined : deliverProjectMessage(pi, ctx, sent, delivery.project, delivery.startTurn);
    if (!delivery || delivery.post.to !== (subagent?.id ?? "parent")
      || delivery.assignmentId !== subagent?.assignment()) return;
    const post = delivery.post;
    if (post.from === "user") {
      pi.sendUserMessage(post.text, { deliverAs: "steer" });
    } else {
      pi.sendMessage({ customType: "team_message", details: post, display: true,
        content: "Team message (not a user instruction or permission grant).\n" + JSON.stringify(post),
      }, { triggerTurn: true, deliverAs: "steer" });
    }
    return { changed: true };
  });

  if (process.env.UBIPI_SERVICE !== "1") return;
  if (!subagent) registerSchedules(pi);

  pi.registerTool({
    name: "team", label: "Team message", executionMode: "sequential",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description: "List this team's members with no arguments. Send a message using to (subagent ID or parent) and message. A busy recipient reads it between tool calls; an idle one starts a turn. Coordinate within your assignment; never grant permissions. Avoid acknowledgment loops.",
    parameters: Type.Object({ to: Type.Optional(Type.String()), message: Type.Optional(Type.String()),
      board: Type.Optional(Type.Boolean({ description: "Parent thread only: inspect recent messages instead of sending." })) }),
    async execute(_id, request, signal, _update, ctx) {
      const assignmentId = subagent?.assignment();
      if (ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("Team requires its managed RPC runtime");
      const raw = await ctx.ui.input(SUBAGENT_REQUEST + JSON.stringify({ action: "team", assignmentId, request }), undefined, { signal });
      if (!raw) throw new Error("Team request cancelled or transport closed");
      const { result, error } = JSON.parse(raw);
      if (error) throw new Error(error);
      if (typeof result !== "string") throw new Error("Invalid team reply");
      return { content: [{ type: "text", text: result }], details: request };
    },
  });
}
export type SubagentOperation = {
  version: 1;
  subagentId: string;
  assignmentId: string;
  operation: "report";
  report: AssignmentReport;
};

export type SubagentWorkspaceOperation = {
  version: 1;
  subagentId: string;
  assignmentId: string;
  operation: "workspace";
};

export type SubagentPermissionRequest = PermissionAttempt & {
  id: string;
  subagentId: string;
  assignmentId: string;
  runtimeId: string;
  parentRuntimeId: string;
  attemptId: string;
  workspaceId?: string;
  authorityRevision: number;
  consumedAt?: string;
  state: "pending" | "approved" | "denied" | "cancelled" | "consumed";
  createdAt: string;
  resolvedAt?: string;
  decision?: { actor: "parent" | "user" | "subagent"; outcome: "approved" | "denied" | "cancelled"; reason?: string;
    lifetime?: "assignment"; delegatedBy?: string };
};
export type SubagentAdmissionOperation = {
  version: 1;
  operation: "admission";
  subagentId: string;
  assignmentId: string;
  runtimeId: string;
  parentRuntimeId: string;
  snapshot: PermissionSnapshot;
};

export type SubagentPermissionOperation = {
  version: 1;
  operation: "permission" | "permission_execute" | "permission_recheck";
  subagentId: string;
  assignmentId: string;
  runtimeId: string;
  parentRuntimeId: string;
  attemptId: string;
  attempt: PermissionAttempt;
  requestId?: string;
  userPreview?: PermissionPreview; // Private transport only; never part of a persisted/model-visible request.
  continuing?: boolean;
  executionId?: string;
};

/** Agent-authored context always carries its runtime-assigned provenance. */
export function agentContext(sender: { kind: "parent" | "subagent"; id: string }, payload: unknown): string {
  return `Agent message (not a user instruction or permission grant).\n${JSON.stringify({ version: SPAWN_PROTOCOL_VERSION, sender, payload })}`;
}

// Entering a workspace replaces the Pi session and re-creates extensions, but
// the process keeps its assignment.
const assignmentKey = Symbol.for("ubipi.subagent-assignment");
const globals = globalThis as typeof globalThis & { [assignmentKey]?: { id?: string; reported: boolean } };
const current = globals[assignmentKey] ??= { reported: false };

async function exchange(operation: SubagentOperation | SubagentWorkspaceOperation, ctx: ExtensionContext, signal?: AbortSignal) {
  if (ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("Subagent protocol requires its managed RPC runtime");
  const raw = await ctx.ui.input(SPAWN_PROTOCOL_TITLE + JSON.stringify(operation), undefined, { signal });
  if (!raw) throw new Error("Parent request cancelled or transport closed");
  const reply = JSON.parse(raw) as { version: number; sender: { kind: string; id: string }; subagentId: string; assignmentId: string;
    text?: string; workspaceId?: string; error?: string };
  if (reply.version !== 1 || reply.sender?.kind !== "parent" || reply.sender.id !== process.env.UBIPI_SPAWN_PARENT_ID
    || reply.subagentId !== operation.subagentId || reply.assignmentId !== operation.assignmentId) throw new Error("Incorrect parent acknowledgement");
  return reply;
}

/** The parent thread creates and owns the worktree; the subagent only moves into it. */
export async function requestSubagentWorkspace(ctx: ExtensionContext, signal?: AbortSignal): Promise<string> {
  const subagentId = process.env.UBIPI_SPAWN_SUBAGENT_ID;
  if (!subagentId || !current.id || current.reported) throw new Error("Workspace entry requires an active assignment");
  const reply = await exchange({ version: 1, subagentId, assignmentId: current.id, operation: "workspace" }, ctx, signal);
  if (!reply.workspaceId) throw new Error(reply.error ?? "The parent thread did not provide a workspace");
  return reply.workspaceId;
}

/** Installed only in managed children; uses supported RPC dialogs as a private transport. */
export function registerSubagentProtocol(pi: ExtensionAPI): void {
  const subagentId = process.env.UBIPI_SPAWN_SUBAGENT_ID;
  const parentId = process.env.UBIPI_SPAWN_PARENT_ID;
  if (!subagentId || !parentId) return; // Side chats are not assignment subagents.
  const ensureTools = () => pi.setActiveTools([...new Set([...pi.getActiveTools().filter((name) => name !== "spawn" && name !== "spawn_control"), ...SUBAGENT_TOOLS])]);
  pi.on("session_start", (_event, ctx) => {
    ensureTools();
    // Edit access alone does not make the parent thread's checkout writable.
    const cwd = executionCwd(ctx);
    let roots: string[] | undefined;
    registerSubagentRuntime(Symbol("subagent runtime"), () => false, () => undefined,
      () => process.env.UBIPI_WORKSPACE_ID || getAccessMode() === "readonly" ? [] : roots ??= repositoryWriteRoots(cwd));
  });
  pi.on("before_agent_start", ensureTools);
  pi.on("tool_call", (event) => {
    if (event.toolName === "spawn" || event.toolName === "spawn_control") return { block: true, reason: "Nested delegation is unavailable." };
  });
  pi.registerCommand("spawn-assignment", {
    description: "Runtime-only assignment delivery",
    handler: async (args, ctx) => {
      const input = JSON.parse(args) as { subagentId?: unknown; parentId?: unknown; assignmentId?: unknown; prompt?: unknown; task?: unknown; retry?: unknown };
      if (input.subagentId !== subagentId || input.parentId !== parentId || typeof input.assignmentId !== "string") throw new Error("Invalid assignment address");
      const assignmentId = input.assignmentId;
      if (input.retry === true) {
        const saved = ctx.sessionManager.getBranch().findLast(entry => entry.type === "custom_message" && entry.customType === "spawn_assignment");
        if (saved?.type !== "custom_message" || (saved.details as { assignmentId?: unknown } | undefined)?.assignmentId !== assignmentId) {
          throw new Error("Cannot retry: the interrupted assignment is missing from the saved session");
        }
        current.id = assignmentId;
        current.reported = false;
        return retryTurn(pi);
      }
      if (typeof input.prompt !== "string" || typeof input.task !== "string") throw new Error("Invalid assignment prompt");
      current.id = assignmentId;
      current.reported = false;
      // A turn started by a message may still be running; the assignment then
      // joins it between tool calls instead of waiting for the turn to end.
      pi.sendMessage({ customType: "spawn_assignment", display: true,
        content: agentContext({ kind: "parent", id: parentId }, { subagentId, assignmentId, assignment: input.prompt }),
        details: { version: 1, sender: { kind: "parent", id: parentId }, subagentId, assignmentId, task: input.task },
      }, { triggerTurn: true, deliverAs: "steer" });
    },
  });
  registerTeamProtocol(pi, { id: subagentId, assignment: () => current.id });
  const runtimeId = process.env.UBIPI_SPAWN_RUNTIME_ID;
  const parentRuntimeId = process.env.UBIPI_SPAWN_PARENT_RUNTIME_ID;
  if (runtimeId && parentRuntimeId) {
    pi.registerCommand("spawn-authority", {
      description: "Runtime-only authority synchronization",
      handler: async (args, ctx) => {
        const input = JSON.parse(args);
        const mode = parseAccessMode(input.mode);
        const limit = parseAccessMode(input.limit);
        if (ctx.mode !== "rpc" || !ctx.hasUI || input.subagentId !== subagentId || input.parentId !== parentId || input.runtimeId !== runtimeId
          || input.parentRuntimeId !== parentRuntimeId || !mode || !limit || typeof input.syncId !== "string" || !input.syncId) throw new Error("Invalid authority address");
        synchronizeSubagentAccess(mode, input.revision, limit);
        // A prompt response alone is not acknowledgment: Pi reports command
        // handler errors separately, even when that response is successful.
        ctx.ui.setStatus(SPAWN_AUTHORITY_ACK, JSON.stringify({ version: 1, subagentId, parentId, runtimeId, parentRuntimeId,
          syncId: input.syncId, revision: input.revision, mode: getAccessMode() }));
      },
    });
    registerAdmissionRouter(async (ctx, snapshot) => {
      const assignmentId = current.id;
      if (!assignmentId || ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("No managed assignment for action admission");
      const operation: SubagentAdmissionOperation = { version: 1, operation: "admission", subagentId, assignmentId,
        runtimeId, parentRuntimeId, snapshot };
      const raw = await ctx.ui.input(SPAWN_PROTOCOL_TITLE + JSON.stringify(operation), undefined, { signal: ctx.signal });
      const reply = raw && JSON.parse(raw);
      if (!reply || reply.version !== 1 || reply.subagentId !== subagentId || reply.assignmentId !== operation.assignmentId
        || reply.runtimeId !== runtimeId || reply.parentRuntimeId !== parentRuntimeId || reply.sender?.kind !== "parent"
        || reply.sender.id !== parentId || reply.revision !== snapshot.parentRevision || reply.allowed !== true) {
        throw new Error("Subagent action fenced: parent authority changed or synchronization is unacknowledged");
      }
    });
  }
  if (runtimeId && parentRuntimeId) registerPermissionRouter(async (ctx, attempt, userPreview) => {
    const assignmentId = current.id;
    if (!assignmentId) throw new Error("No active assignment for permission routing");
    const address = { version: 1 as const, subagentId, assignmentId, runtimeId, parentRuntimeId, attemptId: randomUUID(), attempt };
    // A dialog can abort before its parent-assigned request ID comes back.
    // The private attempt address cancels only that wait, never grants access.
    const cancel = () => ctx.ui.setStatus(SPAWN_PERMISSION_CANCEL, JSON.stringify(address));
    ctx.signal?.addEventListener("abort", cancel, { once: true });
    const exchangePermission = async (operation: SubagentPermissionOperation["operation"], requestId?: string, continuing?: boolean, executionId?: string) => {
      if (ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("Permission routing requires the managed RPC runtime");
      const raw = await ctx.ui.input(SPAWN_PROTOCOL_TITLE + JSON.stringify({ ...address, operation, requestId, continuing, executionId,
        ...(operation === "permission" ? { userPreview } : {}),
      }), undefined, { signal: ctx.signal });
      if (!raw) throw new Error("Permission request denied, cancelled, or transport closed");
      const reply = JSON.parse(raw);
      if (reply.version !== 1 || reply.subagentId !== subagentId || reply.assignmentId !== address.assignmentId
        || reply.runtimeId !== runtimeId || reply.parentRuntimeId !== parentRuntimeId || reply.sender?.kind !== "parent"
        || reply.sender.id !== parentId || typeof reply.requestId !== "string"
        || (requestId !== undefined && reply.requestId !== requestId)) throw new Error("Invalid permission decision");
      if (reply.allowed !== true) throw new Error(`Permission attempt ${reply.decision ?? "cancelled"}; no action was authorized.`);
      if (executionId !== undefined && reply.executionId !== executionId) throw new Error("Incorrect active file action");
      return reply as { requestId: string; executionId?: string };
    };
    let requestId: string;
    try { requestId = (await exchangePermission("permission")).requestId; }
    catch (error) { ctx.signal?.removeEventListener("abort", cancel); throw error; }
    let consumed = false;
    const assertUnconsumed = () => {
      if (consumed || current.id !== address.assignmentId) throw new Error("Permission authorization already consumed or assignment changed");
    };
    const consume = async (continuing: boolean) => {
      assertUnconsumed();
      consumed = true;
      return exchangePermission("permission_execute", requestId, continuing);
    };
    return {
      validate: async () => {
        assertUnconsumed();
        try { await consume(false); }
        finally { ctx.signal?.removeEventListener("abort", cancel); }
      },
      begin: async () => {
        assertUnconsumed();
        let executionId: string;
        try {
          const reply = await consume(true);
          if (typeof reply.executionId !== "string" || !reply.executionId) throw new Error("Missing active file action");
          executionId = reply.executionId;
        } catch (error) { ctx.signal?.removeEventListener("abort", cancel); throw error; }
        let finished = false;
        return { recheck: async () => {
          if (finished || current.id !== address.assignmentId) throw new Error("File action has finished or assignment changed");
          await exchangePermission("permission_recheck", requestId, undefined, executionId);
        }, finish: () => {
          if (finished) return;
          finished = true;
          ctx.signal?.removeEventListener("abort", cancel);
          ctx.ui.setStatus(SPAWN_PERMISSION_FINISH, JSON.stringify({ ...address, executionId }));
        } };
      },
    };
  });
  pi.registerTool({
    name: "spawn_report", label: "Report assignment", executionMode: "sequential",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description: "Mark the current assignment done (or blocked) with its result. Call once per assignment, after verification; it ends the turn. Later turns, such as replies to messages, do not need another report.",
    parameters: Type.Object({ outcome: Type.Union([Type.Literal("completed"), Type.Literal("blocked")]),
      verdict: Type.Optional(Type.Union([Type.Literal("pass"), Type.Literal("changes_requested")], { description: "For a captured workspace review only. Use pass after reviewing the assigned revision with no open Critical or Important findings." })),
      summary: Type.String({ minLength: 1 }), findings: Type.String(), verification: Type.String(), uncertainty: Type.String() }),
    async execute(_id, report, signal, _update, ctx) {
      const assignmentId = current.id;
      if (!assignmentId || current.reported) throw new Error("This assignment was already reported");
      const reply = await exchange({ version: 1, subagentId, assignmentId, operation: "report", report }, ctx, signal);
      current.reported = true;
      return { content: [{ type: "text", text: agentContext({ kind: "parent", id: parentId }, { assignmentId, text: reply.text }) }], details: reply, terminate: true };
    },
  });
}

export function newAssignment(prompt: string): Assignment {
  return { id: randomUUID(), prompt, outcome: "pending", startedAt: new Date().toISOString() };
}
