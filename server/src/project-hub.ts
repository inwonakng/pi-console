import type { ProjectPost } from "../../pi/extensions/shared/team.mjs";
import type { PiDialogRequest } from "./pi-records.js";
import type { HostSummaries, OwnedThread } from "./host-owner.js";
import { HostLinks, type KnownHost, type Peer } from "./host-links.js";
import { HubStore, type HubRequest, type HubPendingRequest, type HubReport, type WaitingStart } from "./hub-store.js";
import { validProjectId, type ProjectDefinition } from "./project-definition.js";
import { ProjectDelivery } from "./project-delivery.js";
import { MAX_REQUEST } from "./local-protocol.js";
import { object } from "./pi-records.js";
import type { Project, ProjectStore } from "./project-store.js";
import type { CatalogThread, ThreadCatalog } from "./thread-catalog.js";
import { CommandError, type CommandErrorCode } from "./thread-commands.js";
import { threadBranches, type ThreadBranch } from "./project-thread-branches.js";
import type { ProjectThreadHost } from "./project-thread-host.js";
import { checkTarget, pendingProjectRequests, projectMirror, type PendingProjectRequest, type ProjectRequestResponse, threadCancel, threadConfigure, threadMessage, threadReports, threadStart, threadStopTarget, type CheckRequest, type ProjectThreadReport, type ProjectThreadScope, type ProjectThreadStopResult } from "./project-thread-requests.js";

const TICK_MS = 5000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const RETRY_MS = 30_000;
const MAX_THREADS = 5000;
/** Answers that no retry can change. Everything else a host answers is worth trying again. */
const FINAL = new Set(["invalid_command", "command_conflict", "unsupported_command", "thread_unavailable", "resource_unavailable", "resource_conflict", "resource_limit"]);
/** The thread did not take an answer. */
const REFUSED = new Set(["interaction_resolved", "permission_denied", "stale_runtime", "thread_busy"]);
const RETRY = new Set(["storage_pressure", "queue_limit", "service_error", "thread_busy", "command_limit"]);

type Host = {
  hostId: string;
  projectThreads: ProjectThreadHost;
  lookup: (id: string) => OwnedThread | undefined;
  /** Creates, unarchives or resumes it as needed. */
  openCoordinator: (projectId: string) => Promise<{ threadId: string }>;
  summaries: () => Pick<HostSummaries, "threads">;
  /** False while another host may have become the hub. */
  confirmed: () => boolean;
};
type ProjectThreadRow = { threadId: string; projectId: string; membershipId?: string; name?: string; status: string; managed?: boolean; origin?: "user" | "coordinator"; check?: true; archived?: true; pinned?: true; scheduled?: boolean; reviewMode?: ProjectDefinition["review"]; branches?: ThreadBranch[] };
export type ProjectThread = {
  threadId: string; name: string; hostId: string; hostAlias: string;
  /** The thread's activity status, or `Waiting for host`, `Starting` or `Failed to start`. */
  status: string;
  origin?: "user" | "coordinator";
  managed?: boolean;
  /** It runs one check for another thread, which gets the result. */
  check?: true;
  /** The thread that asked, while the check waits for its host. */
  requestedBy?: string;
  archived?: true;
  pinned?: true;
  /** Whether a schedule will wake it. Missing if its host does not say. */
  scheduled?: boolean;
  /** The source thread's own review setting, as reported by its host. */
  reviewMode?: ProjectDefinition["review"];
  /** What it published, as its host last recorded it. A commit that `project_merge` landed is `merged`. */
  branches?: ThreadBranch[];
  /** Its host is not connected; the status is the last one seen. */
  offline?: true;
  error?: string;
};
type ListedThread = ProjectThread & Pick<ProjectThreadScope, "membershipId">;
export type ProjectThreadDetails = ProjectThread & { reports: Pick<ProjectThreadReport, "outcome" | "summary" | "text" | "time">[]; board?: string; reply?: string; replyError?: string };
export type StartRequest = { topicId?: number; name: string; repo: string | null; task: string; host?: string; model?: { provider: string; modelId: string }; thinking?: string };
export type HubProjectFields = {
  board?: ReturnType<HubStore["board"]["summary"]>;
  starts?: Omit<WaitingStart, "projectId">[];
  /** Hosts that cannot take this project's files or threads, although they are connected. */
  hostErrors?: { hostId: string; hostAlias: string; error: string }[];
};
/** What one connection has confirmed. Forgotten with it, so a reconnect checks again. */
type Exchange = {
  running: boolean; again: boolean; collected?: true; pendingCollected?: true;
  mirrored: Map<string, string>;
  /** Copies the host did not take, by project. Tried again after `retryAt`, or when the project changes. */
  refused: Map<string, { revision: string; error: string; retryAt: number }>;
  /** Requests the host could not store for now, by membership or check recipient. */
  delayed: Map<string, { projectId: string; error: string; retryAt: number }>;
};

/** The hub's work: keeps mirrors current, sends starts and messages, and brings reports to coordinators.
 * The hub's own host is served through the same exchange, in process. */
export class ProjectHub {
  private readonly links: HostLinks;
  private readonly local: Peer;
  private readonly exchanges = new WeakMap<Peer, Exchange>();
  private readonly rows = new Map<string, ProjectThreadRow[]>();
  private readonly savedRows = new Map<string, string>();
  private readonly delivering = new Set<string>();
  private readonly stopping = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private readonly launches = new Map<string, { count: number; retryAt: number }>();
  private readonly delivery: ProjectDelivery;
  private timer?: NodeJS.Timeout;
  private tickError?: string;

