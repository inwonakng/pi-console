import type { ProjectPost } from "../../pi/extensions/shared/team.mjs";
import type { HostSummaries, OwnedSession } from "./host-owner.js";
import { HostLinks, type KnownHost, type Peer } from "./host-links.js";
import { HubStore, type HubRequest, type HubReport, type WaitingStart } from "./hub-store.js";
import { validHostId, validProjectId } from "./project-definition.js";
import { MAX_REQUEST } from "./local-protocol.js";
import { object } from "./pi-records.js";
import type { Project, ProjectStore } from "./project-store.js";
import type { CatalogSession, Channel, SessionCatalog } from "./session-catalog.js";
import { CommandError } from "./session-commands.js";
import { threadBranches, type ThreadBranch } from "./thread-branches.js";
import type { ThreadHost } from "./thread-host.js";
import { checkTarget, projectMirror, threadCancel, threadMessage, threadReports, threadStart, type CheckRequest, type ThreadReport, type ThreadScope } from "./thread-requests.js";

const TICK_MS = 5000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const RETRY_MS = 30_000;
const MAX_THREADS = 5000;
/** Answers that no retry can change. Everything else a host answers is worth trying again. */
const FINAL = new Set(["invalid_command", "command_conflict", "unsupported_command", "session_unavailable", "resource_unavailable", "resource_conflict", "resource_limit"]);
const RETRY = new Set(["storage_pressure", "queue_limit", "service_error", "session_busy", "command_limit"]);

