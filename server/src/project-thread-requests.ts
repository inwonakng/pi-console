import { INSTRUCTIONS_BYTES, projectDefinition, validDisplayName, validInstructions, validMemoryName, validProjectId, type ProjectDefinition } from "./project-definition.js";
import type { ThreadSettings } from "../../pi/extensions/shared/team.mjs";
import { object } from "./pi-records.js";
import { CommandError } from "./thread-commands.js";
import { validNative } from "./thread-operations.js";

/** Fits MAX_REQUEST even when every byte is escaped. */
export const THREAD_TEXT_BYTES = 256 * 1024;
export const REPORT_BYTES = 32 * 1024;
/** Of each text in a check request, so that a page of reports stays small. */
export const CHECK_TEXT_BYTES = 16 * 1024;
const MEMORIES = 200;
const MEMORY_BYTES = 64 * 1024;

export type ProjectThreadStart = {
  threadId: string; projectId: string; name: string;
  /** One of the project's repositories; null runs in the project's home directory. */
  repo: string | null;
  task: string;
  model?: ThreadSettings["model"];
  thinking?: ThreadSettings["thinking"];
  /** Check this commit of a thread's branch, in a worktree of its own. */
  check?: { ref: string; commit: string };
};
/** Where a result comes from. */
export type ReportSource = { threadId: string; name: string; host: string; outcome: ProjectThreadReport["outcome"] };
export type ProjectThreadScope = { threadId: string; projectId: string; membershipId: string };
export type PendingProjectRequest = ProjectThreadScope & { runtimeId: string; requestId: string; kind: "permission" | "question" };
export type ProjectRequestResponse = { confirmed: boolean } | { value: string };
export type ProjectThreadStop = ProjectThreadScope & { force?: boolean };
export type ProjectThreadStopResult = { threadId: string; status: "stopped"; interrupted: string[]; warnings: string[] };
/** Change an idle thread's model or thinking level, continue its failed turn, or both. */
export type ProjectThreadConfigure = ProjectThreadScope & ThreadSettings;
export type ProjectThreadMessage = { messageId: string; threadId: string; text: string } & (
  | (ProjectThreadScope & { report?: never })
  // A result follows the thread that asked for the check, even if it changes projects.
  | { report: ReportSource; projectId?: never; membershipId?: never }
);
export type ProjectThreadReport = {
  id: string; projectId: string; threadId: string;
  outcome: "completed" | "error" | "aborted";
  /** A summary of the user's own conversation in the thread, not the result of a task. */
  summary?: true;
  text: string; time: string;
};
/** A thread asks for a check on another host. It waits among the reports until the hub collects it, and its ID becomes the ID
 * of the check thread. */
export type CheckRequest = { id: string; projectId: string; threadId: string; time: string;
  check: { name: string;
    host: string;
    repo: string; ref: string; commit: string; run: string; expect: string } };
export type MirrorMemory = { name: string; content: string };
/** Without content it only asks whether the copy is current. */
export type ProjectMirror = { projectId: string; contentRevision: string;
  content?: { definition: Omit<ProjectDefinition, "delivery"> & Partial<Pick<ProjectDefinition, "delivery">>; instructions: string; memories: MirrorMemory[] } };

const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const text = (value: unknown, limit: number): value is string => typeof value === "string" && !!value.trim()
  && Buffer.byteLength(value) <= limit && !value.includes("\0");
const validOutcome = (value: unknown): value is ProjectThreadReport["outcome"] => ["completed", "error", "aborted"].includes(String(value));
/** The form of `threadBranchRef`. A branch keeps its name when its thread moves, so it can name another project; the host that
 * uses it checks that the remote belongs to this one. */
export const validThreadBranch = (ref: unknown): ref is string => typeof ref === "string" && ref.length <= 256
  && /^refs\/heads\/ubipi\/[a-z0-9]+(?:-[a-z0-9]+)*\/(?:[a-z0-9]+-)+[a-z0-9]{8}$/.test(ref);
const branchCommit = (ref: unknown, commit: unknown): boolean => validThreadBranch(ref)
  && typeof commit === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit);