  constructor(private readonly store: HubStore, private readonly projects: ProjectStore, private readonly catalog: ThreadCatalog, private readonly host: Host) {
    this.delivery = new ProjectDelivery(store.deliveries, projects, catalog.root, {
      threads: (projectId) => this.list(projectId),
      result: (projectId, threadId) => this.store.threadResult(projectId, threadId),
      host: (name) => this.chooseHost(name),
      verify: (start, { hostId, alias }, topicId) => {
        const { threadId, projectId } = start;
        this.store.enqueue({ id: threadId, threadId, projectId, hostId, hostAlias: alias, kind: "start", request: threadStart(start) }, ["verify", threadId], topicId);
        this.changed();
      },
      assertActive: () => { if (!this.timer || !host.confirmed()) throw new CommandError("thread_busy", "The hub is paused"); },
      stop: (projectId, threadId) => this.stop(projectId, { threadId }),
    });
    this.links = new HostLinks(catalog.root, host.hostId, {
      needed: () => projects.any,
      connected: (peer) => this.sync(peer),
      // Other threads on the host stream too; only this hub's threads matter here.
      summaries: (peer, value) => { if (this.updateRows(peer.hostId, value)) this.sync(peer); },
    });
    const hosts = () => this.links.hosts();
    this.local = { hostId: host.hostId, canStopProjectThread: true, canRouteProjectRequests: true, get alias() { return hosts()[0]!.alias; }, request: (method, payload) => this.localRequest(method, payload), fail: (error) => this.reportHost(this.local, error.message) };
  }

  open(): void {
    try {
      for (const [hostId, saved] of this.store.loadThreads()) {
        this.savedRows.set(hostId, saved);
        this.rows.set(hostId, JSON.parse(saved) as ProjectThreadRow[]);
      }
    } catch { /* Logged by the store; the rows return when hosts connect. */ }
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
    void this.tick();
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.links.close();
  }

  /** After close(): nothing changes the stored requests and reports any more. */
  async idle(): Promise<void> { while (this.running.size) await Promise.all(this.running); }

  /** Never rejects: an unhandled rejection would end the service and every thread in it. */
  private async tick(): Promise<void> {
    try {
      await this.projects.refresh(); // Notices hand edits.
      if (!this.timer) return;
      this.updateRows(this.host.hostId, this.host.summaries());
      this.changed();
      this.saveRows();
      this.tickError = undefined;
    } catch (error) {
      if (message(error) !== this.tickError) console.error(JSON.stringify({ type: "project_hub_error", message: message(error) }));
      this.tickError = message(error);
    }
  }

  private saveRows(): void {
    try {
      for (const [hostId, rows] of this.rows) {
        const projectThreads = JSON.stringify(rows);
        if (projectThreads === this.savedRows.get(hostId)) continue; // This host's own rows serve the next hub.
        this.store.saveThreads(hostId, projectThreads);
        this.savedRows.set(hostId, projectThreads);
      }
    } catch { /* Logged by the store and retried on the next tick. */ }
  }

  /** Projects or requests changed: bring every reachable host and coordinator up to date. */
  changed(): void {
    if (!this.timer) return;
    this.links.refresh();
    try { this.store.failProjects((projectId) => !this.projects.exists(projectId)); }
    catch { /* Logged by the store and retried on the next tick. */ }
    for (const peer of [this.local, ...this.links.peers()]) this.sync(peer);
    this.deliverReports();
  }

  pendingHeld(id: string): void {
    try { this.store.pendingHeld(id); } catch { /* Storage failures are logged; the session can deduplicate a retry. */ }
  }

  /** A coordinator can take messages now. */
  wake(): void { if (this.timer) setImmediate(() => this.deliverReports()); }

  /** A coordinator's history contains the report. */
  held(reportId: string): void {
    try { this.store.delivered(reportId); }
    catch { /* Logged by the store. The next delivery finds the report in the history. */ }
  }

  /** Where threads can run, by the names a start accepts. */
  hosts(): { hostId: string; alias: string }[] {
    this.links.refresh();
    return this.links.hosts().flatMap(({ hostId, alias, enabled }) => enabled ? [{ hostId, alias }] : []);
  }

  projectFields(projectId: string): HubProjectFields {
    let starts: WaitingStart[], board: HubProjectFields["board"];
    try {
      starts = this.store.starts().filter((start) => start.projectId === projectId);
      board = this.store.board.summary(projectId);
    } catch { return {}; }
    const hosts = this.links.hosts();
    const hostErrors = hosts.flatMap(({ hostId, alias, refused }) => {
      const exchange = this.exchangeFor(hostId);
      const error = refused && starts.some((start) => start.hostId === hostId && !start.error) ? refused
        : exchange?.refused.get(projectId)?.error ?? [...exchange?.delayed.values() ?? []].find((delay) => delay.projectId === projectId)?.error;
      return error ? [{ hostId, hostAlias: alias, error }] : [];
    });
    return { board, ...(starts.length ? { starts: starts.map(({ projectId: _, ...start }) => ({ ...start, hostAlias: alias(hosts, start) })) } : {}),
      ...(hostErrors.length ? { hostErrors } : {}) };
  }

  // Requests. `id` identifies the caller's request, so repeating it does nothing more.

