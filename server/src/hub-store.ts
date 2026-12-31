import { ProjectBoard, recordDispatch } from "./project-board.js";
import { DeliveryStore } from "./project-delivery.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { changed, fingerprint, type ProjectDatabase } from "./project-database.js";
import { object } from "./pi-records.js";
import { CommandError } from "./thread-commands.js";
import type { PendingProjectRequest, ReportSource, ProjectThreadMessage, ProjectThreadReport, ProjectThreadStart } from "./project-thread-requests.js";

const MAX_QUEUED = 256;
const QUEUE_FULL = `The hub already has ${MAX_QUEUED} thread requests waiting for hosts`;
/** Ended requests keep only their ID and fingerprint, so a repeated tool call is still recognized. */
const MAX_ENDED = 10_000;
const MAX_WAITING_REPORTS = 1000;
const MAX_DELIVERED_REPORTS = 2000;
const READ_REPORTS = 5;

type Target = { projectId: string; hostId: string; hostAlias: string };
type RequestKey = { id: string; threadId: string; kind: "start" | "message" } & Target;
export type HubRequest = { id: string; threadId: string } & Target & (
  | { kind: "start"; request: ProjectThreadStart }
  | { kind: "message"; request: ProjectThreadMessage }
);
/** `sent`: the host may hold it already, although its receipt never arrived. */
export type QueuedRequest = HubRequest & { sent: boolean };
/** The thread that asked for a check. Its result goes there instead of to the coordinator. */
export type Requester = { threadId: string; hostId: string; hostAlias: string };
export type WaitingStart = { threadId: string; name: string; error?: string;
  /** A check, and the thread that asked for it. A delivery's check has none. */
  check?: true; requestedBy?: string } & Target;
export type StartState = Target & { name: string; state: "queued" | "accepted" | "started" | "failed" | "cancelled" | "dismissed" };
export type HubReport = ProjectThreadReport & { hostId: string; hostAlias: string };
export type HubPendingRequest = PendingProjectRequest & { id: string; hostId: string; time: string };

/** The hub's side of projects.sqlite: requests for thread hosts and reports for coordinators.
 *
 * A request is `queued` until its host has stored it, then `accepted`, and a start is `started` once its
 * thread was seen. `failed` can never be accepted; the user can turn it into `dismissed`.
 * A report is `waiting` until its coordinator holds it, then `delivered`. */
export class HubStore {
  private startCache?: WaitingStart[];
  private startingCache?: WaitingStart[];
  readonly board: ProjectBoard;
  readonly deliveries: DeliveryStore;
  constructor(private readonly database: ProjectDatabase) {
    this.board = new ProjectBoard(database);
    this.deliveries = new DeliveryStore(database);
  }

  /** Whether this ID was used before. `input` is what the caller asked for, before defaults were resolved. */
  known(id: string, input: unknown): boolean {
    return this.database.use((db) => {
      const row = db.prepare("SELECT fingerprint FROM hub_requests WHERE id=?").get(id);
      if (row && row.fingerprint !== fingerprint(input)) throw new CommandError("command_conflict", "This request ID was used for a different thread request");
      return !!row;
    });
  }

  enqueue(item: HubRequest, input: unknown, topicId?: number): void {
    this.change((db) => {
      if (this.full(db)) throw new CommandError("queue_limit", QUEUE_FULL);
      db.prepare(`INSERT INTO hub_requests(id,kind,thread_id,project_id,host_id,host_alias,name,fingerprint,state,request)
        VALUES(?,?,?,?,?,?,?,?,'queued',?)`).run(item.id, item.kind, item.threadId, item.projectId, item.hostId, item.hostAlias,
        item.kind === "start" ? item.request.name : null, fingerprint(input), JSON.stringify(item.request));
      recordDispatch(db, item.projectId, { threadId: item.threadId, time: new Date().toISOString(), kind: item.kind,
        text: item.kind === "start" ? item.request.task : item.request.text }, topicId);
    });
  }

