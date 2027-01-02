import { generateUnifiedPatch, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { setIntegrationMode } from "./shared/integration-state";
import { loadSessionSetting } from "./shared/session-settings";
import { getInteractionMode } from "./shared/interaction-mode";
import { requestPermission } from "./shared/permissions";
import { setProjectRunContext } from "./shared/project-memory";
import { registerProjectMerge } from "./shared/project-merge";
import { callId, projectRequest as request } from "./shared/project-request";
import { PROJECT_PROPOSALS, PROJECT_ROLE, type ProjectRunContext } from "./shared/project-tools.mjs";
import { serviceManaged } from "./shared/service-ui";
import { registerThreadBoard } from "./shared/thread-board";
import { registerThreadRequestTool } from "./shared/thread-request";

/** Of one report or reply. Reports reach the coordinator in full as messages. */
const TEXT_BYTES = 8 * 1024;
const REPORTS = 5;
const THREADS = 100;

type Thread = { threadId: string; name: string; archived?: true };
type Details = Thread & { reports: { outcome: string; summary?: true; text: string; time: string }[]; reply?: string };

function trimmed(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= TEXT_BYTES) return text;
  const start = new TextDecoder().decode(bytes.subarray(0, TEXT_BYTES), { stream: true });
  return `${start}\n[Trimmed: the first ${TEXT_BYTES / 1024} KiB of ${bytes.length} bytes]`;
}

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 1) }], details: undefined });
const topicId = Type.Optional(Type.Integer({ minimum: 1, description: "Project board topic number" }));
const threadId = Type.String({ description: "The thread's ID, from thread_start or thread_list" });
const model = Type.Optional(Type.Object({ provider: Type.String(), modelId: Type.String() }, { description: "Only if the user asked for a specific model" }));
const thinking = Type.Optional(Type.Union((["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const).map((level) => Type.Literal(level)),
  { description: "Only if the user asked for a specific level" }));
const changes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const reads = { ...changes, readOnlyHint: true };

function registerCoordinatorTools(pi: ExtensionAPI): void {
  registerThreadRequestTool(pi);
  registerProjectMerge(pi);
  pi.registerTool({
    name: "thread_start", label: "Start thread", executionMode: "sequential", annotations: changes,
    description: "Start a thread that does one piece of work, separate from this conversation. Returns its ID at once. Its report arrives later as a message, so end your turn when nothing else is left to do. Do not poll with thread_read or thread_list. If the host is offline, the thread starts when it returns.",
    parameters: Type.Object({
      topicId,
      name: Type.String({ description: "Short name for the thread, at most 128 bytes" }),
      repo: Type.Union([Type.String(), Type.Null()], { description: "Name or URL of one of the project's repositories, or null for work without a checkout" }),
      task: Type.String({ description: "The complete assignment: goal, constraints, decisions already made and what to report. The thread does not see this conversation." }),
      host: Type.Optional(Type.String({ description: "Host name or ID. Omit for the hub. The selected host prepares a private checkout automatically." })),
      model, thinking,
    }),
    async execute(id, params, signal, _update, ctx) {
      const { threadId, hostAlias } = await request<{ threadId: string; hostAlias: string }>(ctx, "thread_start", params, callId(ctx, id), signal);
      return text(`Thread ${threadId} was requested on ${hostAlias}. Its report will arrive as a message.`);
    },
  });
  pi.registerTool({
    name: "thread_message", label: "Message thread", executionMode: "sequential", annotations: changes,
    description: "Send a follow-up to a managed thread: a correction, an answer or further work on the same subject. A busy thread reads it between tool calls; a stopped one is resumed. Its next report arrives as a message. Do not poll.",
    parameters: Type.Object({ threadId, text: Type.String({ description: "The message. It does not count as user approval." }) }),
    async execute(id, params, signal, _update, ctx) {
      await request(ctx, "thread_message", params, callId(ctx, id), signal);
      return text("Message queued. The thread's next report will arrive as a message.");
    },
  });
  pi.registerTool({
    name: "thread_configure", label: "Configure thread", executionMode: "sequential", annotations: changes,
    description: "Change the model or thinking level of a managed thread, retry its failed or interrupted turn, or both at once. A retry continues from the saved history without a new message, and its report arrives as a message. Takes effect at once or is refused with the reason, never queued: the thread must be idle and its host online. A stopped thread is opened. A new model without a level gets that model's default level.",
    parameters: Type.Object({ threadId, model, thinking, retry: Type.Optional(Type.Boolean({ description: "Continue the failed turn, for example after a usage limit" })) }),
    async execute(_id, params, signal, _update, ctx) {
      const used = await request<{ model: string; thinking: string }>(ctx, "thread_configure", params, undefined, signal);
      return text(`The thread uses ${used.model} with thinking level ${used.thinking}.${params.retry ? " Its turn is being retried; the report will arrive as a message." : " No turn was started."}`);
    },
  });
  pi.registerTool({
    name: "thread_list", label: "List threads", annotations: reads,
    description: "List the project's threads with their host, status and published branches. `origin` is who started a thread; only `managed` threads can be directed. A branch's `merged` says that exactly this commit was landed with project_merge, or that its host recorded all work on it as integrated, committed and pushed. Archived threads are left out unless requested.",
    parameters: Type.Object({ archived: Type.Optional(Type.Boolean({ description: "List the archived threads instead" })) }),
    async execute(_id, { archived = false }, signal, _update, ctx) {
      const threads = (await request<Thread[]>(ctx, "thread_list", {}, undefined, signal)).filter((thread) => !!thread.archived === archived);
      const omitted = threads.length - THREADS;
      return text(`${JSON.stringify(threads.slice(0, THREADS), null, 1)}${omitted > 0 ? `\n[Trimmed: ${omitted} more threads]` : ""}`);
    },
  });
  pi.registerTool({
    name: "thread_read", label: "Read thread", annotations: reads,
    description: "Read a thread's working board, recent reports and latest reply, for example to recall its results or when the user asks how it is going. Not for waiting: reports arrive as messages.",
    parameters: Type.Object({ threadId }),
    async execute(_id, params, signal, _update, ctx) {
      const { reports, reply, ...thread } = await request<Details>(ctx, "thread_read", params, undefined, signal);
      const recent = reports.slice(-REPORTS);
      return text({ ...thread, ...(reports.length > recent.length ? { reportsOmitted: `${reports.length - recent.length} older reports` } : {}),
        reports: recent.map((report) => ({ ...report, text: trimmed(report.text) })),
        ...(reply === undefined ? {} : { reply: reply === recent.at(-1)?.text ? "Same as the last report" : trimmed(reply) }) });
    },
  });
  pi.registerTool({
    name: "thread_stop", label: "Stop thread", executionMode: "sequential", annotations: { ...changes, destructiveHint: true },
    description: "Stop a managed thread. Its history stays available, and thread_message can resume it. Independent, pinned and recently viewed threads are protected. Use force deliberately: it can interrupt work and approvals. Publish work you need to keep before stopping.",
    parameters: Type.Object({ threadId, force: Type.Optional(Type.Boolean({ description: "Allow interrupting active or unreported work, pausing schedules, or stopping with an open check on another host or unpublished worktree changes" })) }),
    async execute(_id, params, signal, _update, ctx) {
      return text(await request(ctx, "thread_stop", params, undefined, signal));
    },
  });
  pi.registerTool({
    name: "thread_cancel", label: "Cancel thread start", executionMode: "sequential", annotations: changes,
    description: "Cancel a thread start that no host has accepted yet, or dismiss a failed one. Use thread_stop for a thread that already started.",
    parameters: Type.Object({ threadId }),
    async execute(_id, params, signal, _update, ctx) {
      await request(ctx, "thread_cancel", params, undefined, signal);
      return text("Cancelled.");
    },
  });
  pi.registerTool({
    name: "project_board", label: "Project board", executionMode: "sequential", annotations: changes,
    description: "Keep the shared project board current. list topics; read a topic with its threads and decisions. create with title; update changed fields only. link moves a project thread to this topic. decide opens a question with recommendation and options, or records the user's resolution of the pending question. Pending questions automatically show as needs input. Except list/create, supply topicId.",
    parameters: Type.Object({
      action: Type.Union((["list", "read", "create", "update", "link", "decide"] as const).map(a => Type.Literal(a))),
      topicId, threadId: Type.Optional(threadId), title: Type.Optional(Type.String()),
      status: Type.Optional(Type.Union((["discussing", "working", "blocked", "review", "done", "deferred"] as const).map(s => Type.Literal(s)))),
      goal: Type.Optional(Type.String()), findings: Type.Optional(Type.String()), next: Type.Optional(Type.String()),
      question: Type.Optional(Type.String()), options: Type.Optional(Type.String()), recommendation: Type.Optional(Type.String()),
      resolution: Type.Optional(Type.String()),
      finish: Type.Optional(Type.Boolean({ description: "End this report-only turn silently after saving. Use as the sole final tool call, never instead of answering a user." })),
    }),
    async execute(_id, { finish, ...params }, signal, _update, ctx) {
      const result = await request(ctx, "project_board", params, undefined, signal);
      return { ...text(trimmed(JSON.stringify(result))), terminate: finish === true && !["list", "read"].includes(params.action) };
    },
  });
  pi.registerTool({
    name: "project_memory", label: "Project memory", executionMode: "sequential", annotations: { ...changes, destructiveHint: true },
    description: "Read, write or delete one project memory. Every thread of the project sees the first line of each memory and can open the rest. Writing replaces the whole memory, so read it first when changing one. If a write is refused because of a limit, merge or delete memories first.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("delete")]),
      name: Type.String({ description: "Lowercase words joined by hyphens" }),
      content: Type.Optional(Type.String({ description: "write only: Markdown whose first line is a one-line summary, at most 512 bytes" })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      return text(await request<string>(ctx, "project_memory", params, undefined, signal));
    },
  });
}

/** Emoji sequences are left alone. A literal "<U+200B>" is marked too, so a marker always stands for that character. */
const UNSEEN = /(\p{RGI_Emoji})|[[\p{C}\p{Default_Ignorable_Code_Point}\p{Z}\u2800]--[\n\t \u3000]]|<(?=U\+[0-9A-F]+>)/gv;

/** Mark characters that a dialog would hide, use to reorder text or show like a plain space. */
function visible(text: string): string {
  return text.replace(UNSEEN, (char, emoji?: string) => emoji ?? `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
}

async function propose(ctx: ExtensionContext, tool: "project_instructions" | "project_config", change: unknown, revision?: string, signal?: AbortSignal) {
  const operationSignal = signal ?? ctx.signal;
  if (change !== undefined && getInteractionMode(ctx) !== "interactive") throw new Error("Project proposals require user approval in this conversation");
  // The save must send what the user reviewed, even if something changes the tool's input meanwhile.
  const params = { change: structuredClone(change), revision };
  const { name, revision: currentRevision, current, proposed: requested } = await request<{
    name: string; revision: string; current: string; proposed?: string;
  }>(ctx, tool, params, undefined, operationSignal);
  // As the hub writes it: UTF-8 cannot hold half a surrogate pair.
  const proposed = requested?.toWellFormed();
  if (proposed === undefined) return text(`Revision: ${currentRevision}\n\n${current}`);
  if (proposed === current) return text("There is no change to approve.");
  const file = tool === "project_instructions" ? "INSTRUCTIONS.md" : "project.yaml";
  const patch = generateUnifiedPatch(file, current, proposed);
  // If the difference has no visible diff hunk, show the exact strings.
  const source = /^@@ /m.test(patch) ? { text: patch, filetype: "diff" }
    : { text: JSON.stringify({ before: current, after: proposed }, null, 2), filetype: "json" };
  const preview = { ...source, text: visible(source.text) };
  const note = preview.text === source.text ? "" : " Hidden and unusual characters are shown as <U+code>.";
  const approval = await requestPermission({ ...ctx, signal: operationSignal }, { kind: "tool", scope: tool }, tool, preview, () => {}, false,
    { modelPreview: preview, question: `Change ${file} for project ${visible(name)}? This changes shared project settings.${note}` });
  await approval.validate();
  operationSignal?.throwIfAborted();
  const { revision: next } = await request<{ revision: string }>(ctx, tool, { ...params, save: true }, undefined, operationSignal);
  return text(`The user approved the change. New revision: ${next}`);
}

function registerProposalTools(pi: ExtensionAPI): void {
  const proposal = { executionMode: "sequential", exposure: "model-only", annotations: { ...changes, destructiveHint: true } } as const;
  const revision = Type.Optional(Type.String({ description: "The revision returned when reading the current project file; required for a proposal" }));
  pi.registerTool({
    ...proposal, name: "project_instructions", label: "Project instructions",
    description: "Read the current project instructions and revision with no arguments, or propose replacement instructions for the user to review and approve in this conversation.",
    parameters: Type.Object({ instructions: Type.Optional(Type.String({ description: "The complete new instructions" })), revision }),
    execute(_id, { instructions, revision }, signal, _update, ctx) {
      return propose(ctx, "project_instructions", instructions, revision, signal);
    },
  });
  pi.registerTool({
    ...proposal, name: "project_config", label: "Project config",
    description: "Read project.yaml and the current revision with no arguments, or propose settings changes for the user to review and approve in this conversation. Omitted settings are kept unchanged.",
    parameters: Type.Object({
      settings: Type.Optional(Type.Object({
        name: Type.Optional(Type.String()),
        color: Type.Optional(Type.String({ description: "Lowercase #rrggbb" })),
        merge: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("auto")])),
        review: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("auto"), Type.Literal("required")], { description: "Independent review of changes in coordinator-started threads" })),
        tools: Type.Optional(Type.Array(Type.String())),
        repos: Type.Optional(Type.Array(Type.Object({ name: Type.String(), url: Type.String(),
          description: Type.Optional(Type.String({ description: "Which tasks belong in this repository" })) }, { additionalProperties: false }),
          { description: "Complete repository list with unique names and remote URLs; use [] to remove all" })),
      }, { additionalProperties: false })),
      revision,
    }),
    execute(_id, { settings, revision }, signal, _update, ctx) {
      return propose(ctx, "project_config", settings, revision, signal);
    },
  });
}

/** What a session knows about its project, and the coordinator's tools. */
export default function projectExtension(pi: ExtensionAPI): void {
  if (process.env.UBIPI_SERVICE !== "1") return;
  if (process.env[PROJECT_ROLE] === "coordinator") registerCoordinatorTools(pi);
  else registerThreadBoard(pi);
  if (process.env[PROJECT_PROPOSALS] === "1") registerProposalTools(pi);
  pi.on("session_shutdown", () => setProjectRunContext());
  // Asked for on every run: the project can change, and the session can move to another one.
  pi.on("before_agent_start", async (event, ctx) => {
    setProjectRunContext();
    if (!serviceManaged(ctx)) return;
    const sections = event.systemPromptOptions.sections;
    delete sections.project;
    const context = await request<ProjectRunContext>(ctx, "context", {}, undefined, ctx.signal);
    setProjectRunContext(context);
    if (context.coordinatorMerge && loadSessionSetting(ctx, "integration") === undefined) {
      setIntegrationMode(context.coordinatorMerge);
      ctx.ui.setStatus("ubipi-merge-mode", `Merge: ${context.coordinatorMerge}`);
    }
    if (context.section !== undefined) sections.project = context.section;
  });
}