function fail(message: string): never { throw new CommandError("invalid_command", message); }
function known(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!object(value) || Object.keys(value).some((key) => !keys.includes(key))) fail("Unknown field in a thread request");
}

/** Rebuilt in a fixed key order: the stored fingerprint covers the serialized value. */
export function threadStart(value: unknown): ProjectThreadStart {
  known(value, ["threadId", "projectId", "name", "repo", "task", "model", "thinking", "check"]);
  const { threadId, projectId, name, repo, task, model, thinking, check } = value;
  if (!uuid(threadId)) fail("A thread ID must be a lowercase UUID");
  if (!validProjectId(projectId)) fail("Invalid project ID");
  if (!validDisplayName(name)) fail("A thread name must be trimmed text of at most 128 bytes");
  if (repo !== null && (typeof repo !== "string" || !repo || Buffer.byteLength(repo) > 2048)) fail("repo must be one of the project's remotes, or null");
  if (!text(task, THREAD_TEXT_BYTES)) fail(`A task must be text of at most ${THREAD_TEXT_BYTES / 1024} KiB`);
  const settings = modelSettings(model, thinking);
  if (check !== undefined) {
    known(check, ["ref", "commit"]);
    if (repo === null || !branchCommit(check.ref, check.commit)) fail("A check needs a repository, a thread branch and a full commit ID");
  }
  return { threadId, projectId, name, repo, task,
    ...settings,
    ...(object(check) ? { check: { ref: String(check.ref), commit: String(check.commit) } } : {}) };
}

function modelSettings(model: unknown, thinking: unknown): Pick<ThreadSettings, "model" | "thinking"> {
  if (model !== undefined && (!object(model) || !validNative("model.set", model))) fail("Invalid model");
  if (thinking !== undefined && !validNative("thinking.set", { level: thinking })) fail("Invalid thinking level");
  return { ...(object(model) ? { model: { provider: String(model.provider), modelId: String(model.modelId) } } : {}),
    ...(thinking === undefined ? {} : { thinking: thinking as ThreadSettings["thinking"] }) };
}

export function threadConfigure(value: unknown): ProjectThreadConfigure {
  known(value, ["threadId", "projectId", "membershipId", "model", "thinking", "retry"]);
  const { model, thinking, retry } = value;
  if (retry !== undefined && typeof retry !== "boolean") fail("retry must be true or false");
  if (model === undefined && thinking === undefined && !retry) fail("Specify a model, a thinking level or retry");
  return { ...threadScope(value), ...modelSettings(model, thinking), ...(retry ? { retry } : {}) };
}

export function threadMessage(value: unknown): ProjectThreadMessage {
  known(value, ["messageId", "threadId", "text", "report", "projectId", "membershipId"]);
  const { messageId, threadId, text: body, report, projectId, membershipId } = value;
  if (!uuid(messageId) || !uuid(threadId)) fail("Message and thread IDs must be lowercase UUIDs");
  if (!text(body, THREAD_TEXT_BYTES)) fail(`A message must be text of at most ${THREAD_TEXT_BYTES / 1024} KiB`);
  if (report === undefined) return { messageId, ...threadScope(value), text: body };
  if (projectId !== undefined || membershipId !== undefined) fail("A check result follows its requesting thread");
  known(report, ["threadId", "name", "host", "outcome"]);
  const { name, host, outcome } = report;
  if (!uuid(report.threadId) || !text(name, 256) || !text(host, 256) || !validOutcome(outcome)) fail("Invalid report in a thread message");
  return { messageId, threadId, text: body, report: { threadId: report.threadId, name, host, outcome } };
}

/** Also asked before the thread publishes. */
export function checkTexts({ run, expect }: Record<string, unknown>): { run: string; expect: string } {
  if (!text(run, CHECK_TEXT_BYTES) || !text(expect, CHECK_TEXT_BYTES)) fail(`What to run and what to expect must be text of at most ${CHECK_TEXT_BYTES / 1024} KiB each`);
  return { run, expect };
}

