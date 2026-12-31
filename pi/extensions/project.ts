import { generateUnifiedPatch, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { requestPermission } from "./shared/permissions";
import { setProjectRunContext } from "./shared/project-memory";
import { callId, projectRequest as request } from "./shared/project-request";
import { PROJECT_ROLE, type ProjectRunContext } from "./shared/project-tools.mjs";
import { serviceManaged } from "./shared/service-ui";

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
const changes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const reads = { ...changes, readOnlyHint: true };

function registerCoordinatorTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "thread_start", label: "Start thread", executionMode: "sequential", annotations: changes,
    description: "Start a thread that does one piece of work, separate from this conversation. Returns its ID at once. Its report arrives later as a message, so end your turn when nothing else is left to do. Do not poll with thread_read or thread_list. If the host is offline, the thread starts when it returns.",
    parameters: Type.Object({
      topicId,
      name: Type.String({ description: "Short name for the thread, at most 128 bytes" }),
      repo: Type.Union([Type.String(), Type.Null()], { description: "Remote of one of the project's repositories, exactly as listed, or null for work without a checkout" }),
      task: Type.String({ description: "The complete assignment: goal, constraints, decisions already made and what to report. The thread does not see this conversation." }),
      host: Type.Optional(Type.String({ description: "Host name or ID. Omit for the hub. The selected host prepares a private checkout automatically." })),
      model: Type.Optional(Type.Object({ provider: Type.String(), modelId: Type.String() }, { description: "Only if the user asked for a specific model" })),
      thinking: Type.Optional(Type.Union((["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const).map((level) => Type.Literal(level)),
        { description: "Only if the user asked for a specific level" })),
    }),
    async execute(id, params, signal, _update, ctx) {
      const { threadId, hostAlias } = await request<{ threadId: string; hostAlias: string }>(ctx, "thread_start", params, callId(ctx, id), signal);
      return text(`Thread ${threadId} was requested on ${hostAlias}. Its report will arrive as a message.`);
    },
  });
  pi.registerTool({
    name: "thread_message", label: "Message thread", executionMode: "sequential", annotations: changes,
    description: "Send a follow-up to a thread: a correction, an answer or further work on the same subject. A busy thread reads it between tool calls; a stopped one is resumed. Its next report arrives as a message. Do not poll.",
    parameters: Type.Object({ threadId, text: Type.String({ description: "The message. It does not count as user approval." }) }),
    async execute(id, params, signal, _update, ctx) {
      await request(ctx, "thread_message", params, callId(ctx, id), signal);
      return text("Message queued. The thread's next report will arrive as a message.");
    },
  });
  pi.registerTool({
    name: "thread_list", label: "List threads", annotations: reads,
    description: "List the project's threads with their host, status and published branches. `origin` is who started a thread. A branch's `merged` says whether its host has recorded that all work on it was integrated, committed and pushed. Archived threads are left out unless requested.",
    parameters: Type.Object({ archived: Type.Optional(Type.Boolean({ description: "List the archived threads instead" })) }),
    async execute(_id, { archived = false }, signal, _update, ctx) {
      const threads = (await request<Thread[]>(ctx, "thread_list", {}, undefined, signal)).filter((thread) => !!thread.archived === archived);
      const omitted = threads.length - THREADS;
      return text(`${JSON.stringify(threads.slice(0, THREADS), null, 1)}${omitted > 0 ? `\n[Trimmed: ${omitted} more threads]` : ""}`);
    },
  });
  pi.registerTool({
    name: "thread_read", label: "Read thread", annotations: reads,
    description: "Read a thread's recent reports and its latest reply so far, for example to recall its results or when the user asks how it is going. Not for waiting: reports arrive as messages.",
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
    name: "thread_cancel", label: "Cancel thread start", executionMode: "sequential", annotations: changes,
    description: "Cancel a thread start that no host has accepted yet, or dismiss a failed one. It cannot stop a running thread: send that one a message, or ask the user to stop it.",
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
  pi.registerTool({
    name: "project_instructions", label: "Project instructions", executionMode: "sequential", annotations: { ...changes, destructiveHint: true },
    description: "Propose new project instructions. The user always reviews the change and decides; nothing changes until they approve. Pass the complete new text and the revision it is based on. Call without arguments to read the current text and revision.",
    parameters: Type.Object({
      instructions: Type.Optional(Type.String({ description: "The complete new text, replacing the current one" })),
      revision: Type.Optional(Type.String({ description: "The current revision, from the project section or from reading" })),
    }),
    async execute(_id, { instructions, revision }, signal, _update, ctx) {
      type Current = { name: string; instructions: string; revision: string };
      const current = await request<Current>(ctx, "project_instructions", { proposed: instructions }, undefined, signal);
      if (instructions === undefined) return text(`Revision: ${current.revision}\n\n${current.instructions}`);
      if (revision !== current.revision) throw new Error(`The project changed since that revision. Read the instructions again; the current revision is ${current.revision}`);
      if (instructions === current.instructions) return text("The instructions already have this text.");
      const preview = { text: generateUnifiedPatch("INSTRUCTIONS.md", current.instructions, instructions), filetype: "diff" };
      const approval = await requestPermission({ ...ctx, signal }, { kind: "tool", scope: "project_instructions" }, "project_instructions", preview, () => {}, false,
        { modelPreview: preview, question: `Change the instructions of project ${current.name}? They apply to every thread of the project.` });
      await approval.validate();
      const { revision: next } = await request<Current>(ctx, "project_instructions", { instructions, revision }, undefined, signal);
      return text(`The user approved the change. New revision: ${next}`);
    },
  });
}

/** What a session knows about its project, and the coordinator's tools. */
export default function projectExtension(pi: ExtensionAPI): void {
  if (process.env.UBIPI_SERVICE !== "1") return;
  if (process.env[PROJECT_ROLE] === "coordinator") registerCoordinatorTools(pi);
  pi.on("session_shutdown", () => setProjectRunContext());
  // Asked for on every run: the project can change, and the session can move to another one.
  pi.on("before_agent_start", async (event, ctx) => {
    setProjectRunContext();
    if (!serviceManaged(ctx)) return;
    const sections = event.systemPromptOptions.sections;
    delete sections.project;
    const context = await request<ProjectRunContext>(ctx, "context", {}, undefined, ctx.signal);
    setProjectRunContext(context);
    if (context.section !== undefined) sections.project = context.section;
  });
}
