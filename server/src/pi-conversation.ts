import type { JsonAgentSessionEvent, RpcCommand, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { messageKey, PERMISSION_HISTORY, updatePermissionHistory, type PermissionHistoryItem } from "../../pi/scripts/permission-history.mjs";
import { object, type PiEvent } from "./pi-records.js";
export { messageKey } from "../../pi/scripts/permission-history.mjs";

type Success<C extends string> = Extract<RpcResponse, { command: C; success: true }>;
export type PiMessage = Success<"get_messages">["data"]["messages"][number];

type Assistant = Extract<PiMessage, { role: "assistant" }>;
type FrontendAssistant = Omit<Assistant, "usage"> & { usage?: Assistant["usage"] };
type FrontendMessage = Exclude<PiMessage, Assistant> | FrontendAssistant;
export type FrontendHistory = { messages: FrontendMessage[]; messageKeys: string[]; omittedMessages: number };

function frontendMessage(message: Assistant, streaming: true): Assistant;
function frontendMessage(message: PiMessage, streaming?: false): FrontendMessage;
function frontendMessage(message: PiMessage, streaming = false): FrontendMessage {
  switch (message.role) {
    case "assistant": {
      const { usage, ...rest } = message;
      const content = Array.isArray(message.content) ? message.content.map(block => {
        if (block?.type !== "thinking" || !("thinkingSignature" in block)) return block;
        const { thinkingSignature: _signature, ...visible } = block;
        return visible;
      }) : message.content;
      return streaming ? { ...rest, content, usage } : { ...rest, content };
    }
    case "system": {
      const { sections: _sections, toolsAdded: _toolsAdded, ...visible } = message;
      return visible;
    }
    case "toolResult": {
      const { usage: _usage, ...visible } = message;
      return frontendDetails(message.toolName, visible);
    }
    default: return message;
  }
}

function frontendDetails<T extends { details?: unknown }>(name: string, value: T): T {
  if (!object(value?.details)) return value;
  if (name === "web_search" && "results" in value.details) {
    const { results: _results, ...details } = value.details;
    return { ...value, details };
  }
  return value;
}

export function historyMessage(message: PiMessage): { message: FrontendMessage; key: string } {
  // Permission and tool anchors refer to hashes of the original Pi content.
  return { key: messageKey(message), message: frontendMessage(message) };
}

type SessionStats = Success<"get_session_stats">["data"];
type ToolStart = Extract<JsonAgentSessionEvent, { type: "tool_execution_start" }>;
type ToolEnd = Extract<JsonAgentSessionEvent, { type: "tool_execution_end" }>;
export type ToolState = Omit<ToolStart, "type" | "args"> & {
  args?: ToolStart["args"];
  state: "running" | "completed" | "interrupted";
  partialResult?: Extract<JsonAgentSessionEvent, { type: "tool_execution_update" }>["partialResult"];
  result?: ToolEnd["result"];
  isError?: boolean;
  durationMs?: number;
  /** Owner-observed execution start; absent for unrecorded historical calls. */
  startedAt?: string;
  /** Assistant message that owns this execution, including nested calls. */
  messageKey?: string;
};
export type WorkState = {
  id: string;
  kind: "prompt" | "steer" | "follow_up" | "bash";
  text: string;
  state: "dispatched" | "accepted" | "completed" | "rejected" | "uncertain";
  disposition?: "started" | "queued" | "handled";
  output?: string;
  omittedOutputBytes?: number;
  result?: Success<"bash">["data"];
  error?: string;
};
export type ConversationDiagnostic = {
  id: number;
  message: string;
  afterMessage: string | null;
  /** Keep diagnostics with the in-flight response until its final key is known. */
  assistantTimestamp?: number;
};
/** Current Pi projection for display, not the full session tree. */
export type ConversationSnapshot = FrontendHistory & {
  historyRevision: number;
  hydrated: boolean;
  partialAssistant?: { message: FrontendAssistant; toolArguments: Record<number, string>; interrupted: boolean };
  tools: ToolState[];
  diagnostics: ConversationDiagnostic[];
  permissions: PermissionHistoryItem[];
  omittedPermissions: number;
  work: WorkState[];
  queue: { steering: readonly string[]; followUp: readonly string[] };
  execution: {
    running: boolean;
    interrupted: boolean;
    /** Successful settlement number for this run; absent while active or unsuccessful. */
    completionSeq?: number;
    outcome?: "completed" | "error" | "aborted";
    compaction?: Extract<JsonAgentSessionEvent, { type: "compaction_start" | "compaction_end" }>;
    retry?: Extract<JsonAgentSessionEvent, { type: "auto_retry_start" | "auto_retry_end" }>;
    summarization?: Extract<JsonAgentSessionEvent, { type: "summarization_retry_scheduled" | "summarization_retry_attempt_start" }>;
  };
  statuses: Record<string, string>;
  widgets: Record<string, { lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
  title?: string;
  stats?: SessionStats;
};

// Each changed section replaces its previous fields, including absent optional fields.
export const CONVERSATION_SECTIONS = {
  history: ["messages", "messageKeys", "omittedMessages", "historyRevision", "hydrated"],
  tools: ["tools"],
  activity: ["partialAssistant", "diagnostics", "permissions", "omittedPermissions", "work", "queue", "execution"],
  status: ["statuses", "widgets", "title", "stats"],
} as const satisfies Record<string, readonly (keyof ConversationSnapshot)[]>;
export type ConversationSection = keyof typeof CONVERSATION_SECTIONS;
export type ConversationRevisions = Record<ConversationSection, number>;
export type ConversationSections = { [K in ConversationSection]?: Pick<ConversationSnapshot, typeof CONVERSATION_SECTIONS[K][number]> }
  /** With a delta cursor, history may keep the client's first `keep` messages and send only the rest. */
  & { history?: { keep?: number } };

export type FrontendEffect =
  | { type: "notification"; message: string; level: "info" | "warning" | "error" }
  | { type: "editor_text"; text: string }
  | { type: "extension_signal"; key: string; value?: string };

// Internal owner updates, NOT a client protocol or a raw RPC dispatch API.
export type ConversationChange =
  | { type: "event"; event: JsonAgentSessionEvent; sideBranch?: true }
  | ({ type: "history" } & FrontendHistory)
  | { type: "permission_history"; permissions: PermissionHistoryItem[]; omitted: number }
  | { type: "diagnostic"; message: string }
  | { type: "pi_state"; state: RpcSessionState }
  | { type: "session_stats"; stats: SessionStats }
  | { type: "status"; key: string; value?: string }
  | { type: "widget"; key: string; value?: ConversationSnapshot["widgets"][string] }
  | { type: "title"; title: string }
  | { type: "work"; work: WorkState }
  | { type: "invalidate_history" }
  | { type: "runtime_ended"; preserveContinuation?: boolean };

const HISTORY_BYTES = 16 * 1024 * 1024;
const LIVE_BYTES = 32 * 1024 * 1024;
const OUTPUT_BYTES = 1024 * 1024;
const EFFECT_STATUSES = new Set(["pi-side-response", "pi-tree-clone", "pi-history-changed", "pi-spawn-notification"]);
const LIFECYCLE_STATUSES = new Set(["pi-console-runtime", "pi-console-dialog"]);

/** Always reduced by the owner, even with no subscribers. No frontend actions here. */
export class PiConversation {
  private state: ConversationSnapshot = {
    messages: [], messageKeys: [], omittedMessages: 0, historyRevision: 0, hydrated: false,
    tools: [], diagnostics: [], permissions: [], omittedPermissions: 0, work: [], queue: { steering: [], followUp: [] },
    execution: { running: false, interrupted: false }, statuses: {}, widgets: {},
  };
  private piState?: RpcSessionState;
  private readonly revisions: ConversationRevisions = { history: 0, tools: 0, activity: 0, status: 0 };
  private version = 0;
  private unsettled = false;
  private pendingOutcome?: ConversationSnapshot["execution"]["outcome"];
  private completionSeq = 0;
  private workspaceContinuation?: "pending" | "starting";
  private diagnosticSeq = 0;
  private readonly liveSizes = new Map<string, number>();
  private liveBytes = 0;
  /** Message keys as served at recent history revisions; a client cursor names its baseline. */
  private readonly servedKeys = new Map<number, string[]>();

  snapshot(): ConversationSnapshot {
    this.rememberServedHistory();
    return structuredClone(this.state);
  }
  sectionRevisions(): ConversationRevisions { return { ...this.revisions }; }
  changedSections(known: ConversationRevisions, historyDelta = false): ConversationSections {
    const sections: ConversationSections = {};
    const base = historyDelta ? this.servedKeys.get(known.history) : undefined;
    this.rememberServedHistory();
    for (const section of Object.keys(CONVERSATION_SECTIONS) as ConversationSection[]) {
      if (known[section] === this.revisions[section]) continue;
      let value: unknown;
      if (section === "history" && base) {
        // Jumps and appends usually share a long prefix with the client's copy.
        const keys = this.state.messageKeys;
        let keep = 0;
        while (keep < base.length && keep < keys.length && base[keep] === keys[keep]) keep++;
        value = { messages: structuredClone(this.state.messages.slice(keep)), messageKeys: keys.slice(keep), keep,
          omittedMessages: this.state.omittedMessages, historyRevision: this.state.historyRevision, hydrated: this.state.hydrated };
      } else {
        value = structuredClone(Object.fromEntries(CONVERSATION_SECTIONS[section].map((key) => [key, this.state[key]])));
      }
      Object.defineProperty(sections, section, { enumerable: true, value });
    }
    return sections;
  }
  private rememberServedHistory(): void {
    const revision = this.revisions.history;
    if (this.servedKeys.has(revision)) return;
    this.servedKeys.set(revision, this.state.messageKeys.slice());
    if (this.servedKeys.size > 16) this.servedKeys.delete(this.servedKeys.keys().next().value!);
  }
  /** Exact owner-observed output metadata, without copying a conversation per chunk. */
  outputPaths(): string[] {
    const paths = new Set<string>();
    const collect = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      const item = value as { fullOutputPath?: unknown; details?: { fullOutputPath?: unknown } };
      for (const path of [item.fullOutputPath, item.details?.fullOutputPath]) if (typeof path === "string") paths.add(path);
    };
    for (const message of this.state.messages) collect(message);
    for (const tool of this.state.tools) { collect(tool.result); collect(tool.partialResult); }
    for (const work of this.state.work) collect(work.result);
    return [...paths];
  }
  get historyVersion(): number { return this.version; }
  get historyRevision(): number { return this.state.historyRevision; }
  get awaitingSettlement(): boolean { return this.unsettled; }
  get running(): boolean { return this.state.execution.running; }
  get hydrated(): boolean { return this.state.hydrated; }
  get timelineAnchor(): { afterMessage: string | null } | undefined {
    if (!this.state.hydrated && !this.state.messageKeys.length) return;
    return { afterMessage: this.state.messageKeys.at(-1) ?? null };
  }
  get sessionState(): RpcSessionState | undefined { return this.piState; }
  get completedTurns(): number { return this.completionSeq; }
  get turnOutcome(): ConversationSnapshot["execution"]["outcome"] { return this.state.execution.outcome; }
  get continuationPending(): boolean { return this.workspaceContinuation !== undefined; }
  get workspaceTransitionPending(): boolean {
    // Tool execution includes approval and Git application, before the workspace
    // status advertises its later cwd switch. Continuation covers the gap after it.
    return this.continuationPending || this.state.tools.some(tool => tool.state === "running" && tool.toolName === "workspace"
      && object(tool.args) && ["enter", "integrate", "discard", "revert", "undo"].includes(String(tool.args.action)));
  }
  get compacting(): boolean { return this.piState?.isCompacting === true || this.state.execution.compaction?.type === "compaction_start"; }
  get retrying(): boolean { return this.state.execution.retry?.type === "auto_retry_start" || !!this.state.execution.summarization; }
  status(key: string): string | undefined { return this.state.statuses[key]; }
  get idle(): boolean {
    return !this.state.execution.running && (!this.state.partialAssistant || this.state.partialAssistant.interrupted)
      && !this.state.tools.some((tool) => tool.state === "running")
      && !this.state.work.some((work) => work.kind === "bash" && work.state === "dispatched");
  }

  /** Unlike isStreaming/get_state, only agent_settled closes an observed run.
   * Native pending messages stay distinct from the owner's editable queue. */
  get executionSettled(): boolean {
    return this.idle && !this.unsettled && !this.piState?.isStreaming && !this.piState?.isCompacting
      && this.state.execution.compaction?.type !== "compaction_start"
      && this.state.execution.retry?.type !== "auto_retry_start" && !this.state.execution.summarization;
  }
  get settled(): boolean {
    return !this.continuationPending && this.executionSettled && !this.state.queue.steering.length && !this.state.queue.followUp.length && !this.piState?.pendingMessageCount;
  }

  /** Separate effects before retention. Closure is consumed by PiInteractions. */
  event(event: PiEvent): ConversationChange | FrontendEffect | undefined {
    if (event.type === "extension_error") {
      return event.event === "command" ? undefined
        : { type: "diagnostic", message: `${event.extensionPath} (${event.event}): ${event.error}` };
    }
    if (event.type !== "extension_ui_request") return { type: "event", event };
    switch (event.method) {
      case "notify": return { type: "notification", message: event.message, level: event.notifyType ?? "info" };
      case "set_editor_text": return { type: "editor_text", text: event.text };
      case "setTitle": return { type: "title", title: event.title };
      case "setWidget": return { type: "widget", key: event.widgetKey, value: event.widgetLines === undefined ? undefined
        : { lines: event.widgetLines, placement: event.widgetPlacement ?? "aboveEditor" } };
      case "setStatus":
        if (event.statusKey === PERMISSION_HISTORY && event.statusText) {
          let value: unknown;
          try { value = JSON.parse(event.statusText); } catch { return; }
          if (!object(value) || value.version !== 1 || !Array.isArray(value.items)) return;
          let permissions: PermissionHistoryItem[] = [];
          for (const item of value.items) {
            if (!object(item) || (item.afterMessage !== null && typeof item.afterMessage !== "string")) continue;
            permissions = updatePermissionHistory(permissions, { ...item, state: "pending" }, item.afterMessage);
            if (item.state !== "pending") permissions = updatePermissionHistory(permissions, item, item.afterMessage);
          }
          return { type: "permission_history", permissions, omitted: typeof value.omitted === "number" ? value.omitted : 0 };
        }
        if (LIFECYCLE_STATUSES.has(event.statusKey)) return;
        if (EFFECT_STATUSES.has(event.statusKey)) return { type: "extension_signal", key: event.statusKey, value: event.statusText };
        return { type: "status", key: event.statusKey, value: event.statusText };
    }
  }

  dispatch(command: RpcCommand & { id: string }): WorkState | undefined {
    if (command.type !== "prompt" && command.type !== "steer" && command.type !== "follow_up" && command.type !== "bash") return;
    return { id: command.id, kind: command.type, text: command.type === "bash" ? command.command : command.message,
      state: "dispatched", ...(command.type === "bash" ? { output: "", omittedOutputBytes: 0 } : {}) };
  }

  response(response: RpcResponse): WorkState | undefined {
    const work = this.state.work.find((work) => work.id === response.id);
    if (!work) return;
    if (!response.success) return { ...work, state: "rejected", error: response.error };
    if (response.command === "bash") return { ...work, state: "completed", result: response.data };
    if (response.command === "prompt" || response.command === "steer" || response.command === "follow_up") {
      return { ...work, state: "accepted", disposition: response.data.disposition };
    }
  }

  apply(change: ConversationChange): void {
    // No snapshot can interleave with this synchronous reducer.
    if (["history", "invalidate_history", "runtime_ended"].includes(change.type)
      || change.type === "event" && change.event.type === "message_end") this.revisions.history++;
    if (change.type === "runtime_ended" || change.type === "event" && change.event.type.startsWith("tool_execution_")) this.revisions.tools++;
    if (!["status", "widget", "title", "session_stats"].includes(change.type)) this.revisions.activity++;
    if (["status", "widget", "title", "session_stats", "runtime_ended"].includes(change.type)) this.revisions.status++;
    switch (change.type) {
      case "diagnostic": {
        if (this.state.diagnostics.length >= 128) {
          const removed = this.state.diagnostics.shift()!;
          this.reserve(`diagnostic:${removed.id}`, undefined);
        }
        const diagnostic: ConversationDiagnostic = {
          id: ++this.diagnosticSeq, message: change.message.slice(0, 8192),
          afterMessage: this.state.messageKeys.at(-1) ?? null,
          assistantTimestamp: this.state.partialAssistant?.message.timestamp,
        };
        this.reserve(`diagnostic:${diagnostic.id}`, diagnostic);
        this.state.diagnostics.push(diagnostic);
        this.version++;
        break;
      }
      case "history": {
        this.state.messages = [];
        this.state.messageKeys = [];
        this.state.omittedMessages = change.omittedMessages;
        for (const [index, message] of change.messages.entries()) this.append(message, change.messageKeys[index]!);
        this.state.historyRevision++;
        this.state.hydrated = true;
        if (this.state.partialAssistant?.interrupted) {
          for (const diagnostic of this.state.diagnostics) {
            if (diagnostic.assistantTimestamp === this.state.partialAssistant.message.timestamp) {
              // An interrupted response may never have reached Pi's saved history.
              // Keep the last finalized boundary instead of orphaning its diagnostic.
              delete diagnostic.assistantTimestamp;
              this.reserve(`diagnostic:${diagnostic.id}`, diagnostic);
            }
          }
          this.state.partialAssistant = undefined;
          this.reserve("partial", undefined);
        }
        break;
      }
      case "permission_history":
        this.state.omittedPermissions = change.omitted;
        this.setPermissions(change.permissions);
        break;
      case "invalidate_history": this.state.hydrated = false; this.version++; break;
      case "pi_state":
        this.reserve("pi_state", change.state);
        this.piState = change.state;
        this.state.execution.running = change.state.isStreaming;
        break;
      case "session_stats":
        this.reserve("session_stats", change.stats);
        this.state.stats = change.stats;
        break;
      case "status": {
        this.reserve(`status:${change.key}`, change.value);
        setValue(this.state.statuses, change.key, change.value);
        if (change.key === "pi-workspace-continuation") {
          this.workspaceContinuation = change.value === "pending" || change.value === "starting" ? change.value : undefined;
        }
        break;
      }
      case "widget": this.reserve(`widget:${change.key}`, change.value); setValue(this.state.widgets, change.key, change.value); break;
      case "title": this.reserve("title", change.title); this.state.title = change.title; break;
      case "work": {
        this.reserve(`work:${change.work.id}`, change.work);
        const index = this.state.work.findIndex((work) => work.id === change.work.id);
        if (index === -1) {
          if (this.state.work.length >= 128) {
            const removable = this.state.work.findIndex((work) => work.state !== "dispatched");
            if (removable === -1) throw new Error("Pi retained work limit exceeded");
            this.reserve(`work:${this.state.work[removable]!.id}`, undefined);
            this.state.work.splice(removable, 1);
          }
          this.state.work.push(change.work);
        } else this.state.work[index] = change.work;
        this.version++;
        break;
      }
      case "runtime_ended":
        if (!change.preserveContinuation) this.workspaceContinuation = undefined;
        this.unsettled = false;
        this.pendingOutcome = undefined;
        this.state.hydrated = false;
        this.state.execution = { running: false, interrupted: true };
        this.setPermissions(this.state.permissions.map(item => item.state === "pending"
          ? { ...item, state: "cancelled", reason: "Runtime ended without a recorded permission decision." } : item));
        if (this.state.partialAssistant) {
          this.state.partialAssistant.interrupted = true;
          delete this.state.partialAssistant.message.usage;
        }
        for (const tool of this.state.tools) if (tool.state === "running") tool.state = "interrupted";
        for (const work of this.state.work) if (work.state === "dispatched") work.state = "uncertain";
        this.state.queue = { steering: [], followUp: [] };
        this.state.statuses = {};
        this.state.widgets = {};
        this.state.title = undefined;
        this.piState = undefined;
        // A cwd-bound runtime replacement keeps the managed session's totals
        // visible until the incoming runtime supplies a fresh snapshot.
        if (!change.preserveContinuation) {
          this.state.stats = undefined;
          this.reserve("session_stats", undefined);
        }
        for (const key of this.liveSizes.keys()) {
          if (key.startsWith("status:") || key.startsWith("widget:") || key === "title" || key === "pi_state" || key === "queue" || key.startsWith("execution:")) this.reserve(key, undefined);
        }
        this.version++;
        break;
      case "event": this.reduceEvent(change.event, change.sideBranch); break;
    }
  }

  /** Account changed slots only: serializing the whole partial conversation on
   * every text delta would make the owner's stdout path quadratic in output. */
  private reserve(key: string, value: unknown): void {
    this.reserveBytes(key, value === undefined ? 0 : size(value) + Buffer.byteLength(key));
  }

  private reserveBytes(key: string, bytes: number): void {
    const total = this.liveBytes - (this.liveSizes.get(key) ?? 0) + bytes;
    if (total > LIVE_BYTES || (bytes && !this.liveSizes.has(key) && this.liveSizes.size >= 2048)) {
      throw new Error("Pi live conversation state exceeds 32 MiB or 2048 retained slots");
    }
    if (bytes) this.liveSizes.set(key, bytes);
    else this.liveSizes.delete(key);
    this.liveBytes = total;
  }

  private append(message: FrontendMessage, key: string): void {
    if (message.role === "toolResult" && this.state.tools.length) this.compactExecution(message.toolCallId);
    if (message.role === "assistant") {
      for (const diagnostic of this.state.diagnostics) {
        if (diagnostic.assistantTimestamp !== undefined && diagnostic.assistantTimestamp === message.timestamp) {
          diagnostic.afterMessage = key;
          delete diagnostic.assistantTimestamp;
          this.reserve(`diagnostic:${diagnostic.id}`, diagnostic);
        }
      }
    }
    this.state.messages.push(message);
    this.state.messageKeys.push(key);
  }

  private latestToolAnchor(toolCallId: string): string | undefined {
    for (let index = this.state.messages.length - 1; index >= 0; index--) {
      const message = this.state.messages[index]!;
      if (message.role === "assistant" && Array.isArray(message.content)
        && message.content.some(block => block?.type === "toolCall" && block.id === toolCallId)) return this.state.messageKeys[index];
    }
  }

  private compactExecution(toolCallId: string): void {
    const tool = this.state.tools.find(item => item.toolCallId === toolCallId);
    if (!tool?.result || !tool.messageKey || tool.parentToolCallId || tool.state !== "completed") return;
    // IDs can repeat. Only the latest call before this result can own it.
    if (this.latestToolAnchor(toolCallId) !== tool.messageKey) return;
    delete tool.args;
    delete tool.result;
    delete tool.partialResult;
    this.reserve(`tool:${toolCallId}`, tool);
    this.revisions.tools++;
  }

  private setPermissions(items: PermissionHistoryItem[]): void {
    // As with conversation messages, older entries remain in owner history.
    let bytes = 0;
    let start = items.length;
    while (start > 0 && items.length - start < 128) {
      const next = size(items[start - 1]);
      if (next > HISTORY_BYTES) throw new Error("Pi permission record exceeds 16 MiB");
      if (bytes + next > HISTORY_BYTES && start < items.length) break;
      bytes += next;
      start--;
    }
    for (const item of this.state.permissions) this.reserve(`permission:${item.id}`, undefined);
    this.state.omittedPermissions += start;
    this.state.permissions = items.slice(start);
    for (const item of this.state.permissions) this.reserve(`permission:${item.id}`, item);
  }

  private reduceEvent(event: JsonAgentSessionEvent, sideBranch = false): void {
    const state = this.piState;
    this.version++;
    switch (event.type) {
      case "entry_appended":
        if (event.entry.type === "custom" && event.entry.customType === PERMISSION_HISTORY) {
          this.setPermissions(updatePermissionHistory(this.state.permissions, event.entry.data, this.state.messageKeys.at(-1) ?? null));
        }
        break;
      case "message_start":
        if (event.message.role === "assistant") {
          const message = frontendMessage(event.message, true);
          this.reserve("partial", message);
          this.state.partialAssistant = { message, toolArguments: {}, interrupted: false };
        }
        break;
      case "message_update": this.updateAssistant(event); break;
      case "message_end": {
        if (size(event.message) > HISTORY_BYTES) throw new Error("Pi conversation message exceeds 16 MiB");
        const { message, key } = historyMessage(event.message);
        this.append(message, key);
        if (event.message.role === "assistant") {
          this.state.partialAssistant = undefined;
          this.reserve("partial", undefined);
        }
        break;
      }
      case "tool_execution_start": {
        // Providers may reuse a call ID in a later run/runtime. Completed
        // conversation results live in messages, not this live-output index.
        const previous = this.state.tools.findIndex((tool) => tool.toolCallId === event.toolCallId);
        if (previous !== -1) {
          if (this.state.tools[previous]!.state === "running") throw new Error("Duplicate active Pi tool ID");
          this.reserve(`tool:${event.toolCallId}`, undefined);
          this.state.tools.splice(previous, 1);
        }
        if (this.state.tools.length >= 256) {
          const index = this.state.tools.findIndex((tool) => tool.state !== "running");
          if (index === -1) throw new Error("Pi active tool limit exceeded");
          this.reserve(`tool:${this.state.tools[index]!.toolCallId}`, undefined);
          this.state.tools.splice(index, 1);
        }
        const { type: _type, ...tool } = event;
        const parent = tool.parentToolCallId
          ? this.state.tools.find(item => item.toolCallId === tool.parentToolCallId) : undefined;
        const anchor = parent?.messageKey ?? this.latestToolAnchor(tool.toolCallId);
        const execution: ToolState = { ...tool, messageKey: anchor, state: "running", startedAt: new Date().toISOString() };
        this.reserve(`tool:${tool.toolCallId}`, execution);
        this.state.tools.push(execution);
        break;
      }
      case "tool_execution_update": {
        const tool = this.state.tools.find((tool) => tool.toolCallId === event.toolCallId);
        if (!tool) throw new Error("Pi tool update has no start");
        const partialResult = frontendDetails(tool.toolName, event.partialResult);
        this.reserve(`tool:${tool.toolCallId}`, { ...tool, partialResult });
        tool.partialResult = partialResult;
        break;
      }
      case "tool_execution_end": {
        const tool = this.state.tools.find((tool) => tool.toolCallId === event.toolCallId);
        if (!tool) throw new Error("Pi tool result has no start");
        const result = frontendDetails(tool.toolName, event.result);
        this.reserve(`tool:${tool.toolCallId}`, { ...tool, partialResult: undefined, result });
        tool.state = "completed";
        tool.partialResult = undefined;
        tool.result = result;
        tool.isError = event.isError;
        tool.durationMs = event.durationMs;
        break;
      }
      case "bash_execution_update": {
        const work = this.state.work.find((work) => work.id === event.id && work.kind === "bash");
        if (!work) throw new Error("Pi bash output has no dispatched command");
        const output = Buffer.from((work.output ?? "") + event.delta);
        const excess = Math.max(0, output.length - OUTPUT_BYTES);
        // Avoid decoding a truncated UTF-8 code point at the head of the tail.
        let start = excess;
        while (start < output.length && (output[start]! & 0xc0) === 0x80) start++;
        // Output is tail-bounded; charge escaped bytes as an upper bound without
        // serializing the already-retained prefix again.
        const removed = output.subarray(0, start).toString("utf8");
        this.reserveBytes(`work:${work.id}`, (this.liveSizes.get(`work:${work.id}`) ?? 0) + size(event.delta) - size(removed));
        work.output = output.subarray(start).toString("utf8");
        work.omittedOutputBytes = (work.omittedOutputBytes ?? 0) + start;
        break;
      }
      case "queue_update": this.reserve("queue", event); this.state.queue = { steering: event.steering, followUp: event.followUp }; break;
      case "agent_start":
        // Only the destination's announced continuation owns this handoff.
        // A retry in the original runtime must not release it.
        if (this.workspaceContinuation === "starting") this.workspaceContinuation = undefined;
        this.unsettled = true;
        this.pendingOutcome = undefined;
        if (!sideBranch) {
          this.state.execution.outcome = undefined;
          this.state.execution.completionSeq = undefined;
        }
        this.state.execution.running = true;
        this.state.execution.interrupted = false;
        break;
      case "agent_end": {
        const assistant = [...event.messages].reverse().find((message) => message.role === "assistant");
        this.pendingOutcome = event.willRetry ? undefined
          : !assistant || assistant.stopReason === "error" || assistant.errorMessage ? "error"
          : assistant.stopReason === "aborted" ? "aborted" : "completed";
        break;
      }
      // agent_end is not settlement: retries, compaction and queues can continue.
      case "agent_settled":
        if (this.unsettled && !sideBranch) {
          const outcome = event.aborted ? "aborted" : this.pendingOutcome;
          this.state.execution.outcome = outcome === "completed" && this.continuationPending ? undefined : outcome;
          if (this.state.execution.outcome === "completed") this.state.execution.completionSeq = ++this.completionSeq;
        }
        this.pendingOutcome = undefined;
        this.unsettled = false;
        this.state.execution.running = false;
        break;
      case "compaction_start": case "compaction_end":
        this.reserve("execution:compaction", event);
        this.state.execution.compaction = event;
        // History is reread only when idle, so a mid-run compaction would stay
        // invisible until settlement. Mark it in place; the next history read
        // replaces this provisional summary with Pi's projection.
        if (event.type === "compaction_end" && event.result && !event.aborted) {
          const { message, key } = historyMessage({ role: "compactionSummary", summary: event.result.summary,
            tokensBefore: event.result.tokensBefore, timestamp: Date.now() });
          this.append(message, key);
          this.revisions.history++;
        }
        break;
      case "auto_retry_start": case "auto_retry_end":
        this.reserve("execution:retry", event);
        this.state.execution.retry = event;
        if (event.type === "auto_retry_end" && !event.success && this.unsettled) this.pendingOutcome = "error";
        break;
      case "summarization_retry_scheduled": case "summarization_retry_attempt_start": this.reserve("execution:summarization", event); this.state.execution.summarization = event; break;
      case "summarization_retry_finished": this.reserve("execution:summarization", undefined); this.state.execution.summarization = undefined; break;
      case "session_info_changed":
        if (state) {
          this.reserve("pi_state", { ...state, sessionName: event.name });
          state.sessionName = event.name;
        }
        break;
      case "thinking_level_changed": if (state) state.thinkingLevel = event.level; break;
    }
    if (state) {
      state.isStreaming = this.state.execution.running;
      state.isCompacting = this.state.execution.compaction?.type === "compaction_start";
      state.pendingMessageCount = this.state.queue.steering.length + this.state.queue.followUp.length;
    }
  }

  private updateAssistant(event: Extract<JsonAgentSessionEvent, { type: "message_update" }>): void {
    const partial = this.state.partialAssistant;
    if (!partial || partial.interrupted) throw new Error("Pi assistant update has no active message");
    partial.message.usage = event.usage;
    const update = event.assistantMessageEvent;
    // Deltas are charged once. End records may duplicate their block content;
    // this conservative upper bound is released at authoritative message_end.
    this.reserveBytes("partial", (this.liveSizes.get("partial") ?? 0) + ("delta" in update ? size(update.delta) : size(update)));
    if (update.type === "done" || update.type === "error") {
      partial.message = frontendMessage(update.type === "done" ? update.message : update.error, true);
      return;
    }
    if (update.type === "start") return;
    const index = update.contentIndex;
    if (!Number.isSafeInteger(index) || index < 0 || index > 4096) throw new Error("Invalid Pi assistant content index");
    const blocks = partial.message.content;
    switch (update.type) {
      case "text_start": blocks[index] = { type: "text", text: "" }; break;
      case "thinking_start": blocks[index] = { type: "thinking", thinking: "" }; break;
      case "toolcall_start": blocks[index] = { type: "toolCall", id: update.id, name: update.toolName, arguments: {} }; partial.toolArguments[index] = ""; break;
      case "text_delta": case "text_end": {
        const block = blocks[index];
        if (block?.type !== "text") throw new Error("Pi text update has no matching block");
        block.text = update.type === "text_delta" ? block.text + update.delta : update.content;
        break;
      }
      case "thinking_delta": case "thinking_end": {
        const block = blocks[index];
        if (block?.type !== "thinking") throw new Error("Pi thinking update has no matching block");
        block.thinking = update.type === "thinking_delta" ? block.thinking + update.delta : update.content;
        break;
      }
      case "toolcall_delta":
        if (blocks[index]?.type !== "toolCall") throw new Error("Pi argument update has no matching tool call");
        partial.toolArguments[index] = (partial.toolArguments[index] ?? "") + update.delta;
        break;
      case "toolcall_end": blocks[index] = update.toolCall; delete partial.toolArguments[index]; break;
    }
  }
}

function size(value: unknown): number { return Buffer.byteLength(JSON.stringify(value)); }
function setValue<T>(values: Record<string, T>, key: string, value: T | undefined): void {
  // Define own properties even for extension keys such as __proto__.
  if (value === undefined) delete values[key];
  else Object.defineProperty(values, key, { value, enumerable: true, configurable: true, writable: true });
}