  private full(db: DatabaseSync): boolean {
    return Number(db.prepare("SELECT count(*) AS n FROM hub_requests WHERE state='queued'").get()!.n) >= MAX_QUEUED;
  }

  /** Store the start of a check, or tell its thread at once why nothing will run. The thread's host repeats a request until it
   * is acknowledged, so one that is known was handled before. */
  enqueueCheck(requester: Requester, { id, projectId, hostId, hostAlias, name, request, error }: Target & { id: string; name: string; request?: ProjectThreadStart; error?: string }): void {
    this.change((db) => {
      error ??= this.full(db) ? QUEUE_FULL : undefined;
      if (!changed(db.prepare(`INSERT OR IGNORE INTO hub_requests(id,kind,thread_id,project_id,host_id,host_alias,name,fingerprint,state,request,requester)
        VALUES(?,'start',?,?,?,?,?,'','queued',?,?)`).run(id, id, projectId, hostId, hostAlias, name,
        request ? JSON.stringify(request) : null, JSON.stringify(requester)))) return;
      if (error !== undefined) this.failIn(db, { id, threadId: id, kind: "start", projectId, hostId, hostAlias }, error);
    });
  }

  /** The thread waiting for a check, by the check's thread. `answered`: it was told that nothing was run. */
  private requester(db: DatabaseSync, threadId: string): { name: string; requester: Requester; answered: boolean } | undefined {
    const row = db.prepare("SELECT name, requester, state FROM hub_requests WHERE id=? AND kind='start' AND requester IS NOT NULL").get(threadId);
    return row && { name: String(row.name), requester: JSON.parse(String(row.requester)) as Requester, answered: row.state === "dismissed" };
  }

  /** Send a check's result to the thread that asked. The queue limit does not apply: the check was accepted, so it is owed an answer. */
  private answer(db: DatabaseSync, id: string, projectId: string, { threadId, hostId, hostAlias }: Requester, report: ReportSource, text: string): void {
    // Its host would refuse a text without content or with a NUL, and nobody would be told.
    const content = text.replaceAll("\0", "");
    const request: ProjectThreadMessage = { messageId: id, threadId, text: content.trim() ? content : "(no text)", report };
    db.prepare(`INSERT INTO hub_requests(id,kind,thread_id,project_id,host_id,host_alias,fingerprint,state,request)
      VALUES(?,'message',?,?,?,?,'','queued',?)`).run(id, threadId, projectId, hostId, hostAlias, JSON.stringify(request));
  }

  /** Oldest first, so each thread gets its requests in order. */
  queued(hostId: string): QueuedRequest[] {
    return this.database.use((db) => db.prepare("SELECT * FROM hub_requests WHERE state='queued' AND host_id=? ORDER BY seq").all(hostId)
      .map((row) => ({ id: row.id, kind: row.kind, threadId: row.thread_id, projectId: row.project_id, hostId: row.host_id,
        hostAlias: row.host_alias, sent: row.sent === 1, request: JSON.parse(String(row.request)) }) as QueuedRequest));
  }

  /** Recorded before sending, so that a start the host may already run is never cancelled here.
   * False if it was cancelled meanwhile. */
  setSent(id: string, sent: boolean): boolean {
    return this.database.use((db) => changed(db.prepare("UPDATE hub_requests SET sent=? WHERE id=? AND state='queued'").run(sent ? 1 : 0, id)));
  }

  /** A check keeps its request until its thread is listed: it shows that the thread takes no messages. */
  accept(id: string): void {
    this.change((db) => {
      db.prepare("UPDATE hub_requests SET state='accepted', request=iif(kind='start' AND json_extract(request, '$.check') IS NOT NULL, request, NULL) WHERE id=? AND state='queued'").run(id);
      this.prune(db);
    });
  }

