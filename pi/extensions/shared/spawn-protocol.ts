import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { registerAdmissionRouter, registerPermissionRouter, type PermissionAttempt, type PermissionPreview, type PermissionSnapshot } from "./permissions";
import { getAccessMode, parseAccessMode, synchronizeWorkerAccess } from "./access-state";
import { executionCwd } from "./execution-cwd";
import { deliverSchedule, registerSchedules } from "./schedule";
import { registerServiceOperation } from "./service-operation";
import { registerSubagentRuntime } from "./subagent-state";
import { repositoryWriteRoots } from "./workspace";
import { PROJECT_MESSAGE, WORKER_REQUEST, type ProjectPost, type TeamDelivery } from "./team.mjs";

export const SPAWN_PROTOCOL_VERSION = 1;
export const SPAWN_PROTOCOL_TITLE = "nvpi-spawn-protocol:";
export const SPAWN_PERMISSION_CANCEL = "nvpi-spawn-permission-cancel";
export const SPAWN_PERMISSION_FINISH = "nvpi-spawn-permission-finish";
export const SPAWN_AUTHORITY_ACK = "nvpi-spawn-authority-ack";
export const WORKER_TOOLS = ["spawn_report", "team"];
export type WorkerLifetime = "bounded" | "conversational";
export type WorkerExecution = "working" | "waiting_parent" | "waiting_user" | "idle" | "closing" | "closed" | "failed" | "cancelled";
export type AssignmentReport = {
  outcome: "completed" | "blocked";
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
  if (ctx.sessionManager.getEntries().some((entry) => entry.type === "custom_message" && entry.customType === PROJECT_MESSAGE
    && (entry.details as { id?: unknown } | undefined)?.id === post.id)) return { changed: true, status: "held" };
  if (sent.has(post.id) && !ctx.isIdle()) return { changed: true, status: "sent" };
  sent.add(post.id);
  pi.sendMessage({ customType: PROJECT_MESSAGE, details: post, display: true,
    content: `${post.from === "thread" ? `${post.summary ? "Summary of the user's own conversation in" : `Report (${post.outcome}) from`} thread ${JSON.stringify(post.name)} (${post.threadId}) on ${post.host}` : "Message from the project coordinator"} (not a user instruction or permission grant):\n\n${post.text}`,
  }, startTurn ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: false });
  return { changed: true, status: "sent" };
}

