import { randomUUID } from "node:crypto";
import { projectInteraction, type PendingProjectRequest } from "./project-thread-requests.js";
import { permissionPrompt, type PiDialogRequest } from "./pi-records.js";
import type { ProjectPost } from "../../pi/extensions/shared/team.mjs";
import type { ReportPosition } from "./catalog-storage.js";
import type { OwnedThread } from "./host-owner.js";
import type { ProjectStore } from "./project-store.js";
import type { CatalogThread, ThreadCatalog } from "./thread-catalog.js";
import type { ProjectThreadStartup } from "./thread-queue.js";
import { CommandError } from "./thread-commands.js";
import { object } from "./pi-records.js";
import { projectMirror, reportAcknowledgement, threadConfigure, threadMessage, threadRead, threadReport, threadStart, threadStop, type CheckRequest, type ProjectThreadReport, type ProjectThreadScope, type ProjectThreadStop, type ProjectThreadStopResult } from "./project-thread-requests.js";
import { appendReportText, reportText, ProjectThreadStore, type Delivery } from "./project-thread-store.js";
import { ProjectThreadSummaries, type SummaryReply, type SummaryRequest } from "./project-thread-summaries.js";

const TICK_MS = 5000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const MAX_LAUNCHES = 5;
/** Longer than the quiet period a finished run needs before it is reported. */
const SETTLE_MS = 1100;
/** Less than the hub waits for an answer. */
const OPEN_MS = 30_000;
const INTERIM_MS = 10 * 60 * 1000;
/** How long clients have to reconnect before a finished check is put away. */
export const REOPEN_MS = 60_000;

type Host = {
  hostId: string;
  lookup: (id: string) => OwnedThread | undefined;
  resume: (id: string) => OwnedThread;
  /** Run in the host's thread admission lane. */
  admit: <T>(run: () => Promise<T>) => Promise<T>;
  stop: (scope: ProjectThreadStop, validate: () => string[], interrupt: () => { interrupted: string[]; warnings: string[] }) => Promise<ProjectThreadStopResult>;
  /** Stop a finished check, remove its worktree and archive it. False while it is in use. */
  putAway: (id: string) => Promise<boolean>;
  /** Have a helper process sum up a part of a session file. */
  summarize: (request: SummaryRequest, signal: AbortSignal) => Promise<unknown>;
};
export type ProjectReply = Pick<ProjectThreadReport, "outcome" | "text">;
type Attempt = { launches: number; launchAt: number; failures: number; retryAt: number };
/** This delivery can never succeed. */
export class Undeliverable extends CommandError {
  constructor(message: string) { super("thread_unavailable", message); }
}

/** Threads on this host: accepts the hub's requests, delivers them, and keeps reports until collected. */
export class ProjectThreadHost {
  private readonly busy = new Set<string>();
  private readonly stopping = new Set<string>();
  /** Threads holding a coordinator message whose turn is not reported yet. */
  private readonly awaiting = new Set<string>();
  /** Threads whose wait for background jobs was already reported. */
  private readonly interim = new Set<string>();
  private readonly attempts = new Map<string, Attempt>();
  /** Checks to put away once their result is stored, and when to try next. */
  private readonly checks = new Map<string, number>();
  private readonly summaries: ProjectThreadSummaries;
  private timer?: NodeJS.Timeout;

  constructor(private readonly store: ProjectThreadStore, private readonly projects: ProjectStore,
    private readonly catalog: ThreadCatalog, private readonly host: Host) {
    this.summaries = new ProjectThreadSummaries(store, projects, catalog, host, (threadId, text, position) => this.report(threadId, "completed", text, [], position));
  }