  /** Checks that a thread requested and that have not reported yet. */
  openChecks(requester: string): (Omit<Target, "projectId"> & { threadId: string; name: string; started: boolean })[] {
    return this.database.use((db) => db.prepare(`SELECT id, name, host_id, host_alias, state FROM hub_requests WHERE kind='start' AND state IN ('queued','accepted','started')
      AND json_extract(requester, '$.threadId')=? AND NOT EXISTS (SELECT 1 FROM hub_reports WHERE hub_reports.thread_id=hub_requests.thread_id
      AND json_extract(report, '$.summary') IS NULL) ORDER BY seq`).all(requester)
      .map((row) => ({ threadId: String(row.id), name: String(row.name), hostId: String(row.host_id), hostAlias: String(row.host_alias), started: row.state === "started" })));
  }

  /** Stop's caller gets the outcome directly, so no report is made. */
  interruptMessages(ids: string[]): number {
    return this.change((db) => {
      const interrupt = db.prepare("UPDATE hub_requests SET state='cancelled', request=NULL WHERE id=? AND kind='message' AND state='queued'");
      const count = ids.reduce((total, id) => total + Number(interrupt.run(id).changes), 0);
      this.prune(db);
      return count;
    });
  }

  /** The coordinator learns of a failure through a report. Messages behind a failed start fail with it. */
  fail(item: RequestKey, error: string): void { this.change((db) => this.failIn(db, item, error)); }

  /** A deleted project's requests can never be sent, whether or not their hosts are reachable. */
  failProjects(deleted: (projectId: string) => boolean): void {
    const items = this.database.use((db) => db.prepare(`SELECT id, thread_id, kind, project_id, host_id, host_alias FROM hub_requests
      WHERE state='queued' AND json_extract(request, '$.report') IS NULL ORDER BY seq`).all())
      .filter((row) => deleted(String(row.project_id)));
    if (!items.length) return;
    this.change((db) => {
      for (const row of items) {
        this.failIn(db, { id: String(row.id), threadId: String(row.thread_id), kind: row.kind as RequestKey["kind"], projectId: String(row.project_id),
          hostId: String(row.host_id), hostAlias: String(row.host_alias) }, "The project was deleted");
      }
    });
  }

  private failIn(db: DatabaseSync, item: RequestKey, error: string): void {
    const result = item.kind === "message" && db.prepare("SELECT 1 FROM hub_requests WHERE id=? AND json_extract(request, '$.report') IS NOT NULL").get(item.id);
    if (!changed(db.prepare("UPDATE hub_requests SET state='failed', request=NULL, error=? WHERE id=? AND state='queued'").run(error.slice(0, 512), item.id))) return;
    if (item.kind === "start") this.endMessages(db, item.projectId, item.threadId, "failed");
    const check = item.kind === "start" && this.requester(db, item.threadId);
    if (check) {
      // Its thread is told, so nobody has to dismiss it.
      db.prepare("UPDATE hub_requests SET state='dismissed' WHERE id=?").run(item.id);
      this.answer(db, randomUUID(), item.projectId, check.requester, { threadId: item.threadId, name: check.name, host: item.hostAlias, outcome: "error" }, `Nothing was run: ${error}`);
    } else if (!result) this.insertOwnReport(db, item, "error", `${item.kind === "start" ? "The thread was not started" : "The message was not delivered"}: ${error}`);
    this.prune(db);
  }

  /** A report about a request that no thread will answer. */
  private insertOwnReport(db: DatabaseSync, { projectId, threadId, hostId, hostAlias }: Omit<RequestKey, "id" | "kind">, outcome: ProjectThreadReport["outcome"], text: string): void {
    this.insertReport(db, { id: randomUUID(), projectId, threadId, outcome, text, time: new Date().toISOString() }, { hostId, hostAlias }, true);
  }