  async start(projectId: string, threadId: string, { name, repo, task, host, model, thinking, topicId }: StartRequest): Promise<{ threadId: string; hostId: string; hostAlias: string }> {
    const input: unknown[] = ["start", projectId, name, repo, task, host ?? null, model ?? null, thinking ?? null];
    if (topicId !== undefined) input.push(topicId);
    const request = threadStart({ threadId, projectId, name, repo, task, ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) });
    if (!this.store.known(threadId, input)) {
      const { repos } = await this.projects.requireActive(projectId);
      if (repo !== null) {
        const match = repos.find(entry => entry.url === repo || entry.name.toLowerCase() === repo.toLowerCase());
        if (!match) throw new CommandError("resource_unavailable", "The repository is not part of this project");
        request.repo = match.url;
      }
      if (!this.timer) throw new CommandError("thread_busy", "The hub is paused");
      const target = this.chooseHost(host);
      if (!this.store.known(threadId, input)) {
        this.store.enqueue({ id: threadId, threadId, projectId, hostId: target.hostId, hostAlias: target.alias, kind: "start", request }, input, topicId);
        this.changed();
      }
    }
    const { hostId, hostAlias } = this.store.start(threadId)!;
    return { threadId, hostId, hostAlias };
  }

  async message(projectId: string, messageId: string, { threadId, text }: { threadId: string; text: string }): Promise<{ messageId: string }> {
    const input = ["message", projectId, threadId, text];
    if (!this.store.known(messageId, input)) {
      const target = this.thread(projectId, threadId);
      const request = threadMessage({ messageId, threadId, projectId, membershipId: target.membershipId, text });
      await this.projects.requireActive(projectId);
      if (!this.timer) throw new CommandError("thread_busy", "The hub is paused");
      if (!this.store.known(messageId, input)) {
        this.links.refresh();
        const thread = this.currentThread(projectId, target);
        if (this.stopping.has(threadId)) throw new CommandError("thread_busy", "The thread is being stopped; message it after the stop finishes");
        if (!thread.managed) throw new CommandError("thread_unavailable", "Independent thread: ask the user to assign it first");
        if (thread.check) throw new CommandError("thread_unavailable", "This thread only runs a check, so it takes no messages; message the thread whose work it checks");
        if (thread.archived) throw new CommandError("thread_unavailable", "The thread is archived; unarchive it first");
        const unavailable = this.links.unavailable(thread);
        if (unavailable) throw new CommandError("resource_unavailable", unavailable);
        this.store.enqueue({ id: messageId, threadId, projectId, hostId: thread.hostId, hostAlias: thread.hostAlias, kind: "message", request }, input);
        this.changed();
      }
    }
    return { messageId };
  }

  /** Asked of the thread's host directly: a change that waits for a busy thread or an offline host could hit another turn. */
  async configure(projectId: string, params: Record<string, unknown>): Promise<unknown> {
    const target = this.thread(projectId, String(params.threadId));
    const request = threadConfigure({ ...params, projectId, membershipId: target.membershipId });
    await this.projects.requireActive(projectId);
    if (!this.timer) throw new CommandError("thread_busy", "The hub is paused");
    this.links.refresh();
    const thread = this.currentThread(projectId, target);
    if (this.stopping.has(thread.threadId)) throw new CommandError("thread_busy", "The thread is being stopped; configure it after the stop finishes");
    if (!thread.managed || thread.check) throw new CommandError("thread_unavailable", "Only managed threads can be configured, and no checks");
    if (["Waiting for host", "Starting", "Failed to start"].includes(thread.status)) throw new CommandError("thread_unavailable", "The thread has not started");
    const unavailable = this.links.unavailable(thread), peer = this.peer(thread.hostId);
    if (unavailable || !peer) throw new CommandError("resource_unavailable", unavailable ?? `${thread.hostAlias} is offline; nothing was changed`);
    if (this.store.queued(thread.hostId).some(({ threadId }) => threadId === thread.threadId)) throw new CommandError("thread_busy", "The thread has not taken its last message yet");
    try { return await peer.request("project.thread.configure", request); }
    catch (error) {
      if (errorCode(error) === "unsupported_command") throw new CommandError("unsupported_command", `${thread.hostAlias} runs a version of ubipi without this request; update it and restart its service`);
      if (answered(error)) throw new Error(hostError(error));
      throw new CommandError("resource_unavailable", `${thread.hostAlias} did not confirm the request (${message(error)}). Read the thread before trying again`);
    }
  }

  /** For `project_merge`. Closing the hub waits for it. */
  merge(projectId: string, params: Record<string, unknown>, signal: AbortSignal, coordinatorRequiresReview: () => boolean): Promise<unknown> {
    const work = this.delivery.request(projectId, params, signal, coordinatorRequiresReview);
    const done = work.then(() => undefined, () => undefined).finally(() => { this.running.delete(done); });
    this.running.add(done);
    return work;
  }

  boardContext(projectId: string) { return this.store.board.context(projectId); }

  boardView(projectId: string, messages: boolean) {
    return { topics: this.store.board.list(projectId), threads: this.list(projectId),
      ...(messages ? { messages: this.store.board.messages(projectId) } : {}) };
  }

  boardRequest(projectId: string, params: Record<string, unknown>) {
    if (params.action === "list") {
      const threads = new Map(this.list(projectId).map(t => [t.threadId, t]));
      return this.store.board.list(projectId).sort((a, b) => Number(b.status === "needs input") - Number(a.status === "needs input")
        || b.updated.localeCompare(a.updated)).map(({ id, title, status, next, decisions, threadIds }) => ({
        id, title, status, next: next?.slice(0, 200), question: status === "needs input" ? decisions.at(-1)?.question.slice(0, 200) : undefined,
        threads: threadIds.map(threadId => {
          const thread = threads.get(threadId);
          return { threadId, status: thread?.offline ? "Offline" : thread?.status ?? "Unavailable" };
        }),
      }));
    }
    if (params.action === "read") {
      const topic = this.store.board.list(projectId).find(t => t.id === params.topicId);
      if (!topic) throw new CommandError("invalid_command", "Unknown project topic");
      return { ...topic, threads: this.list(projectId).filter(t => topic.threadIds.includes(t.threadId)) };
    }
    if (params.action === "link") this.thread(projectId, String(params.threadId));
    return this.store.board.change(projectId, params);
  }

  list(projectId: string): ProjectThread[] {
    return this.memberships(projectId).map(({ membershipId: _, ...thread }) => thread);
  }

  private memberships(projectId: string): ListedThread[] {
    const hosts = this.links.hosts();
    this.updateRows(this.host.hostId, this.host.summaries());
    const listed = [...this.rows].flatMap(([hostId, rows]) => rows.filter((row) => row.projectId === projectId).map((row) => this.listed(hosts, hostId, row)));
    const pending = (starts: WaitingStart[], status: string) => starts.filter(({ projectId: original, hostId, threadId }) =>
      original === projectId && !this.rows.get(hostId)?.some((row) => row.threadId === threadId))
      .map(({ projectId: _, ...start }): ListedThread => ({ ...start, membershipId: start.threadId, hostAlias: alias(hosts, start), managed: true, origin: "coordinator", status: start.error ? "Failed to start" : status }));
    return [...this.store.deliveries.mark(projectId, listed), ...pending(this.store.starting(), "Starting"), ...pending(this.store.starts(), "Waiting for host")];
  }

  private listed(hosts: KnownHost[], hostId: string, { threadId, membershipId, name, status, origin, managed, check, archived, pinned, scheduled, reviewMode, branches }: ProjectThreadRow): ListedThread {
    const host = hosts.find((host) => host.hostId === hostId);
    // A host removed from Hosts keeps the name it had when the thread was started.
    return { threadId, membershipId: membershipId ?? threadId, name: name ?? "Unnamed thread", hostId, hostAlias: host?.alias ?? this.store.start(threadId)?.hostAlias ?? hostId, status,
      managed: managed ?? origin === "coordinator", ...(origin ? { origin } : {}), ...(check ? { check } : {}), ...(archived ? { archived } : {}), ...(pinned ? { pinned } : {}), ...(scheduled === undefined ? {} : { scheduled }), ...(reviewMode ? { reviewMode } : {}), ...(branches ? { branches } : {}), ...(host?.connected ? {} : { offline: true }) };
  }

  async read(projectId: string, threadId: string): Promise<ProjectThreadDetails> {
    const { membershipId, ...thread } = this.thread(projectId, threadId);
    const reports = this.store.threadReports(projectId, threadId).map(({ outcome, summary, text, time }) => ({ outcome, ...(summary ? { summary } : {}), text, time }));
    const peer = this.peer(thread.hostId);
    if (!peer || ["Waiting for host", "Starting", "Failed to start"].includes(thread.status)) return { ...thread, reports };
    let reply: Pick<ProjectThreadDetails, "board" | "reply" | "replyError">;
    try {
      const result = await peer.request("project.thread.read", { threadId, projectId, membershipId });
      reply = object(result) && typeof result.reply === "string" ? { reply: result.reply } : {};
      if (object(result) && typeof result.board === "string") reply.board = result.board;
    } catch (error) { reply = { replyError: message(error) }; }
    this.currentThread(projectId, { ...thread, membershipId });
    return { ...thread, reports, ...reply };
  }

  async stop(projectId: string, input: unknown): Promise<ProjectThreadStopResult> {
    const { threadId, force } = threadStopTarget(input);
    await this.projects.requireActive(projectId);
    if (!this.timer || !this.host.confirmed()) throw new CommandError("thread_busy", "The hub cannot manage threads right now");
    this.links.refresh();
    const thread = this.thread(projectId, threadId);
    // A live thread can have the status "Starting" too, and can be stopped.
    if (!this.rows.get(thread.hostId)?.some((row) => row.threadId === threadId)) {
      if (thread.status === "Starting") throw new CommandError("thread_busy", `${thread.hostAlias} is still creating this thread; retry in a moment`);
      if (["Waiting for host", "Failed to start"].includes(thread.status)) throw new CommandError("thread_unavailable", "This thread has not started; use thread_cancel");
    }
    if (!thread.managed || thread.check || thread.archived) {
      throw new CommandError("thread_unavailable", "Only this project's unarchived managed threads can be stopped");
    }
    const { hostId, hostAlias, membershipId } = thread;
    const unavailable = this.links.unavailable(thread);
    if (unavailable) throw new CommandError("resource_unavailable", unavailable);
    const refused = this.links.hosts().find((host) => host.hostId === hostId)?.refused;
    if (refused) throw new CommandError("unsupported_command", `${hostAlias}: ${refused}`);
    const peer = this.peer(hostId);
    if (!peer) throw new CommandError("resource_unavailable", `${hostAlias} is offline; the stop was not queued`);
    if (!peer.canStopProjectThread) throw new CommandError("unsupported_command", `${hostAlias} does not support thread_stop; update ubipi there and restart it`);
    if (this.stopping.has(threadId)) throw new CommandError("thread_busy", "A stop is already in progress");
    const messages = this.store.queued(hostId).filter((item) => item.threadId === threadId && item.kind === "message");
    const queued = messages.flatMap((item) => item.kind === "message" && !item.request.report && item.request.projectId === projectId && item.request.membershipId === membershipId ? [item.id] : []);
    const checks = this.openChecks(threadId);
    const unreadResult = messages.some((item) => item.kind === "message" && item.request.report);
    if (force !== true) {
      if (queued.length) throw new CommandError("thread_busy", "The hub still has messages to send to this thread. Use force: true to interrupt them.");
      const waiting = [...checks, ...(unreadResult ? ["a check result that the thread has not received"] : [])];
      if (waiting.length) throw new CommandError("thread_busy", `Cannot stop: the thread waits for ${waiting.join("; ")}. With force: true, results are kept until the thread is resumed.`);
    }
    this.stopping.add(threadId);
    try {
      let result: ProjectThreadStopResult;
      try {
        result = await peer.request("project.thread.stop", { threadId, projectId, membershipId, ...(force === undefined ? {} : { force }) }) as ProjectThreadStopResult;
      } catch (error) {
        if (answered(error)) throw error;
        throw new CommandError("resource_unavailable", `Stop not confirmed by ${hostAlias}: ${message(error)}. Check the thread before retrying.`);
      }
      if (queued.length) {
        const cancelled = this.store.interruptMessages(queued);
        if (cancelled) result.interrupted.push(`${cancelled} queued project message(s) at the hub`);
      }
      if (force === true) {
        for (const check of new Set([...checks, ...this.openChecks(threadId)])) {
          result.warnings.push(`The thread was waiting for ${check}. The check is not cancelled; its result is kept without resuming the thread.`);
        }
        if (unreadResult || this.store.queued(hostId).some((item) => item.threadId === threadId && item.kind === "message" && item.request.report)) {
          result.warnings.push("A check result that the thread has not received is kept until the thread is resumed.");
        }
      }
      return result;
    } finally { this.stopping.delete(threadId); }
  }

  /** A check is over once it reported. Its thread is archived then, which also covers reports that were pruned. */
  private openChecks(requester: string): string[] {
    return this.store.openChecks(requester).filter(({ threadId, hostId, started }) => {
      const rows = this.rows.get(hostId), row = rows?.find((row) => row.threadId === threadId);
      return !started || !rows || (row ? !row.archived : rows.length === MAX_THREADS);
    }).map(({ threadId, name, hostAlias }) => `${JSON.stringify(name)} (${threadId}) on ${hostAlias}`);
  }

  /** Cancel a waiting start or dismiss a failed one. */
  cancel(input: unknown, byUser: boolean): void {
    const { projectId, threadId } = threadCancel(input);
    this.links.refresh(); // The user may have just removed the host.
    this.store.cancel(projectId, threadId, byUser, (host) => !!this.links.unavailable(host));
    for (const peer of [this.local, ...this.links.peers()]) this.exchanges.get(peer)?.delayed.delete(projectLane(projectId, threadId));
    this.deliverReports();
  }

  /** A thread of this project, wherever it is. Threads of other projects are as unknown as missing ones. */
  private thread(projectId: string, threadId: string): ListedThread {
    const listed = this.memberships(projectId).find((thread) => thread.threadId === threadId);
    if (listed) return listed;
    const start = this.store.start(threadId);
    // The host went away before its list of threads was saved.
    if (start?.projectId === projectId && start.state === "started" && !this.peer(start.hostId) && !this.rows.has(start.hostId)) {
      return { threadId, membershipId: threadId, name: start.name, hostId: start.hostId, hostAlias: start.hostAlias, status: "Unknown", managed: true, origin: "coordinator", offline: true };
    }
    throw new CommandError("resource_unavailable", "Unknown thread in this project");
  }

  private currentThread(projectId: string, target: ListedThread): ListedThread {
    const thread = this.thread(projectId, target.threadId);
    if (thread.membershipId !== target.membershipId || thread.hostId !== target.hostId) throw new CommandError("resource_conflict", "The thread is no longer in this project membership");
    return thread;
  }

  /** Where a check that a thread on `from` asks for would run. */
  checkHost(repos: Project["repos"], check: Pick<CheckRequest["check"], "repo" | "host">, from: string): { hostId: string; alias: string } {
    return checkTarget(repos, check, from, (host) => this.chooseHost(host));
  }

  /** Unspecified thread starts run on the hub. Only explicit selections match aliases. */
  private chooseHost(host?: string): { hostId: string; alias: string } {
    this.links.refresh();
    const wanted = host ?? this.host.hostId;
    const matches = this.links.hosts().filter(({ hostId, alias }) => hostId === wanted || alias === host);
    const label = host === undefined ? "The hub" : `The host ${JSON.stringify(host)}`;
    const enabled = matches.filter((host) => host.enabled);
    if (!matches.length) throw new CommandError("resource_unavailable", `${label} is not a member of the network`);
    if (!enabled.length) throw new CommandError("resource_unavailable", `${label} is disabled in Hosts`);
    const { hostId, alias, refused } = enabled[0]!;
    if (refused) throw new CommandError("unsupported_command", `${alias}: ${refused}`);
    return { hostId, alias };
  }

  // Exchange with one host.

  async inspectPending(projectId: string, { threadId, requestId }: { threadId: string; requestId?: string }): Promise<unknown> {
    const target = this.pendingTarget(projectId, threadId);
    const peer = this.pendingPeer(target);
    const pending = pendingProjectRequests(await peer.request("project.thread.pending", {}));
    this.currentThread(projectId, target);
    return { thread: target.name, host: target.hostAlias, requests: pending
      .filter((item) => item.projectId === projectId && item.threadId === threadId && item.membershipId === target.membershipId
        && (!requestId || item.requestId === requestId))
      .map(({ requestId, kind }) => ({ requestId, kind })) };
  }

  async preparePending(projectId: string, { threadId, requestId }: { threadId: string; requestId?: string }): Promise<{
    name: string; host: string; kind: PendingProjectRequest["kind"]; request: PiDialogRequest; deny: (reason: string) => Promise<void>; read: () => Promise<unknown>; respond: (answer: ProjectRequestResponse, admission: () => void) => Promise<void>;
  }> {
    if (!requestId) throw new CommandError("invalid_command", "Name the exact request ID");
    const target = this.pendingTarget(projectId, threadId);
    const live = pendingProjectRequests(await this.pendingPeer(target).request("project.thread.pending", {}));
    const item = live.find((item) => item.projectId === projectId && item.threadId === threadId
      && item.membershipId === target.membershipId && item.requestId === requestId);
    if (!item) throw new CommandError("interaction_resolved", "The original request is no longer waiting");
    const { kind, ...scope } = item;
    const send = async (decision: { answer: ProjectRequestResponse } | { check: true } | { deny: string } | {}, admission?: () => void): Promise<unknown> => {
      await this.projects.requireActive(projectId);
      this.currentThread(projectId, target);
      admission?.();
      try { return await this.pendingPeer(target).request("project.thread.interaction", { ...scope, ...decision }); }
      catch (error) {
        // A remote refusal is certain, unlike a lost connection, but arrives without its class.
        const code = errorCode(error);
        throw FINAL.has(code) || REFUSED.has(code) ? new CommandError(code as CommandErrorCode, message(error)) : error;
      }
    };
    const request = await send({}) as PiDialogRequest;
    if (!request || request.id !== requestId || typeof request.title !== "string") {
      throw new CommandError("interaction_resolved", "The original request changed");
    }
    return { name: target.name, host: target.hostAlias, kind, request, deny: async (reason) => { await send({ deny: target.check ? CHECK_DENIAL : reason }); }, read: () => send({ check: true }), respond: async (answer, admission) => { await send({ answer }, admission); } };
  }

  private pendingTarget(projectId: string, threadId: string): ListedThread {
    const target = this.thread(projectId, threadId);
    if (!target.managed || target.archived) throw new CommandError("thread_unavailable", "Unknown managed thread");
    return target;
  }

  private pendingPeer(target: ListedThread): Peer {
    if (!this.timer || !this.host.confirmed() || this.stopping.has(target.threadId)) throw new CommandError("thread_busy", "The hub is paused or the thread is stopping");
    const peer = this.peer(target.hostId);
    if (!peer) throw new CommandError("resource_unavailable", "The thread's host is disconnected; the user can answer in its own conversation");
    if (!peer.canRouteProjectRequests) throw new CommandError("unsupported_command", "The thread host does not support request routing");
    return peer;
  }

  private async collectPending(peer: Peer, state: Exchange): Promise<void> {
    if (!peer.canRouteProjectRequests) return;
    const pending = pendingProjectRequests(await peer.request("project.thread.pending", {}));
    if (!this.timer || !this.host.confirmed() || this.peer(peer.hostId) !== peer) return;
    this.store.receivePending(peer.hostId, pending);
    state.pendingCollected = true;
    this.deliverReports();
  }

  private peer(hostId: string): Peer | undefined { return hostId === this.host.hostId ? this.local : this.links.peers().find((peer) => peer.hostId === hostId); }

  private exchangeFor(hostId: string | undefined): Exchange | undefined {
    const peer = hostId && this.peer(hostId);
    return peer ? this.exchanges.get(peer) : undefined;
  }

  private localRequest(method: string, payload: unknown): Promise<unknown> {
    const { projectThreads } = this.host;
    const admission = () => { if (!this.timer) throw new Error("The hub is closing"); };
    return Promise.resolve().then((): unknown => {
      switch (method) {
        case "project.thread.start": return projectThreads.start(payload, admission);
        case "project.thread.message": return projectThreads.message(payload);
        case "project.thread.configure": return projectThreads.configure(payload, admission);
        case "project.thread.read": return projectThreads.read(payload);
        case "project.thread.stop": return projectThreads.stop(payload, admission);
        case "project.thread.pending": return projectThreads.pendingRequests();
        case "project.thread.interaction": return projectThreads.interaction(payload, admission);
        case "project.thread.reports": return projectThreads.reports();
        case "project.thread.reports.ack": admission(); return projectThreads.acknowledge(payload);
        default: throw new Error(`Unknown hub request: ${method}`);
      }
    }).catch((error: unknown) => {
      // As on the wire: an unexpected failure is an answer, not a lost connection.
      throw error instanceof CommandError ? error : Object.assign(asError(error), { code: "service_error" });
    });
  }

  private sync(peer: Peer): void {
    if (!this.timer) return;
    let exchange = this.exchanges.get(peer);
    if (!exchange) this.exchanges.set(peer, exchange = { running: false, again: false, mirrored: new Map(), refused: new Map(), delayed: new Map() });
    if (exchange.running) { exchange.again = true; return; }
    exchange.running = true;
    const run = this.exchange(peer, exchange).finally(() => { exchange.running = false; this.running.delete(run); });
    this.running.add(run);
  }

  private async exchange(peer: Peer, state: Exchange): Promise<void> {
    try {
      do {
        state.again = false;
        if (peer !== this.local) await this.mirror(peer, state);
        await this.send(peer, state);
        await this.collect(peer, state);
        await this.collectPending(peer, state);
      } while (state.again && this.timer);
    } catch (error) {
      // The next tick tries again. A lost connection is reported by its link.
      if (!answered(error)) peer.fail(asError(error));
    }
  }

  private async mirror(peer: Peer, { mirrored, refused }: Exchange): Promise<void> {
    for (const [projectId, { contentRevision }] of this.projects.revisions()) {
      const last = refused.get(projectId);
      if (mirrored.get(projectId) === contentRevision || last?.revision === contentRevision && Date.now() < last.retryAt) continue;
      mirrored.delete(projectId); // Going back to an earlier revision must be confirmed again.
      try {
        let revision = contentRevision;
        const { current } = await peer.request("project.mirror", { projectId, contentRevision }) as { current?: unknown };
        if (current !== true) {
          // A project being edited right now is picked up again by the next scan.
          const content = await this.projects.mirrorContent(projectId).catch(() => undefined);
          if (!content) continue;
          projectMirror(content);
          if (Buffer.byteLength(JSON.stringify(content)) > MAX_REQUEST - 4096) throw new CommandError("resource_limit", "The project is too large to copy to other hosts; shorten or delete memories");
          await peer.request("project.mirror", content);
          revision = content.contentRevision;
        }
        mirrored.set(projectId, revision);
        refused.delete(projectId);
      } catch (error) {
        if (!answered(error)) throw error;
        // A final answer stands until the project changes or the host reconnects.
        const reason = hostError(error);
        if (reason !== last?.error) this.reportHost(peer, reason);
        refused.set(projectId, { revision: contentRevision, error: reason, retryAt: FINAL.has(errorCode(error)) ? Infinity : Date.now() + RETRY_MS });
      }
    }
  }

  private async send(peer: Peer, { mirrored, delayed }: Exchange): Promise<void> {
    const waiting = new Set<string>(); // Requests that must wait for an earlier one.
    const queued = this.store.queued(peer.hostId);
    // A check result follows its requester, even while the original project's requests cannot run.
    const isResult = (item: HubRequest) => item.kind === "message" && !!item.request.report;
    const lane = (item: HubRequest) => isResult(item) ? `check:${item.threadId}`
      : projectLane(item.projectId, item.kind === "start" ? item.threadId : item.request.membershipId ?? item.threadId);
    for (const key of delayed.keys()) if (!queued.some((item) => lane(item) === key)) delayed.delete(key);
    for (const item of queued) {
      if (this.stopping.has(item.threadId)) continue;
      const result = isResult(item), key = lane(item);
      if (item.kind === "message" && !result && (!item.request.membershipId || item.request.projectId !== item.projectId)) {
        this.failed(item, "The message has no project membership");
        continue;
      }
      if (waiting.has(key)) continue;
      const project = this.projects.revisions().get(item.projectId), delay = delayed.get(key);
      if (delay && Date.now() < delay.retryAt) { waiting.add(key); continue; }
      if (!result && (!project || project.archived || peer !== this.local && mirrored.get(item.projectId) !== project.contentRevision)) {
        delayed.delete(key); // Its retry time has passed, and the host is no longer what holds it back.
        waiting.add(key);
        continue;
      }
      if (!this.store.setSent(item.id, true)) continue; // Cancelled meanwhile.
      try { await peer.request(`project.thread.${item.kind}`, item.request); }
      catch (error) {
        if (!answered(error)) throw error;
        if (FINAL.has(errorCode(error))) {
          delayed.delete(key);
          this.failed(item, message(error));
          continue;
        }
        const reason = hostError(error);
        if (reason !== delay?.error) this.reportHost(peer, reason);
        // Unless it was cancelled meanwhile. The host did not store it this time.
        if (this.store.setSent(item.id, item.sent)) delayed.set(key, { projectId: item.projectId, error: reason, retryAt: Date.now() + RETRY_MS });
        waiting.add(key);
        continue;
      }
      delayed.delete(key);
      this.store.accept(item.id);
      this.markStarted();
    }
  }

  private reportHost(peer: Peer, message: string): void {
    console.error(JSON.stringify({ type: "project_host_error", host: peer.alias, message }));
  }

  private failed(item: HubRequest, error: string): void {
    this.store.fail(item, error);
    this.deliverReports();
  }

  private async collect(peer: Peer, state: Exchange): Promise<void> {
    let more = true;
    while (more) {
      const page = threadReports(await peer.request("project.thread.reports", {}));
      more = page.more;
      if (page.reports.length) {
        const host = { hostId: peer.hostId, hostAlias: peer.alias }, reports: ProjectThreadReport[] = [];
        for (const item of page.reports) if ("check" in item) await this.startCheck(item, host); else reports.push(item);
        this.store.receive(reports, host);
        this.changed();
        // If a check moved to the hub after stop checked its queue, leave its request
        // visible to the thread host until stop finishes validating there.
        const reportIds = page.reports.filter((item) => !("check" in item && this.stopping.has(item.threadId))).map(({ id }) => id);
        if (reportIds.length) await peer.request("project.thread.reports.ack", { reportIds });
        if (reportIds.length < page.reports.length) return;
      } else if (state.collected) return;
      else more = false;
    }
    this.store.acknowledged(peer.hostId);
    state.collected = true;
  }

  /** Queue the check a thread asked for. Whatever stands against it is an answer for that thread, never a reason to keep the
   * request, which would hold up the other reports of its host. */
  private async startCheck({ id, projectId, threadId, check }: CheckRequest, from: { hostId: string; hostAlias: string }): Promise<void> {
    const { name: asking, repo, ref, commit, run, expect } = check;
    const name = threadName(`Check: ${asking}`);
    const start: Parameters<HubStore["enqueueCheck"]>[1] = { id, projectId, name, hostId: "", hostAlias: check.host };
    try {
      const { hostId, alias } = this.checkHost((await this.projects.read(projectId)).repos, check, from.hostId);
      Object.assign(start, { hostId, hostAlias: alias });
      const task = `Check commit ${commit} for the thread ${JSON.stringify(asking)} on ${from.hostAlias}. Your working directory is a worktree at that commit.\n\nRun:\n${run}\n\nExpected:\n${expect}`;
      start.request = threadStart({ threadId: id, projectId, name, repo, task, check: { ref, commit } });
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      start.error = message(error);
    }
    this.store.enqueueCheck({ threadId, ...from }, start);
  }

  // Threads as each host last listed them.

  /** True if a project thread changed. */
  private updateRows(hostId: string, value: unknown): boolean {
    if (!object(value) || !Array.isArray(value.threads)) return false;
    const rows = value.threads.flatMap((thread: unknown): ProjectThreadRow[] => {
      if (!object(thread) || typeof thread.id !== "string" || !validProjectId(thread.projectId) || thread.role || thread.parentThreadId || thread.continuedBy) return [];
      const branches = threadBranches(thread.branches);
      const status = object(thread.live) && typeof thread.live.status === "string" ? thread.live.status : "Stopped";
      const reviewMode = (object(thread.live) && thread.live.reviewMode) || thread.reviewMode;
      return [{ threadId: thread.id, projectId: thread.projectId, status: status.slice(0, 64), ...(typeof thread.name === "string" ? { name: thread.name.slice(0, 256) } : {}),
        ...(typeof thread.membershipId === "string" ? { membershipId: thread.membershipId } : {}),
        managed: typeof thread.managed === "boolean" ? thread.managed : thread.origin === "coordinator", ...(thread.origin === "user" || thread.origin === "coordinator" ? { origin: thread.origin } : {}), ...(thread.check === true ? { check: true } : {}), ...(thread.archived === true ? { archived: true } : {}), ...(thread.pinned === true ? { pinned: true } : {}), ...(typeof thread.scheduled === "boolean" ? { scheduled: thread.scheduled } : {}),
        ...(reviewMode === "off" || reviewMode === "auto" || reviewMode === "required" ? { reviewMode } : {}), ...(branches.length ? { branches } : {}) }];
    }).slice(0, MAX_THREADS);
    const changed = JSON.stringify(rows) !== JSON.stringify(this.rows.get(hostId));
    this.rows.set(hostId, rows);
    this.markStarted();
    return changed;
  }

  private markStarted(): void {
    try {
      const seen = this.store.starting().filter(({ hostId, threadId }) => this.rows.get(hostId)?.some((row) => row.threadId === threadId));
      if (seen.length) this.store.started(seen.map(({ threadId }) => threadId));
    } catch { /* Logged by the store; the next update tries again. */ }
  }

  // Reports to coordinators.

  private deliverReports(): void {
    if (!this.timer || !this.host.confirmed()) return;
    let waiting: string[];
    try { waiting = this.store.waitingProjects(); }
    catch { return; }
    const projects = this.projects.revisions();
    for (const projectId of this.launches.keys()) if (!waiting.includes(projectId)) this.launches.delete(projectId);
    for (const projectId of waiting) {
      // Reports of an archived project wait until it is unarchived. A deleted project has no coordinator.
      const project = projects.get(projectId);
      if (!project || project.archived || this.delivering.has(projectId)) continue;
      this.delivering.add(projectId);
      const delivery = this.deliver(projectId).catch((error: unknown) => {
        // Brief refusals, such as a prompt being started, are normal and retried on the next tick.
        if (!(error instanceof CommandError)) console.error(JSON.stringify({ type: "project_report_delayed", projectId, message: message(error) }));
      }).finally(() => { this.delivering.delete(projectId); this.running.delete(delivery); });
      this.running.add(delivery);
    }
  }

  private async deliver(projectId: string): Promise<void> {
    let reports = this.store.waitingReports(projectId);
    let pending = this.store.waitingPending(projectId).filter((item) => this.pendingSource(item));
    if (!reports.length && !pending.length) return; // A notice can wait for its host to reconnect.
    const record = this.catalog.coordinator(projectId);
    let thread = record && this.host.lookup(record.id);
    if (!thread) {
      const held = record && await this.heldReports(record);
      for (const { id } of reports) if (held?.has(id)) this.held(id);
      reports = reports.filter(({ id }) => !held?.has(id));
      for (const { id } of pending) if (held?.has(id)) this.pendingHeld(id);
      pending = pending.filter(({ id }) => !held?.has(id));
      const launch = this.launches.get(projectId) ?? { count: 0, retryAt: 0 };
      if ((!reports.length && !pending.length) || Date.now() < launch.retryAt) return;
      this.launches.set(projectId, { count: launch.count + 1, retryAt: Date.now() + Math.min(MAX_BACKOFF_MS, TICK_MS * 2 ** Math.min(launch.count, 10)) });
      thread = this.host.lookup((await this.host.openCoordinator(projectId)).threadId);
    }
    if (!thread?.ready) return; // It calls wake() when ready.
    for (const item of pending) {
      const source = this.pendingSource(item);
      if (!source || !this.store.isWaitingPending(item.id)) continue;
      const { id, threadId, requestId, kind, time } = item, { name, hostAlias: host } = source;
      const text = `Thread ${JSON.stringify(name)} (${threadId}) on ${JSON.stringify(host)} is waiting for ${kind === "permission" ? "a permission decision" : "an answer"} (request ${requestId}). This notice is not a report or a user decision. Use thread_request to inspect the request. If it is no longer waiting, do nothing.`;
      if (await thread.deliverProjectMessage({ id, from: "pending", threadId, name, host, text, time })) this.pendingHeld(id);
    }
    for (const report of reports) if (await thread.deliverProjectMessage(this.post(report))) this.held(report.id);
  }

  private pendingSource(item: HubPendingRequest): ListedThread | undefined {
    const peer = this.peer(item.hostId);
    if (!peer || !this.exchanges.get(peer)?.pendingCollected || this.stopping.has(item.threadId)) return;
    return this.memberships(item.projectId).find((thread) => thread.threadId === item.threadId && thread.hostId === item.hostId
      && thread.membershipId === item.membershipId && thread.managed && !thread.archived);
  }

  private async heldReports({ id }: CatalogThread): Promise<Set<string> | undefined> {
    try { return (await this.catalog.projectMessages(id)).held; }
    catch (error) {
      if (object(error) && error.code === "ENOENT") return;
      throw error;
    }
  }

  private post({ id, threadId, hostId, hostAlias, outcome, summary, text, time }: HubReport): ProjectPost {
    const name = this.rows.get(hostId)?.find((row) => row.threadId === threadId)?.name ?? this.store.start(threadId)?.name ?? "Unnamed thread";
    return { id, from: "thread", threadId, name, host: alias(this.links.hosts(), { hostId, hostAlias }), outcome, ...(summary ? { summary } : {}), text, time };
  }
}