export function checkHostName(host: unknown): string {
  if (!text(host, 256)) fail("Name the host with at most 256 bytes");
  return host;
}

/** From a thread's own extension. The service adds the thread and the project. */
export function checkRequest(value: unknown): CheckRequest["check"] {
  known(value, ["name", "host", "repo", "ref", "commit", "run", "expect"]);
  const { name, host, repo, ref, commit } = value;
  if (!text(name, 1024) || !text(repo, 2048) || !branchCommit(ref, commit)) fail("A check needs a repository, a thread branch and a full commit ID");
  return { name, host: checkHostName(host), repo, ref: String(ref), commit: String(commit), ...checkTexts(value) };
}

/** Only the hub can resolve an alias to a host ID. */
export function checkTarget<T extends { hostId?: string; alias: string }>(repos: ProjectDefinition["repos"], { repo, host }: Pick<CheckRequest["check"], "repo" | "host">,
  from: string, find: (host: string) => T): T {
  if (!repos.includes(repo)) throw new CommandError("resource_unavailable", "The repository is not part of this project");
  const target = find(host);
  if (target.hostId === from) throw new CommandError("invalid_command", "The thread already runs on that host, so it can run the check itself");
  return target;
}

export function reportAcknowledgement(value: unknown): string[] {
  known(value, ["reportIds"]);
  const { reportIds } = value;
  if (!Array.isArray(reportIds) || !reportIds.length || reportIds.length > 128 || !reportIds.every(uuid)) fail("reportIds must list 1 to 128 report IDs");
  return reportIds;
}

export function threadRead(value: unknown): ProjectThreadScope {
  known(value, ["threadId", "projectId", "membershipId"]);
  return threadScope(value);
}

function pendingIdentity(value: Record<string, unknown>): Omit<PendingProjectRequest, "kind"> {
  const { runtimeId, requestId } = value;
  if (!uuid(runtimeId) || !uuid(requestId)) fail("A runtime and request ID are required");
  return { ...threadScope(value), runtimeId, requestId };
}

const pendingKeys = ["threadId", "projectId", "membershipId", "runtimeId", "requestId"];

export function pendingProjectRequests(value: unknown): PendingProjectRequest[] {
  if (!Array.isArray(value)) fail("Expected a list of pending requests");
  return value.map((item: unknown) => {
    known(item, [...pendingKeys, "kind"]);
    const { kind } = item;
    if (kind !== "permission" && kind !== "question") fail("Unknown kind of pending request");
    return { ...pendingIdentity(item), kind };
  });
}

export function projectRequestTarget(value: unknown): { threadId: string; requestId?: string } {
  known(value, ["threadId", "requestId"]);
  const { threadId, requestId } = value;
  if (!uuid(threadId) || (requestId !== undefined && !uuid(requestId))) fail("Invalid thread or request ID");
  return { threadId, requestId };
}

export function denialReason(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 4096) fail("A denial needs a reason of at most 4 KiB");
  return value;
}

/** At most one of: `check` that it is still waiting, `deny` it for the coordinator, or the user's `answer`. */
export function projectInteraction(value: unknown): Omit<PendingProjectRequest, "kind"> & { answer?: ProjectRequestResponse; check?: true; deny?: string } {
  known(value, [...pendingKeys, "answer", "check", "deny"]);
  const scope = pendingIdentity(value), { answer, check, deny } = value;
  if ([answer, check, deny].filter((item) => item !== undefined).length > 1) fail("Expected one decision");
  if (deny !== undefined) return { ...scope, deny: denialReason(deny) };
  if (check === true) return { ...scope, check };
  if (check !== undefined) fail("Invalid interaction check");
  if (answer === undefined) return scope;
  known(answer, ["confirmed", "value"]);
  if (typeof answer.confirmed === "boolean" && !("value" in answer)) return { ...scope, answer: { confirmed: answer.confirmed } };
  if (typeof answer.value === "string" && !("confirmed" in answer) && Buffer.byteLength(answer.value) <= THREAD_TEXT_BYTES) return { ...scope, answer: { value: answer.value } };
  return fail("Invalid interaction answer");
}