type Host = {
  hostId: string;
  channel: Channel;
  threads: ThreadHost;
  lookup: (id: string) => OwnedSession | undefined;
  /** Creates, unarchives or resumes it as needed. */
  openCoordinator: (projectId: string) => Promise<{ sessionId: string }>;
  summaries: () => Pick<HostSummaries, "sessions">;
};
type ThreadRow = { threadId: string; projectId: string; membershipId?: string; name?: string; status: string; origin?: "user" | "coordinator"; check?: true; archived?: true; branches?: ThreadBranch[] };
export type ProjectThread = {
  threadId: string; name: string; hostId: string; hostAlias: string;
  /** The session's activity status, or `Waiting for host`, `Starting` or `Failed to start`. */
  status: string;
  origin?: "user" | "coordinator";
  /** It runs one check for another thread, which gets the result. */
  check?: true;
  /** The thread that asked, while the check waits for its host. */
  requestedBy?: string;
  archived?: true;
  /** What it published, as its host last recorded it. */
  branches?: ThreadBranch[];
  /** Its host is not connected; the status is the last one seen. */
  offline?: true;
  error?: string;
};
type ListedThread = ProjectThread & Pick<ThreadScope, "membershipId">;
export type ThreadDetails = ProjectThread & { reports: Pick<ThreadReport, "outcome" | "summary" | "text" | "time">[]; reply?: string; replyError?: string };
export type StartRequest = { name: string; repo: string | null; task: string; host?: string; model?: { provider: string; modelId: string }; thinking?: string };
export type HubProjectFields = {
  starts?: Omit<WaitingStart, "projectId">[];
  /** Hosts that cannot take this project's files or threads, although they are connected. */
  hostErrors?: { hostId: string; hostAlias: string; error: string }[];
};
/** What one connection has confirmed. Forgotten with it, so a reconnect checks again. */
type Exchange = {
  running: boolean; again: boolean; collected?: true;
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
  private readonly rows = new Map<string, ThreadRow[]>();
  private readonly savedRows = new Map<string, string>();
  private readonly delivering = new Set<string>();
  private readonly launches = new Map<string, { count: number; retryAt: number }>();
  private timer?: NodeJS.Timeout;
  private tickError?: string;

  constructor(private readonly store: HubStore, private readonly projects: ProjectStore, private readonly catalog: SessionCatalog, private readonly host: Host) {
    this.links = new HostLinks(host.channel, host.hostId, {
      needed: () => projects.any,
      connected: (peer) => this.sync(peer),
      // Other sessions on the host stream too; only this hub's threads matter here.
      summaries: (peer, value) => { if (this.updateRows(peer.hostId, value)) this.sync(peer); },
    });
    const hosts = () => this.links.hosts();
    this.local = { hostId: host.hostId, get alias() { return hosts()[0]!.alias; }, request: (method, payload) => this.localRequest(method, payload), fail: (error) => this.reportHost(this.local, error.message) };
  }

  open(): void {
    try {
      for (const [hostId, saved] of this.store.loadThreads()) {
        this.savedRows.set(hostId, saved);
        this.rows.set(hostId, JSON.parse(saved) as ThreadRow[]);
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

  /** Never rejects: an unhandled rejection would end the service and every session in it. */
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
        const threads = JSON.stringify(rows);
        if (hostId === this.host.hostId || threads === this.savedRows.get(hostId)) continue;
        this.store.saveThreads(hostId, threads);
        this.savedRows.set(hostId, threads);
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
    const hosts = this.links.hosts().flatMap(({ hostId, alias, enabled }) => hostId && enabled ? [{ hostId, alias }] : []);
    return hosts.filter(({ hostId }, index) => hosts.findIndex((host) => host.hostId === hostId) === index); // Connected addresses come first.
  }

  projectFields(projectId: string): HubProjectFields {
    let starts: WaitingStart[];
    try { starts = this.store.starts().filter((start) => start.projectId === projectId); }
    catch { return {}; }
    const hosts = this.links.hosts();
    const hostErrors = hosts.flatMap(({ hostId, alias, refused }, index) => {
      if (hosts.findIndex((host) => host.hostId === hostId) !== index) return []; // The same host under another address.
      const exchange = this.exchangeFor(hostId);
      const error = refused && starts.some((start) => start.hostId === hostId && !start.error) ? refused
        : exchange?.refused.get(projectId)?.error ?? [...exchange?.delayed.values() ?? []].find((delay) => delay.projectId === projectId)?.error;
      return hostId && error ? [{ hostId, hostAlias: alias, error }] : [];
    });
    return { ...(starts.length ? { starts: starts.map(({ projectId: _, ...start }) => ({ ...start, hostAlias: alias(hosts, start) })) } : {}),
      ...(hostErrors.length ? { hostErrors } : {}) };
  }

  // Requests. `id` identifies the caller's request, so repeating it does nothing more.

  async start(projectId: string, threadId: string, { name, repo, task, host, model, thinking }: StartRequest): Promise<{ threadId: string; hostId: string; hostAlias: string }> {
    const input = ["start", projectId, name, repo, task, host ?? null, model ?? null, thinking ?? null];
    const request = threadStart({ threadId, projectId, name, repo, task, ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) });
    if (!this.store.known(threadId, input)) {
      const { repos } = await this.projects.requireActive(projectId);
      const checkout = repos.find(({ remote }) => remote === repo);
      if (repo !== null && !checkout) throw new CommandError("resource_unavailable", "The repository is not part of this project");
      const target = this.chooseHost(host ?? checkout?.host ?? this.host.hostId, host === undefined ? undefined : "This host");
      if (checkout && !checkout.paths[target.hostId]) throw new CommandError("resource_unavailable", `The project has no checkout path for this repository on ${target.alias}`);
      if (!this.store.known(threadId, input)) {
        this.store.enqueue({ id: threadId, threadId, projectId, hostId: target.hostId, hostAlias: target.alias, kind: "start", request }, input);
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
      if (!this.store.known(messageId, input)) {
        this.links.refresh();
        const thread = this.currentThread(projectId, target);
        if (thread.check) throw new CommandError("session_unavailable", "This thread only runs a check for another thread; message that thread instead");
        if (thread.archived) throw new CommandError("session_unavailable", "The thread is archived; unarchive it first");
        const unavailable = this.links.unavailable(thread);
        if (unavailable) throw new CommandError("resource_unavailable", unavailable);
        this.store.enqueue({ id: messageId, threadId, projectId, hostId: thread.hostId, hostAlias: thread.hostAlias, kind: "message", request }, input);
        this.changed();
      }
    }
    return { messageId };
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
      .map(({ projectId: _, ...start }): ListedThread => ({ ...start, membershipId: start.threadId, hostAlias: alias(hosts, start), origin: "coordinator", status: start.error ? "Failed to start" : status }));
    return [...listed, ...pending(this.store.starting(), "Starting"), ...pending(this.store.starts(), "Waiting for host")];
  }

  private listed(hosts: KnownHost[], hostId: string, { threadId, membershipId, name, status, origin, check, archived, branches }: ThreadRow): ListedThread {
    const host = hosts.find((host) => host.hostId === hostId);
    // A host removed from Hosts keeps the name it had when the thread was started.
    return { threadId, membershipId: membershipId ?? threadId, name: name ?? "Unnamed thread", hostId, hostAlias: host?.alias ?? this.store.start(threadId)?.hostAlias ?? hostId, status,
      ...(origin ? { origin } : {}), ...(check ? { check } : {}), ...(archived ? { archived } : {}), ...(branches ? { branches } : {}), ...(host?.connected ? {} : { offline: true }) };
  }

  async read(projectId: string, threadId: string): Promise<ThreadDetails> {
    const { membershipId, ...thread } = this.thread(projectId, threadId);
    const reports = this.store.threadReports(projectId, threadId).map(({ outcome, summary, text, time }) => ({ outcome, ...(summary ? { summary } : {}), text, time }));
    const peer = this.peer(thread.hostId);
    if (!peer || ["Waiting for host", "Starting", "Failed to start"].includes(thread.status)) return { ...thread, reports };
    let reply: Pick<ThreadDetails, "reply" | "replyError">;
    try {
      const result = await peer.request("thread.read", { threadId, projectId, membershipId });
      reply = object(result) && typeof result.reply === "string" ? { reply: result.reply } : {};
    } catch (error) { reply = { replyError: message(error) }; }
    this.currentThread(projectId, { ...thread, membershipId });
    return { ...thread, reports, ...reply };
  }

  /** Cancel a waiting start or dismiss a failed one. */
  cancel(input: unknown, byUser: boolean): void {
    const { projectId, threadId } = threadCancel(input);
    this.links.refresh(); // The user may have just removed the host.
    this.store.cancel(projectId, threadId, byUser, (host) => !!this.links.unavailable(host), this.links.unidentified());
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
      return { threadId, membershipId: threadId, name: start.name, hostId: start.hostId, hostAlias: start.hostAlias, status: "Unknown", origin: "coordinator", offline: true };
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
    return checkTarget(repos, check, from, (wanted, label) => this.chooseHost(wanted, label));
  }

  /** A host without a pinned ID that has not connected since the hub started, so that only earlier requests tell its ID or
   * its name. The request waits for it. Undefined if it is another registered host by now, or cannot be told from one. */
  private unreachedHost(wanted: string): { hostId: string; alias: string } | undefined {
    const hosts = this.links.hosts(), byId = validHostId(wanted), known = this.store.knownHost(wanted) ?? (byId ? { hostId: wanted, alias: wanted } : undefined);
    if (!known || hosts.some(({ hostId }) => hostId === known.hostId)) return;
    const named = hosts.filter(({ alias }) => alias === known.alias), unknown = named.filter(({ hostId }) => !hostId);
    // An ID can also belong to a host that was renamed since.
    if (byId ? !unknown.some(({ enabled }) => !enabled) && this.links.unidentified().length : named.length === 1 && unknown[0]?.enabled) return known;
  }

  /** The host with this ID, or with this name if the request `named` it. Never another one instead. */
  private chooseHost(wanted: string, named: string | undefined): { hostId: string; alias: string } {
    this.links.refresh();
    const matches = this.links.hosts().filter(({ hostId, alias }) => hostId === wanted || named !== undefined && alias === wanted);
    const label = named ?? "The repository's default host";
    const unreached = this.unreachedHost(wanted);
    if (unreached) return unreached;
    const enabled = matches.filter((host) => host.enabled);
    if (!matches.length) throw new CommandError("resource_unavailable", `${label} is not registered on the hub`);
    if (!enabled.length) throw new CommandError("resource_unavailable", `${label} is disabled in Hosts`);
    if (enabled.some(({ hostId }, index) => index > 0 && (!hostId || hostId !== enabled[0]!.hostId))) {
      throw new CommandError("resource_conflict", "Several hosts have this name; use the host ID");
    }
    const { hostId, alias, refused } = enabled[0]!;
    if (!hostId) throw new CommandError("resource_unavailable", `${alias} has never been connected, so its host ID is unknown`);
    if (refused) throw new CommandError("unsupported_command", `${alias}: ${refused}`);
    return { hostId, alias };
  }

  // Exchange with one host.

  private peer(hostId: string): Peer | undefined { return hostId === this.host.hostId ? this.local : this.links.peers().find((peer) => peer.hostId === hostId); }

  private exchangeFor(hostId: string | undefined): Exchange | undefined {
    const peer = hostId && this.peer(hostId);
    return peer ? this.exchanges.get(peer) : undefined;
  }

  private localRequest(method: string, payload: unknown): Promise<unknown> {
    const { threads } = this.host;
    const admission = () => { if (!this.timer) throw new Error("The hub is closing"); };
    return Promise.resolve().then((): unknown => {
      switch (method) {
        case "thread.start": return threads.start(payload, admission);
        case "thread.message": return threads.message(payload);
        case "thread.read": return threads.read(payload);
        case "thread.reports": return threads.reports();
        case "thread.reports.ack": return threads.acknowledge(payload);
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
    void this.exchange(peer, exchange).finally(() => { exchange.running = false; });
  }

  private async exchange(peer: Peer, state: Exchange): Promise<void> {
    try {
      do {
        state.again = false;
        if (peer !== this.local) await this.mirror(peer, state);
        await this.send(peer, state);
        await this.collect(peer, state);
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
      try { await peer.request(`thread.${item.kind}`, item.request); }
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
      const page = threadReports(await peer.request("thread.reports", {}));
      more = page.more;
      if (page.reports.length) {
        const host = { hostId: peer.hostId, hostAlias: peer.alias }, reports: ThreadReport[] = [];
        for (const item of page.reports) if ("check" in item) await this.startCheck(item, host); else reports.push(item);
        this.store.receive(reports, host);
        this.changed();
        await peer.request("thread.reports.ack", { reportIds: page.reports.map(({ id }) => id) });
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
    const start: Parameters<HubStore["enqueueCheck"]>[1] = { id, projectId, name, hostId: "", hostAlias: check.host ?? "the checks host" };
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
    if (!object(value) || !Array.isArray(value.sessions)) return false;
    const rows = value.sessions.flatMap((session: unknown): ThreadRow[] => {
      if (!object(session) || typeof session.id !== "string" || !validProjectId(session.projectId) || session.role || session.parentSessionId) return [];
      const branches = threadBranches(session.branches);
      const status = object(session.live) && typeof session.live.status === "string" ? session.live.status : "Stopped";
      return [{ threadId: session.id, projectId: session.projectId, status: status.slice(0, 64), ...(typeof session.name === "string" ? { name: session.name.slice(0, 256) } : {}),
        ...(typeof session.membershipId === "string" ? { membershipId: session.membershipId } : {}),
        ...(session.origin === "user" || session.origin === "coordinator" ? { origin: session.origin } : {}), ...(session.check === true ? { check: true } : {}), ...(session.archived === true ? { archived: true } : {}), ...(branches.length ? { branches } : {}) }];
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
    if (!this.timer) return;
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
      void this.deliver(projectId).catch((error: unknown) => {
        // Brief refusals, such as a prompt being started, are normal and retried on the next tick.
        if (!(error instanceof CommandError)) console.error(JSON.stringify({ type: "project_report_delayed", projectId, message: message(error) }));
      }).finally(() => { this.delivering.delete(projectId); });
    }
  }

  private async deliver(projectId: string): Promise<void> {
    let reports = this.store.waitingReports(projectId);
    const record = this.catalog.coordinator(projectId);
    let session = record && this.host.lookup(record.id);
    if (!session) {
      const held = record && await this.heldReports(record);
      for (const { id } of reports) if (held?.has(id)) this.held(id);
      reports = reports.filter(({ id }) => !held?.has(id));
      const launch = this.launches.get(projectId) ?? { count: 0, retryAt: 0 };
      if (!reports.length || Date.now() < launch.retryAt) return;
      this.launches.set(projectId, { count: launch.count + 1, retryAt: Date.now() + Math.min(MAX_BACKOFF_MS, TICK_MS * 2 ** Math.min(launch.count, 10)) });
      session = this.host.lookup((await this.host.openCoordinator(projectId)).sessionId);
    }
    if (!session?.ready) return; // It calls wake() when ready.
    for (const report of reports) if (await session.deliverProjectMessage(this.post(report))) this.held(report.id);
  }

  private async heldReports({ id }: CatalogSession): Promise<Set<string> | undefined> {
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