  /** Continue what an earlier service process accepted. */
  open(): void {
    try { for (const id of this.store.unreportedThreads()) this.awaiting.add(id); }
    catch { /* Logged by the store; ordinary threads do not need it. */ }
    for (const { id, check } of this.catalog.projectThreads()) if (check) this.checks.set(id, Date.now() + REOPEN_MS);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  close(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    return this.summaries.close();
  }

  mirror(input: unknown, admission: () => void): Promise<{ current: boolean }> {
    return this.projects.mirror(projectMirror(input), admission);
  }

  /** The reply means "stored". Problems the hub must fix are refused here instead of retried. */
  async start(input: unknown, admission: () => void): Promise<{ threadId: string }> {
    const request = threadStart(input), { threadId } = request;
    const delivery: Delivery = { id: threadId, threadId, kind: "start", request };
    if (!this.store.accepted(delivery)) {
      if (this.catalog.find(threadId)) throw new CommandError("command_conflict", "This thread ID belongs to an existing thread");
      await this.projects.requireRepo(request.projectId, request.repo, request.check?.ref);
      admission();
      this.store.accept(delivery);
    }
    this.wake();
    return { threadId };
  }

  message(input: unknown): { messageId: string } {
    const request = threadMessage(input), { messageId, threadId } = request;
    const delivery: Delivery = { id: messageId, threadId, kind: "message", request };
    if (!this.store.accepted(delivery)) {
      if (this.stopping.has(threadId)) throw new CommandError("thread_busy", "The thread is being stopped; message it after the stop finishes");
      const record = this.catalog.find(threadId);
      const start = !record && this.store.starting(threadId);
      if (!start || !request.report && (request.projectId !== start.projectId || request.membershipId !== threadId)) {
        this.assertThread(record, request.report ? undefined : request);
        if (!request.report && !(record.managed ?? record.origin === "coordinator")) throw new CommandError("thread_unavailable", "Independent thread: ask the user to assign it first");
      }
      if (record ? record.check : start && start.check) throw new CommandError("thread_unavailable", "This thread only runs a check, so it takes no messages");
      this.store.accept(delivery);
    }
    this.wake();
    return { messageId };
  }

  /** Done at once or refused, never stored for later. */
  async configure(input: unknown, admission: () => void): Promise<{ model: string; thinking: string }> {
    const { threadId, projectId, membershipId, ...settings } = threadConfigure(input);
    const authorize = () => {
      admission();
      const record = this.catalog.find(threadId);
      this.assertThread(record, { projectId, membershipId });
      if (!(record.managed ?? record.origin === "coordinator") || record.check) throw new CommandError("thread_unavailable", "Only managed threads can be configured");
      if (this.stopping.has(threadId)) throw new CommandError("thread_busy", "The thread is being stopped; configure it after the stop finishes");
      if (this.store.pending().some((delivery) => delivery.threadId === threadId)) {
        throw new CommandError("thread_busy", record.stoppedByCoordinator ? "The stopped thread has unread check results; message it to resume it with them" : "The thread has not taken its last message yet");
      }
    };
    await this.projects.requireActive(projectId);
    authorize();
    if (!this.timer || this.busy.has(threadId)) throw new CommandError("thread_busy", "The thread is busy");
    this.busy.add(threadId);
    try {
      const thread = this.host.lookup(threadId) ?? await this.opened(threadId);
      const used = await thread.configure(settings, authorize);
      if (settings.retry) {
        try { await this.retry(thread, authorize); }
        catch (error) {
          if (!settings.model && !settings.thinking) throw error;
          throw new CommandError(error instanceof CommandError ? error.code : "thread_unavailable", `The thread now uses ${used.model} with thinking level ${used.thinking}. ${message(error)}`);
        }
      }
      return used;
    } finally { this.busy.delete(threadId); }
  }

  private async opened(threadId: string): Promise<OwnedThread> {
    const thread = this.host.resume(threadId), deadline = Date.now() + OPEN_MS;
    while (!thread.ready) {
      if (thread.finished || !this.timer) throw new CommandError("thread_unavailable", `The thread could not be opened: ${this.catalog.find(threadId)?.lastFailure?.message ?? "it stopped"}`);
      if (Date.now() >= deadline) throw new CommandError("thread_busy", "The thread is still opening, or waits for an answer; nothing was changed");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return thread;
  }

  private async retry(thread: OwnedThread, authorize: () => void): Promise<void> {
    const id = randomUUID();
    let taken = false, sent: boolean;
    try { sent = await thread.retryTurn(id, authorize, () => { this.store.retrying(id, thread.id); taken = true; }); }
    catch (error) {
      if (!taken) throw error;
      this.held(thread.id, id); // The history decides what is reported.
      throw new CommandError("resource_unavailable", "The retry could not be confirmed. Wait for the thread's report before trying again");
    }
    if (!sent) {
      this.store.withdraw(id);
      throw new CommandError("thread_busy", "The turn was not retried: something else started in the thread");
    }
    this.held(thread.id, id);
  }

  /** The thread's latest reply, also while it is working. */
  async read(input: unknown): Promise<{ reply?: string; board?: string }> {
    const scope = threadRead(input), { threadId } = scope;
    this.assertThread(this.catalog.find(threadId), scope);
    const latest = (await this.history(threadId))?.latest;
    const current = this.catalog.find(threadId);
    this.assertThread(current, scope);
    return { ...(latest ? { reply: reportText(latest) } : {}),
      ...(current.threadBoard?.projectId === scope.projectId ? { board: current.threadBoard?.text } : {}) };
  }

  pendingRequests(): PendingProjectRequest[] {
    if (!this.timer) return [];
    return this.catalog.projectThreads().flatMap(({ id: threadId, projectId, membershipId, origin, managed }) => {
      if (!projectId || !(managed ?? origin === "coordinator") || this.stopping.has(threadId)) return [];
      return (this.host.lookup(threadId)?.projectInteractions() ?? []).map(({ request, runtimeId }) => ({
        threadId, projectId, membershipId: membershipId ?? threadId, runtimeId, requestId: request.id, kind: permissionPrompt(request) ? "permission" as const : "question" as const,
      }));
    });
  }

  /** For the hub only: `answer` is what the user answered in a frontend. Never resumes a thread. */
  async interaction(input: unknown, admission: () => void): Promise<PiDialogRequest | undefined> {
    const scope = projectInteraction(input), { threadId, runtimeId, requestId, answer } = scope;
    const current = () => {
      admission();
      if (!this.timer || this.stopping.has(threadId)) throw new CommandError("thread_busy", "The thread host is paused or the thread is stopping");
      const record = this.catalog.find(threadId);
      this.assertThread(record, scope);
      if (!(record.managed ?? record.origin === "coordinator")) throw new CommandError("thread_unavailable", "Unknown managed thread");
      const thread = this.host.lookup(threadId);
      const request = thread?.projectInteractions().find((item) => item.runtimeId === runtimeId && item.request.id === requestId)?.request;
      if (!thread || !request) throw new CommandError("interaction_resolved", "The original request is no longer waiting");
      return { thread, request };
    };
    const { thread, request } = current();
    if (scope.check) return;
    const admit = () => {
      if (current().thread !== thread) throw new CommandError("interaction_resolved", "The original thread was replaced");
    };
    if (scope.deny !== undefined) {
      if (!permissionPrompt(request)) throw new CommandError("permission_denied", "Only the user can close this request");
      await thread.denyProjectInteraction(requestId, runtimeId, scope.deny, admit);
      return;
    }
    if (!answer) return request;
    await thread.respondToProjectInteraction(requestId, runtimeId, answer, admit);
  }

  async stop(input: unknown, admission: () => void): Promise<ProjectThreadStopResult> {
    const scope = threadStop(input), { threadId } = scope;
    if (!this.timer || this.stopping.has(threadId)) throw new CommandError("thread_busy", "The thread host is paused or a stop is already in progress");
    this.stopping.add(threadId);
    try {
      return await this.host.stop(scope, () => {
        admission();
        if (!this.timer) throw new CommandError("thread_busy", "The thread host is closing");
        const record = this.catalog.find(threadId);
        this.assertThread(record, scope);
        if (!(record.managed ?? record.origin === "coordinator") || record.check || record.pinned) {
          throw new CommandError("thread_unavailable", "Independent, check and pinned threads cannot be stopped by the coordinator");
        }
        const checks = this.store.uncollectedChecks(threadId);
        return [...this.store.unfinished(threadId) ? ["project work that it has not finished or reported"] : [],
          ...checks ? [`${checks} requested check(s) that the hub has not collected yet; they still run, and their results wait until the thread is resumed`] : []];
      }, () => {
        const task = this.store.starting(threadId);
        this.store.interrupt(threadId);
        this.awaiting.delete(threadId);
        this.interim.delete(threadId);
        this.attempts.delete(threadId);
        const results = this.store.pending().filter((delivery) => delivery.threadId === threadId).length;
        return { interrupted: task ? ["its opening task, which it never received; start a new thread instead of messaging this one"] : [],
          warnings: results ? [`${results} check result(s) that it has not read are kept until the thread is resumed.`] : [] };
      });
    } finally {
      this.stopping.delete(threadId);
      this.wake();
    }
  }

  /** For clients: report now what the user did in this thread since its last report. */
  async summarize(input: unknown): Promise<SummaryReply> { return this.summaries.request(threadReport(input)); }

  managementChanged(threadId: string, managed: boolean, instructions: string): void {
    if (managed) {
      this.report(threadId, "completed", "The user assigned this thread to you. Inspect its board and latest reply with thread_read before continuing. Link it to the relevant project topic. Assignment grants no permissions." + (instructions ? "\nAssignment notes: " + instructions : ""));
    } else {
      this.store.interrupt(threadId);
      this.awaiting.delete(threadId);
      this.interim.delete(threadId);
      this.attempts.delete(threadId);
    }
  }

  assertCanMove(threadId: string): void {
    if (this.store.unfinished(threadId)) throw new CommandError("thread_busy", "The thread still has project work to take or answer; retry after it reports");
    if (this.host.lookup(threadId)?.busyForProjectMove) throw new CommandError("thread_busy", "The thread is working; retry when idle");
  }

  /** Repeating a request does nothing more. */
  requestCheck(request: CheckRequest): void { this.store.requestCheck(request); }
  reports(): ReturnType<ProjectThreadStore["reports"]> { return this.store.reports(); }
  acknowledge(input: unknown): void { this.store.acknowledge(reportAcknowledgement(input)); }

  /** A thread can now take messages. */
  wake(): void { if (this.timer) setImmediate(() => this.deliverPending()); }

  /** The thread's history contains the message. `stopped`: the user pressed Stop before a turn read it. */
  held(threadId: string, messageId: string, stopped = false): void {
    try {
      // Late acknowledgement of a delivery interrupted by thread_stop must not reopen it.
      if (!this.store.delivered(messageId)) return;
      this.awaiting.add(threadId);
      this.interim.delete(threadId);
      this.attempts.delete(threadId);
      if (stopped) this.report(threadId, "aborted", "The user stopped the thread before it answered.", [messageId]);
    } catch { /* Logged by the store. */ }
  }

  /** A run ended. Its report waits a moment, because a subagent's result may start a follow-up run. */
  settled(threadId: string): void {
    if (this.awaiting.has(threadId)) setTimeout(() => this.check(threadId), SETTLE_MS).unref();
  }

  /** The turn for the coordinator is over, and something else is running. */
  answered(threadId: string, reply: ProjectReply | undefined): void {
    if (!reply || !this.awaiting.has(threadId) || this.stopping.has(threadId)) return;
    try {
      this.finish(threadId, reply, this.store.unreported(threadId));
      if (!this.awaiting.has(threadId)) this.host.lookup(threadId)?.projectReported(reply);
    } catch { /* Logged by the store and retried on the next tick. */ }
  }

  private check(threadId: string): void {
    if (!this.timer || !this.awaiting.has(threadId) || this.stopping.has(threadId)) return;
    const thread = this.host.lookup(threadId);
    const turn = thread?.projectTurn();
    if (thread && !turn) return;
    if (!turn?.reply) { void this.exclusive(threadId, () => this.reportHistory(threadId)); return; }
    const { reply, runningCommands, quietMs } = turn;
    if (!runningCommands) { this.answered(threadId, reply); return; }
    if (quietMs < INTERIM_MS || this.interim.has(threadId)) return;
    try {
      // Without message IDs the deliveries stay open for the final report.
      this.report(threadId, reply.outcome, appendReportText(reply.text, `${runningCommands} background job(s) still running`));
      this.interim.add(threadId);
    } catch { /* Logged by the store and retried on the next tick. */ }
  }

  private finish(threadId: string, { outcome, text }: ProjectReply, messages: string[]): void {
    if (messages.length) this.report(threadId, outcome, text, messages);
    // Another message may have arrived while the history was read.
    if (!this.store.unreported(threadId).length) this.awaiting.delete(threadId);
    this.interim.delete(threadId);
  }

  /** Store a report from any source. `messages` are the coordinator messages it answers. A summary of the user's own
   * thread comes with the position it reaches. */
  report(threadId: string, outcome: ProjectThreadReport["outcome"], text: string, messages: string[] = [], summarized?: ReportPosition): void {
    const { projectId, origin, managed } = this.catalog.getMetadata(threadId);
    // A thread moved out of its project has nobody to report to; its messages are still finished.
    if (projectId && (summarized || (managed ?? origin === "coordinator"))) this.store.report({ ...this.newReport(projectId, threadId, outcome, text), ...(summarized ? { summary: true } : {}) }, messages, summarized);
    else this.store.finish(messages);
  }

  private newReport(projectId: string, threadId: string, outcome: ProjectThreadReport["outcome"], text: string): ProjectThreadReport {
    return { id: randomUUID(), projectId, threadId, outcome, text: reportText(text), time: new Date().toISOString() };
  }

  private tick(): void {
    for (const id of this.awaiting) this.check(id);
    this.deliverPending();
    void this.putAwayChecks();
  }

  /** A failure is not retried in this service run: the thread stays, and its worktree until the usual workspace cleanup. */
  private async putAwayChecks(): Promise<void> {
    for (const [threadId, retryAt] of this.checks) {
      if (this.busy.has(threadId) || Date.now() < retryAt || !this.timer) continue;
      this.busy.add(threadId);
      try {
        if (this.store.unfinished(threadId)) continue;
        if (await this.host.putAway(threadId)) this.checks.delete(threadId);
        else this.checks.set(threadId, Date.now() + REOPEN_MS);
      } catch (error) {
        // Another thread began to start or to switch workspaces meanwhile. Each try costs a helper process.
        if (error instanceof CommandError && error.code === "thread_busy") { this.checks.set(threadId, Date.now() + MAX_BACKOFF_MS); continue; }
        this.checks.delete(threadId);
        console.error(JSON.stringify({ type: "check_cleanup_failed", threadId, message: message(error) }));
      } finally { this.busy.delete(threadId); }
    }
  }

  private deliverPending(): void {
    let pending: Delivery[];
    try { pending = this.store.pending(); }
    catch { return; }
    const threads = new Map<string, Delivery[]>();
    for (const delivery of pending) threads.set(delivery.threadId, [...threads.get(delivery.threadId) ?? [], delivery]);
    for (const [threadId, deliveries] of threads) {
      if (Date.now() >= (this.attempts.get(threadId)?.retryAt ?? 0)) void this.exclusive(threadId, () => this.deliver(threadId, deliveries));
    }
  }

  /** One operation per thread, so its messages stay in order. */
  private async exclusive(threadId: string, run: () => Promise<void>): Promise<void> {
    if (this.busy.has(threadId) || this.stopping.has(threadId) || !this.timer) return;
    this.busy.add(threadId);
    try { await run(); }
    catch (error) {
      const attempt = this.attempt(threadId);
      attempt.failures++;
      // A refusal is usually brief, such as a workspace switch, so the next tick tries again.
      if (!(error instanceof CommandError)) attempt.retryAt = Date.now() + Math.min(MAX_BACKOFF_MS, TICK_MS * 2 ** Math.min(attempt.failures - 1, 10));
      if (attempt.failures === 1) console.error(JSON.stringify({ type: "thread_delivery_delayed", threadId, message: message(error) }));
    } finally { this.busy.delete(threadId); }
  }

  private attempt(threadId: string): Attempt {
    let attempt = this.attempts.get(threadId);
    if (!attempt) this.attempts.set(threadId, attempt = { launches: 0, launchAt: 0, failures: 0, retryAt: 0 });
    return attempt;
  }

  private async deliver(threadId: string, deliveries: Delivery[]): Promise<void> {
    for (const delivery of deliveries) {
      if (!this.canDeliver(delivery)) return;
      try {
        const thread = await this.thread(delivery);
        if (!this.canDeliver(delivery)) return;
        if (thread === "held") { this.held(threadId, delivery.id); continue; }
        if (thread === "stopped") continue; // A later message resumes the thread, which then takes this first.
        if (!thread?.ready) return; // It calls wake() when ready; a failed start is seen on a later tick.
        const { id } = delivery;
        const text = delivery.kind === "start" ? delivery.request.task : delivery.request.text;
        const startup = delivery.kind === "start" ? await this.startup(delivery) : undefined;
        const report = delivery.kind === "message" ? delivery.request.report : undefined;
        if (!this.canDeliver(delivery)) return;
        this.deliveryThread(delivery);
        const post: ProjectPost = { id, ...(report ? { from: "thread", ...report } : { from: "coordinator" }), text, time: new Date().toISOString() };
        if (await thread.deliverProjectMessage(post, startup)) this.held(threadId, id);
      } catch (error) {
        if (!(error instanceof Undeliverable)) throw error;
        if (!this.canDeliver(delivery)) return;
        const { projectId } = delivery.request;
        this.attempts.delete(threadId);
        // A check result and an older unscoped message have no coordinator to notify here.
        const text = `${delivery.kind === "start" && delivery.request.check ? "Nothing was run" : "Not delivered"}: ${error.message}`;
        this.store.fail(delivery.id, error.message, projectId ? this.newReport(projectId, threadId, "error", text) : undefined);
      }
    }
  }

  private canDeliver({ threadId, id }: Delivery): boolean {
    return !this.stopping.has(threadId) && this.store.isPending(id);
  }

  /** The live thread for a delivery, created or resumed when needed; "held" if a stopped one already has it,
   * "stopped" if it is the result of a check and the coordinator stopped the thread, undefined while a failed launch waits for its next try. */
  private async thread(delivery: Delivery): Promise<OwnedThread | "held" | "stopped" | undefined> {
    const { threadId } = delivery;
    if (!this.catalog.find(threadId) && delivery.kind === "start") {
      const { projectId, repo, name, check } = delivery.request;
      const directory = await this.projects.directory(projectId, repo, threadId, check?.ref, name).catch((error: unknown) => {
        throw error instanceof CommandError ? new Undeliverable(error.message) : error;
      });
      await this.host.admit(async () => {
        await this.projects.requireRepo(projectId, repo, check?.ref).catch((error: unknown) => {
          throw error instanceof CommandError ? new Undeliverable(error.message) : error;
        });
        if (!this.canDeliver(delivery)) return;
        await this.catalog.create(directory, undefined, undefined, { id: threadId, projectId, name, origin: "coordinator", ...(check ? { check: true } : {}) });
        if (check) this.checks.set(threadId, 0);
      });
    }
    if (!this.canDeliver(delivery)) return;
    const record = this.deliveryThread(delivery);
    const live = this.host.lookup(threadId);
    if (live) return live;
    if (record.stoppedByCoordinator && delivery.kind === "message" && delivery.request.report) return "stopped";
    const history = await this.history(threadId);
    if (!this.canDeliver(delivery)) return;
    this.deliveryThread(delivery);
    if (!history) throw new Undeliverable("The thread's history file is missing");
    if (history.held.has(delivery.id)) return "held";
    const attempt = this.attempt(threadId);
    if (attempt.launches >= MAX_LAUNCHES) throw new Undeliverable(`The thread could not be opened: ${record.lastFailure?.message ?? "it stopped before taking the message"}`);
    if (Date.now() < attempt.launchAt) return;
    const thread = this.host.resume(threadId);
    attempt.launchAt = Date.now() + TICK_MS * 2 ** attempt.launches++;
    return thread;
  }

  private async startup({ request }: Delivery & { kind: "start" }): Promise<ProjectThreadStartup> {
    const { projectId, repo, check } = request;
    const { merge, review } = await this.projects.read(projectId).catch((error: unknown) => {
      throw error instanceof CommandError ? new Undeliverable(error.message) : error;
    });
    // A check's edits are never integrated, whatever the project allows.
    return { "access.set": { mode: "edit" }, "integration.set": { mode: check ? "ask" : merge }, "review.set": { mode: check ? "off" : review },
      ...(check && repo ? { "workspace.checkout": { repo, ...check } } : {}),
      ...(request.model ? { "model.set": request.model } : {}),
      ...(request.thinking ? { "thinking.set": { level: request.thinking } } : {}) } as ProjectThreadStartup;
  }

  private deliveryThread({ threadId, kind, request }: Delivery): CatalogThread {
    const record = this.catalog.find(threadId);
    try {
      if (kind === "start") this.assertThread(record, { projectId: request.projectId, membershipId: threadId });
      else if (request.report) this.assertThread(record);
      else {
        if (!request.projectId || !request.membershipId) throw new Undeliverable("The message has no project membership");
        this.assertThread(record, request);
        if (!(record.managed ?? record.origin === "coordinator")) throw new Undeliverable("This thread is independent");
      }
    } catch (error) { throw new Undeliverable(message(error)); }
    return record;
  }

  /** Only a check result may go to a thread without verifying its project membership. */
  private assertThread(record: CatalogThread | undefined, scope?: Pick<ProjectThreadScope, "projectId" | "membershipId">): asserts record is CatalogThread {
    if (!record || record.deleted || record.parentThreadId || record.role) throw new CommandError("thread_unavailable", "Unknown project thread on this host");
    if (scope && (scope.projectId !== record.projectId || scope.membershipId !== (record.membershipId ?? record.id))) {
      throw new CommandError("resource_conflict", "The thread is no longer in this project membership");
    }
    if (record.archived) throw new CommandError("thread_unavailable", "The thread is archived; unarchive it first");
  }

  /** Undefined when the thread was deleted or its file is gone. */
  private async history(threadId: string, recover?: readonly string[]): Promise<Awaited<ReturnType<ThreadCatalog["projectMessages"]>> | undefined> {
    try { return await this.catalog.projectMessages(threadId, recover); }
    catch (error) {
      if (object(error) && error.code === "ENOENT") return;
      throw error;
    }
  }

  /** A thread that stopped during its turn cannot settle, so its history decides the report. */
  private async reportHistory(threadId: string): Promise<void> {
    const messages = this.store.unreported(threadId);
    const history = await this.history(threadId, messages), reply = history?.reply;
    const problem = !history ? "The thread was deleted before its result was reported."
      : !reply?.finished ? "The thread stopped before this turn finished."
      // A check has no other work, so a later reply belongs to its result and can contradict this one.
      : this.catalog.find(threadId)?.check && history.latest !== reply.text ? "The check went on after this reply, so this is not its final result." : "";
    if (this.stopping.has(threadId)) return;
    const remaining = new Set(this.store.unreported(threadId));
    this.finish(threadId, { outcome: problem ? "aborted" : "completed", text: [reply?.text, problem].filter(Boolean).join("\n\n") }, messages.filter((id) => remaining.has(id)));
  }
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