  /** Cancel a waiting start, or dismiss a failed one. Repeating it is harmless. A start that was sent can only be
   * cancelled once its host is `gone` from Hosts. The coordinator is told only when the user cancels. */
  cancel(projectId: string, threadId: string, byUser: boolean, gone: (host: Pick<Target, "hostId" | "hostAlias">) => boolean): void {
    this.change((db) => {
      const row = db.prepare("SELECT state, sent, name, host_id, host_alias FROM hub_requests WHERE id=? AND kind='start' AND project_id=?").get(threadId, projectId);
      if (!row) throw new CommandError("resource_unavailable", "Unknown thread start");
      if (row.state === "cancelled" || row.state === "dismissed") return;
      if (row.state === "accepted" || row.state === "started") throw new CommandError("resource_conflict", `"${row.name}" already started on ${row.host_alias}; stop the thread there instead`);
      const hostId = String(row.host_id), hostAlias = String(row.host_alias), sent = row.sent === 1;
      if (row.state === "queued" && sent && !gone({ hostId, hostAlias })) {
        throw new CommandError("resource_conflict", `"${row.name}" was sent to ${hostAlias}, which has not confirmed it yet, so it may already be running there. This entry updates when ${hostAlias} answers. If ${hostAlias} will not come back, remove or disable it in Hosts, then cancel again.`);
      }
      db.prepare("UPDATE hub_requests SET state=?, request=NULL WHERE id=?").run(row.state === "failed" ? "dismissed" : "cancelled", threadId);
      const check = this.requester(db, threadId);
      if (row.state === "queued" && check) {
        this.answer(db, randomUUID(), projectId, check.requester, { threadId, name: check.name, host: hostAlias, outcome: "aborted" }, `The ${byUser ? "user" : "coordinator"} cancelled this check${sent
          ? `. ${hostAlias} never confirmed it, so it may already have run there.` : " before it ran."}`);
      } else if (row.state === "queued" && byUser) {
        this.insertOwnReport(db, { projectId, threadId, hostId, hostAlias }, "aborted", sent
          ? `The user cancelled this start. ${hostAlias} never confirmed it, so it may already have run there.` : "The user cancelled this start before it ran.");
      }
      this.endMessages(db, projectId, threadId, "cancelled");
      this.prune(db);
    });
  }

  private endMessages(db: DatabaseSync, projectId: string, threadId: string, state: "failed" | "cancelled"): void {
    db.prepare(`UPDATE hub_requests SET state=?, request=NULL, error='The thread was not started'
      WHERE thread_id=? AND project_id=? AND kind='message' AND state='queued' AND json_extract(request, '$.report') IS NULL
      AND coalesce(json_extract(request, '$.membershipId'), thread_id)=thread_id`).run(state, threadId, projectId);
  }

  private prune(db: DatabaseSync): void {
    db.prepare(`DELETE FROM hub_requests WHERE seq IN (SELECT seq FROM hub_requests WHERE state NOT IN ('queued','failed') OR kind='message' AND state='failed'
      ORDER BY seq DESC LIMIT -1 OFFSET ${MAX_ENDED})`).run();
    // Failed starts stay visible until dismissed, within reason.
    db.prepare(`UPDATE hub_requests SET state='dismissed' WHERE seq IN (SELECT seq FROM hub_requests WHERE state='failed' AND kind='start'
      ORDER BY seq DESC LIMIT -1 OFFSET ${MAX_QUEUED})`).run();
  }

  /** Starts no host has accepted. Read for every summary, so kept in memory. */
  starts(): WaitingStart[] {
    return this.startCache ??= this.database.use((db) => db.prepare("SELECT * FROM hub_requests WHERE kind='start' AND state IN ('queued','failed') ORDER BY seq").all().map(waitingStart));
  }

  start(threadId: string): StartState | undefined {
    return this.database.use((db) => {
      const row = db.prepare("SELECT * FROM hub_requests WHERE id=? AND kind='start'").get(threadId);
      return row && { projectId: String(row.project_id), hostId: String(row.host_id), hostAlias: String(row.host_alias), name: String(row.name), state: row.state as StartState["state"] };
    });
  }

  /** Accepted, but their hosts have not listed the threads yet. */
  starting(): WaitingStart[] {
    return this.startingCache ??= this.database.use((db) => db.prepare("SELECT * FROM hub_requests WHERE kind='start' AND state='accepted' ORDER BY seq").all().map(waitingStart));
  }