export function threadStopTarget(value: unknown): Pick<ProjectThreadStop, "threadId" | "force"> {
  known(value, ["threadId", "force"]);
  return stopTarget(value);
}

export function threadStop(value: unknown): ProjectThreadStop {
  known(value, ["threadId", "projectId", "membershipId", "force"]);
  return { ...threadScope(value), ...stopTarget(value) };
}

function stopTarget({ threadId, force }: Record<string, unknown>): Pick<ProjectThreadStop, "threadId" | "force"> {
  if (!uuid(threadId)) fail("A thread ID must be a lowercase UUID");
  if (force !== undefined && typeof force !== "boolean") fail("force must be a boolean");
  return { threadId, ...(force === undefined ? {} : { force }) };
}

function threadScope({ threadId, projectId, membershipId }: Record<string, unknown>): ProjectThreadScope {
  if (!uuid(threadId)) fail("A thread ID must be a lowercase UUID");
  if (!validProjectId(projectId) || !uuid(membershipId)) fail("A project and membership ID are required");
  return { threadId, projectId, membershipId };
}

export function threadReport(value: unknown): string {
  known(value, ["threadId"]);
  if (!uuid(value.threadId)) fail("A thread ID must be a lowercase UUID");
  return value.threadId;
}

export function threadCancel(value: unknown): { projectId: string; threadId: string } {
  known(value, ["projectId", "threadId"]);
  const { projectId, threadId } = value;
  if (!validProjectId(projectId)) fail("Invalid project ID");
  if (!uuid(threadId)) fail("A thread ID must be a lowercase UUID");
  return { projectId, threadId };
}

/** What a thread host returned. Unknown fields are left out. */
export function threadReports(value: unknown): { reports: (ProjectThreadReport | CheckRequest)[]; more: boolean } {
  if (!object(value) || !Array.isArray(value.reports) || typeof value.more !== "boolean") throw new Error("Invalid thread reports from this host");
  return { more: value.more, reports: value.reports.map((report: unknown) => {
    if (object(report) && report.check !== undefined && uuid(report.id) && uuid(report.threadId) && validProjectId(report.projectId)) {
      return { id: report.id, projectId: report.projectId, threadId: report.threadId, time: String(report.time), check: checkRequest(report.check) };
    }
    if (!object(report) || !uuid(report.id) || !uuid(report.threadId) || !validProjectId(report.projectId)
      || !validOutcome(report.outcome) || typeof report.text !== "string" || Buffer.byteLength(report.text) > REPORT_BYTES
      || typeof report.time !== "string" || Number.isNaN(Date.parse(report.time))) throw new Error("Invalid thread report from this host");
    const { id, projectId, threadId, outcome, summary, text, time } = report;
    return { id, projectId, threadId, outcome, ...(summary === true ? { summary } : {}), text, time };
  }) };
}

export function projectMirror(value: unknown): ProjectMirror {
  known(value, ["projectId", "contentRevision", "content"]);
  const { projectId, contentRevision, content } = value;
  if (!validProjectId(projectId)) fail("Invalid project ID");
  if (typeof contentRevision !== "string" || !/^[0-9a-f]{64}$/.test(contentRevision)) fail("Invalid content revision");
  if (content === undefined) return { projectId, contentRevision };
  known(content, ["definition", "instructions", "memories"]);
  const { definition, instructions, memories } = content;
  if (!object(definition)) fail("Invalid project definition");
  if (!validInstructions(instructions)) fail(`Instructions must be text of at most ${INSTRUCTIONS_BYTES / 1024} KiB`);
  if (!Array.isArray(memories) || memories.length > MEMORIES) fail(`A project has at most ${MEMORIES} memories`);
  const names = new Set<string>();
  for (const memory of memories as unknown[]) {
    known(memory, ["name", "content"]);
    if (!validMemoryName(memory.name) || names.has(memory.name) || !text(memory.content, MEMORY_BYTES)) fail("Invalid memory");
    names.add(memory.name);
  }
  return { projectId, contentRevision, content: { definition: projectDefinition(definition), instructions, memories } };
}