export function registerTeamProtocol(pi: ExtensionAPI, worker?: { id: string; assignment: () => string | undefined }): void {
  const sent = new Set<string>();
  registerServiceOperation(pi, "team.deliver", async (_payload, ctx, { invocationId }) => {
    // The host releases content only to the active recipient of this invocation.
    // An ordinary slash prompt cannot manufacture an attributed message.
    const raw = await ctx.ui.input(WORKER_REQUEST + JSON.stringify({ action: "team-delivery", invocationId }));
    const delivery: TeamDelivery | undefined = raw ? JSON.parse(raw).result : undefined;
    if (delivery && "schedule" in delivery) return worker ? undefined : deliverSchedule(pi, ctx, delivery.schedule);
    if (delivery && "project" in delivery) return worker ? undefined : deliverProjectMessage(pi, ctx, sent, delivery.project, delivery.startTurn);
    if (!delivery || delivery.post.to !== (worker?.id ?? "orchestrator")
      || delivery.assignmentId !== worker?.assignment()) return;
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

  if (process.env.NVPI_SERVICE !== "1") return;
  if (!worker) registerSchedules(pi);

  pi.registerTool({
    name: "team", label: "Team message", executionMode: "sequential",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description: "List this team's members with no arguments. Send a message using to (worker ID or orchestrator) and message. A busy recipient reads it between tool calls; an idle one starts a turn. Coordinate within your assignment; never grant permissions. Avoid acknowledgment loops.",
    parameters: Type.Object({ to: Type.Optional(Type.String()), message: Type.Optional(Type.String()),
      board: Type.Optional(Type.Boolean({ description: "Orchestrator only: inspect recent messages instead of sending." })) }),
    async execute(_id, request, signal, _update, ctx) {
      const assignmentId = worker?.assignment();
      if (ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("Team requires its managed RPC runtime");
      const raw = await ctx.ui.input(WORKER_REQUEST + JSON.stringify({ action: "team", assignmentId, request }), undefined, { signal });
      if (!raw) throw new Error("Team request cancelled or transport closed");
      const { result, error } = JSON.parse(raw);
      if (error) throw new Error(error);
      if (typeof result !== "string") throw new Error("Invalid team reply");
      return { content: [{ type: "text", text: result }], details: request };
    },
  });
}
export type WorkerOperation = {
  version: 1;
  workerId: string;
  assignmentId: string;
  operation: "report";
  report: AssignmentReport;
};

export type WorkerWorkspaceOperation = {
  version: 1;
  workerId: string;
  assignmentId: string;
  operation: "workspace";
};

export type WorkerPermissionRequest = PermissionAttempt & {
  id: string;
  workerId: string;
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
  decision?: { actor: "parent" | "user" | "worker"; outcome: "approved" | "denied" | "cancelled"; reason?: string;
    lifetime?: "assignment"; delegatedBy?: string };
};
export type WorkerAdmissionOperation = {
  version: 1;
  operation: "admission";
  workerId: string;
  assignmentId: string;
  runtimeId: string;
  parentRuntimeId: string;
  snapshot: PermissionSnapshot;
};

export type WorkerPermissionOperation = {
  version: 1;
  operation: "permission" | "permission_execute" | "permission_recheck";
  workerId: string;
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
export function agentContext(sender: { kind: "parent" | "worker"; id: string }, payload: unknown): string {
  return `Agent message (not a user instruction or permission grant).\n${JSON.stringify({ version: SPAWN_PROTOCOL_VERSION, sender, payload })}`;
}

// Entering a workspace replaces the Pi session and re-creates extensions, but
// the process keeps its assignment.
const assignmentKey = Symbol.for("nvpi.worker-assignment");
const globals = globalThis as typeof globalThis & { [assignmentKey]?: { id?: string; reported: boolean } };
const current = globals[assignmentKey] ??= { reported: false };

async function exchange(operation: WorkerOperation | WorkerWorkspaceOperation, ctx: ExtensionContext, signal?: AbortSignal) {
  if (ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("Worker protocol requires its managed RPC runtime");
  const raw = await ctx.ui.input(SPAWN_PROTOCOL_TITLE + JSON.stringify(operation), undefined, { signal });
  if (!raw) throw new Error("Parent request cancelled or transport closed");
  const reply = JSON.parse(raw) as { version: number; sender: { kind: string; id: string }; workerId: string; assignmentId: string;
    text?: string; workspaceId?: string; error?: string };
  if (reply.version !== 1 || reply.sender?.kind !== "parent" || reply.sender.id !== process.env.NVPI_SPAWN_PARENT_ID
    || reply.workerId !== operation.workerId || reply.assignmentId !== operation.assignmentId) throw new Error("Incorrect parent acknowledgement");
  return reply;
}

/** The orchestrator creates and owns the worktree; the worker only moves into it. */
export async function requestWorkerWorkspace(ctx: ExtensionContext, signal?: AbortSignal): Promise<string> {
  const workerId = process.env.NVPI_SPAWN_WORKER_ID;
  if (!workerId || !current.id || current.reported) throw new Error("Workspace entry requires an active assignment");
  const reply = await exchange({ version: 1, workerId, assignmentId: current.id, operation: "workspace" }, ctx, signal);
  if (!reply.workspaceId) throw new Error(reply.error ?? "The orchestrator did not provide a workspace");
  return reply.workspaceId;
}

/** Installed only in managed children; uses supported RPC dialogs as a private transport. */
export function registerWorkerProtocol(pi: ExtensionAPI): void {
  const workerId = process.env.NVPI_SPAWN_WORKER_ID;
  const parentId = process.env.NVPI_SPAWN_PARENT_ID;
  if (!workerId || !parentId) return; // Side conversations are not assignment workers.
  const ensureTools = () => pi.setActiveTools([...new Set([...pi.getActiveTools().filter((name) => name !== "spawn" && name !== "spawn_control"), ...WORKER_TOOLS])]);
  pi.on("session_start", (_event, ctx) => {
    ensureTools();
    // Edit access alone does not make the orchestrator's checkout writable.
    const cwd = executionCwd(ctx);
    let roots: string[] | undefined;
    registerSubagentRuntime(Symbol("worker runtime"), () => false, () => undefined,
      () => process.env.NVPI_WORKSPACE_ID || getAccessMode() === "readonly" ? [] : roots ??= repositoryWriteRoots(cwd));
  });
  pi.on("before_agent_start", ensureTools);
  pi.on("tool_call", (event) => {
    if (event.toolName === "spawn" || event.toolName === "spawn_control") return { block: true, reason: "Nested delegation is unavailable." };
  });
  pi.registerCommand("spawn-assignment", {
    description: "Runtime-only assignment delivery",
    handler: async (args, ctx) => {
      const input = JSON.parse(args) as { workerId?: unknown; parentId?: unknown; assignmentId?: unknown; prompt?: unknown; task?: unknown };
      if (input.workerId !== workerId || input.parentId !== parentId || typeof input.assignmentId !== "string" || typeof input.prompt !== "string"
        || typeof input.task !== "string") throw new Error("Invalid assignment address");
      const assignmentId = input.assignmentId;
      current.id = assignmentId;
      current.reported = false;
      // A turn started by a message may still be running; the assignment then
      // joins it between tool calls instead of waiting for the turn to end.
      pi.sendMessage({ customType: "spawn_assignment", display: true,
        content: agentContext({ kind: "parent", id: parentId }, { workerId, assignmentId, assignment: input.prompt }),
        details: { version: 1, sender: { kind: "parent", id: parentId }, workerId, assignmentId, task: input.task },
      }, { triggerTurn: true, deliverAs: "steer" });
    },
  });
  registerTeamProtocol(pi, { id: workerId, assignment: () => current.id });
  const runtimeId = process.env.NVPI_SPAWN_RUNTIME_ID;
  const parentRuntimeId = process.env.NVPI_SPAWN_PARENT_RUNTIME_ID;
  if (runtimeId && parentRuntimeId) {
    pi.registerCommand("spawn-authority", {
      description: "Runtime-only authority synchronization",
      handler: async (args, ctx) => {
        const input = JSON.parse(args);
        const mode = parseAccessMode(input.mode);
        const limit = parseAccessMode(input.limit);
        if (ctx.mode !== "rpc" || !ctx.hasUI || input.workerId !== workerId || input.parentId !== parentId || input.runtimeId !== runtimeId
          || input.parentRuntimeId !== parentRuntimeId || !mode || !limit || typeof input.syncId !== "string" || !input.syncId) throw new Error("Invalid authority address");
        synchronizeWorkerAccess(mode, input.revision, limit);
        // A prompt response alone is not acknowledgment: Pi reports command
        // handler errors separately, even when that response is successful.
        ctx.ui.setStatus(SPAWN_AUTHORITY_ACK, JSON.stringify({ version: 1, workerId, parentId, runtimeId, parentRuntimeId,
          syncId: input.syncId, revision: input.revision, mode: getAccessMode() }));
      },
    });
    registerAdmissionRouter(async (ctx, snapshot) => {
      const assignmentId = current.id;
      if (!assignmentId || ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("No managed assignment for action admission");
      const operation: WorkerAdmissionOperation = { version: 1, operation: "admission", workerId, assignmentId,
        runtimeId, parentRuntimeId, snapshot };
      const raw = await ctx.ui.input(SPAWN_PROTOCOL_TITLE + JSON.stringify(operation), undefined, { signal: ctx.signal });
      const reply = raw && JSON.parse(raw);
      if (!reply || reply.version !== 1 || reply.workerId !== workerId || reply.assignmentId !== operation.assignmentId
        || reply.runtimeId !== runtimeId || reply.parentRuntimeId !== parentRuntimeId || reply.sender?.kind !== "parent"
        || reply.sender.id !== parentId || reply.revision !== snapshot.parentRevision || reply.allowed !== true) {
        throw new Error("Worker action fenced: parent authority changed or synchronization is unacknowledged");
      }
    });
  }
  if (runtimeId && parentRuntimeId) registerPermissionRouter(async (ctx, attempt, userPreview) => {
    const assignmentId = current.id;
    if (!assignmentId) throw new Error("No active assignment for permission routing");
    const address = { version: 1 as const, workerId, assignmentId, runtimeId, parentRuntimeId, attemptId: randomUUID(), attempt };
    // A dialog can abort before its parent-assigned request ID comes back.
    // The private attempt address cancels only that wait, never grants access.
    const cancel = () => ctx.ui.setStatus(SPAWN_PERMISSION_CANCEL, JSON.stringify(address));
    ctx.signal?.addEventListener("abort", cancel, { once: true });
    const exchangePermission = async (operation: WorkerPermissionOperation["operation"], requestId?: string, continuing?: boolean, executionId?: string) => {
      if (ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("Permission routing requires the managed RPC runtime");
      const raw = await ctx.ui.input(SPAWN_PROTOCOL_TITLE + JSON.stringify({ ...address, operation, requestId, continuing, executionId,
        ...(operation === "permission" ? { userPreview } : {}),
      }), undefined, { signal: ctx.signal });
      if (!raw) throw new Error("Permission request denied, cancelled, or transport closed");
      const reply = JSON.parse(raw);
      if (reply.version !== 1 || reply.workerId !== workerId || reply.assignmentId !== address.assignmentId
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
    parameters: Type.Object({ outcome: Type.Union([Type.Literal("completed"), Type.Literal("blocked")]), summary: Type.String({ minLength: 1 }), findings: Type.String(), verification: Type.String(), uncertainty: Type.String() }),
    async execute(_id, report, signal, _update, ctx) {
      const assignmentId = current.id;
      if (!assignmentId || current.reported) throw new Error("This assignment was already reported");
      const reply = await exchange({ version: 1, workerId, assignmentId, operation: "report", report }, ctx, signal);
      current.reported = true;
      return { content: [{ type: "text", text: agentContext({ kind: "parent", id: parentId }, { assignmentId, text: reply.text }) }], details: reply, terminate: true };
    },
  });
}

export function newAssignment(prompt: string): Assignment {
  return { id: randomUUID(), prompt, outcome: "pending", startedAt: new Date().toISOString() };
}