  /** Their hosts list these threads now. */
  started(threadIds: string[]): void { this.change((db) => this.markStarted(db, threadIds)); }

  /** Also a start whose receipt was lost: a report shows that its host has it, and repeating it could bring a second answer. */
  private markStarted(db: DatabaseSync, threadIds: string[]): void {
    const update = db.prepare("UPDATE hub_requests SET state='started', request=NULL WHERE id=? AND kind='start' AND state IN ('queued','accepted')");
    for (const id of threadIds) update.run(id);
  }

  /** Store reports before acknowledging them to their host. One already stored is left alone. The result of a check goes to
   * the thread that asked; the coordinator can only read it. If the receipt of a start was lost, its failure can arrive twice:
   * as the refusal of the repeated start and as a report. */
  receive(reports: ProjectThreadReport[], host: Pick<Target, "hostId" | "hostAlias">): void {
    this.change((db) => {
      for (const report of reports) {
        const check = report.summary ? undefined : this.requester(db, report.threadId);
        if (this.insertReport(db, report, host, false, check ? "delivered" : "waiting") && check && !check.answered) {
          const { id, projectId, threadId, outcome, text } = report;
          this.answer(db, id, projectId, check.requester, { threadId, name: check.name, host: host.hostAlias, outcome }, text);
        }
      }
      this.markStarted(db, reports.map(({ threadId }) => threadId));
    });
  }

  /** False if it was stored before. */
  private insertReport(db: DatabaseSync, report: ProjectThreadReport, host: Pick<Target, "hostId" | "hostAlias">, acknowledged: boolean, state: "waiting" | "delivered" = "waiting"): boolean {
    if (!changed(db.prepare(`INSERT OR IGNORE INTO hub_reports(id,host_id,host_alias,project_id,thread_id,state,acknowledged,report)
      VALUES(?,?,?,?,?,?,?,?)`).run(report.id, host.hostId, host.hostAlias, report.projectId, report.threadId, state, acknowledged ? 1 : 0, JSON.stringify(report)))) return false;
    // Only an archived or deleted project collects this many.
    const dropped = db.prepare(`DELETE FROM hub_reports WHERE seq IN (SELECT seq FROM hub_reports WHERE state='waiting' AND project_id=?
      ORDER BY seq DESC LIMIT -1 OFFSET ${MAX_WAITING_REPORTS}) AND acknowledged=1`).run(report.projectId);
    if (changed(dropped)) console.error(JSON.stringify({ type: "project_reports_dropped", count: Number(dropped.changes) }));
    return true;
  }

  /** The host has forgotten everything it reported so far, so those rows may be pruned once delivered. */
  acknowledged(hostId: string): void {
    this.database.transaction((db) => {
      db.prepare("UPDATE hub_reports SET acknowledged=1 WHERE host_id=? AND acknowledged=0").run(hostId);
      this.pruneReports(db);
    });
  }

  /** Reconcile only after hearing the authoritative full list from this connected host. */
  receivePending(hostId: string, pending: PendingProjectRequest[]): void {
    this.database.transaction((db) => {
      const existing = new Set(db.prepare("SELECT id FROM hub_pending_requests WHERE host_id=?").all(hostId).map(({ id }) => String(id)));
      const insert = db.prepare("INSERT OR IGNORE INTO hub_pending_requests(id, host_id, project_id, request) VALUES(?,?,?,?)");
      const time = new Date().toISOString();
      for (const request of pending) {
        const { threadId, projectId, membershipId, runtimeId, requestId } = request;
        const id = fingerprint([hostId, projectId, membershipId, threadId, runtimeId, requestId]);
        if (!existing.delete(id)) insert.run(id, hostId, projectId, JSON.stringify({ ...request, id, hostId, time }));
      }
      const drop = db.prepare("DELETE FROM hub_pending_requests WHERE id=?");
      for (const id of existing) drop.run(id);
    });
  }