/** A check takes no instructions from the coordinator, so its own reason is not passed on. */
const CHECK_DENIAL = "This check has to do without it. If a step could not run because of this, the check did not pass.";
const projectLane = (projectId: string, membershipId: string): string => `project:${projectId}:${membershipId}`;

/** On one line, and cut to the length a thread's name can have. */
const threadName = (text: string): string => new TextDecoder().decode(Buffer.from(text.replace(/\p{Cc}+/gu, " ")).subarray(0, 128), { stream: true }).trimEnd();
/** Its current name, or the one it had when the request was made. */
const alias = (hosts: KnownHost[], { hostId, hostAlias }: { hostId: string; hostAlias: string }): string => hosts.find((host) => host.hostId === hostId)?.alias ?? hostAlias;
const errorCode = (error: unknown): string => object(error) ? String(error.code) : "";
/** The host replied, or this host's own storage refused; the connection is fine. */
const answered = (error: unknown): boolean => FINAL.has(errorCode(error)) || RETRY.has(errorCode(error));
/** Why a host did not take something. File system errors end with the path on that host, which is left out. */
function hostError(error: unknown): string {
  const text = message(error);
  return (errorCode(error) === "service_error" ? text.replace(/,? \w+ '\/.*$/s, "") : text).slice(0, 512);
}
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const asError = (error: unknown): Error => error instanceof Error ? error : new Error(String(error));