  waitingPending(projectId: string): HubPendingRequest[] {
    return this.database.use((db) => db.prepare("SELECT request FROM hub_pending_requests WHERE project_id=? AND delivered=0 ORDER BY rowid")
      .all(projectId).map((row) => JSON.parse(String(row.request)) as HubPendingRequest));
  }

  isWaitingPending(id: string): boolean {
    return this.database.use((db) => !!db.prepare("SELECT 1 FROM hub_pending_requests WHERE id=? AND delivered=0").get(id));
  }

  pendingHeld(id: string): void {
    this.database.use((db) => db.prepare("UPDATE hub_pending_requests SET delivered=1 WHERE id=? AND delivered=0").run(id));
  }

  waitingProjects(): string[] {
    return this.database.use((db) => db.prepare("SELECT project_id FROM hub_reports WHERE state='waiting' UNION SELECT project_id FROM hub_pending_requests WHERE delivered=0").all().map((row) => String(row.project_id)));
  }

  waitingReports(projectId: string): HubReport[] {
    return this.database.use((db) => db.prepare("SELECT * FROM hub_reports WHERE state='waiting' AND project_id=? ORDER BY seq LIMIT 32").all(projectId).map(hubReport));
  }

  delivered(id: string): void {
    this.database.transaction((db) => {
      db.prepare("UPDATE hub_reports SET state='delivered' WHERE id=?").run(id);
      this.pruneReports(db);
    });
  }

  private pruneReports(db: DatabaseSync): void {
    db.prepare(`DELETE FROM hub_reports WHERE seq IN (SELECT seq FROM hub_reports WHERE state='delivered' AND acknowledged=1
      ORDER BY seq DESC LIMIT -1 OFFSET ${MAX_DELIVERED_REPORTS})`).run();
  }

  /** A thread's latest reports, oldest first. */
  threadReports(projectId: string, threadId: string): HubReport[] {
    return this.database.use((db) => db.prepare("SELECT * FROM hub_reports WHERE thread_id=? AND project_id=? ORDER BY seq DESC LIMIT ?")
      .all(threadId, projectId, READ_REPORTS).reverse().map(hubReport));
  }

  /** The latest report that is not a summary of the user's own conversation, however many of those followed it. */
  threadResult(projectId: string, threadId: string): HubReport | undefined {
    return this.database.use((db) => {
      const row = db.prepare("SELECT * FROM hub_reports WHERE thread_id=? AND project_id=? AND json_extract(report, '$.summary') IS NULL ORDER BY seq DESC LIMIT 1").get(threadId, projectId);
      return row && hubReport(row);
    });
  }

  /** Each host's threads as last seen, kept for when it is offline. */
  loadThreads(): Map<string, string> {
    return this.database.use((db) => new Map(db.prepare("SELECT host_id, threads FROM hub_threads").all().map((row) => [String(row.host_id), String(row.threads)])));
  }

  saveThreads(hostId: string, threads: string): void {
    this.database.use((db) => db.prepare("INSERT INTO hub_threads VALUES(?,?) ON CONFLICT(host_id) DO UPDATE SET threads=excluded.threads").run(hostId, threads));
  }

  private change<T>(update: (db: DatabaseSync) => T): T {
    this.startCache = this.startingCache = undefined;
    return this.database.transaction(update);
  }
}

function waitingStart(row: Record<string, unknown>): WaitingStart {
  return { threadId: String(row.thread_id), name: String(row.name), projectId: String(row.project_id), hostId: String(row.host_id),
    hostAlias: String(row.host_alias), ...(row.error === null ? {} : { error: String(row.error) }),
    ...(row.request !== null && object(JSON.parse(String(row.request)).check) ? { check: true as const } : {}),
    ...(row.requester === null ? {} : { check: true as const, requestedBy: (JSON.parse(String(row.requester)) as Requester).threadId }) };
}

function hubReport(row: Record<string, unknown>): HubReport {
  return { ...JSON.parse(String(row.report)) as ProjectThreadReport, hostId: String(row.host_id), hostAlias: String(row.host_alias) };
}
