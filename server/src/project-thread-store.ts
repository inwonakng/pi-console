import type { DatabaseSync } from "node:sqlite";
import type { ReportPosition } from "./catalog-storage.js";
import { changed, fingerprint, type ProjectDatabase } from "./project-database.js";
import { CommandError } from "./thread-commands.js";
import { REPORT_BYTES, type CheckRequest, type ProjectThreadMessage, type ProjectThreadReport, type ProjectThreadStart } from "./project-thread-requests.js";

const MAX_UNFINISHED = 256;
const MAX_REPORTS = 1000;
/** Finished rows keep only their ID and fingerprint, so a late retry is still recognized. */
const MAX_FINISHED = 10_000;
const REPORT_PAGE = 32;

export type Delivery = { id: string; threadId: string } & (
  | { kind: "start"; request: ProjectThreadStart }
  | { kind: "message"; request: ProjectThreadMessage }
);

/** Accepted starts and messages, and reports and check requests waiting for the hub.
 *
 * A delivery is `pending` until its thread holds the message, `delivered` until that turn is
 * reported, then `finished`; `failed` means it can never be delivered. */
export class ProjectThreadStore {
  constructor(private readonly database: ProjectDatabase) {}

  /** Store a request once. Repeating it returns quietly; its receipt means only "stored". */
  accept(delivery: Delivery): void {
    const digest = fingerprint([delivery.kind, delivery.request]);
    this.database.transaction((db) => {
      if (this.known(db, delivery.id, digest)) return;
      const unfinished = db.prepare("SELECT count(*) AS n FROM deliveries WHERE state IN ('pending','delivered')").get()!;
      if (Number(unfinished.n) >= MAX_UNFINISHED) throw new CommandError("queue_limit", `This host already has ${MAX_UNFINISHED} unfinished thread requests`);
      db.prepare("INSERT INTO deliveries(id,kind,thread_id,fingerprint,state,request) VALUES(?,?,?,?,'pending',?)")
        .run(delivery.id, delivery.kind, delivery.threadId, digest, JSON.stringify(delivery.request));
    });
  }

  /** True for a repeat, so callers can answer it without checking conditions that may have changed since. */
  accepted(delivery: Delivery): boolean {
    return this.database.use((db) => this.known(db, delivery.id, fingerprint([delivery.kind, delivery.request])));
  }

  private known(db: DatabaseSync, id: string, digest: string): boolean {
    const row = db.prepare("SELECT fingerprint, state, error FROM deliveries WHERE id=?").get(id);
    if (!row) return false;
    if (row.fingerprint !== digest) throw new CommandError("command_conflict", "This ID was used for a different thread request");
    if (row.state === "failed") throw new CommandError("resource_unavailable", String(row.error));
    return true;
  }

  /** The accepted start while its thread is still to be created. */
  starting(threadId: string): ProjectThreadStart | undefined {
    return this.database.use((db) => {
      const row = db.prepare("SELECT request FROM deliveries WHERE id=? AND kind='start' AND state='pending'").get(threadId);
      return row && JSON.parse(String(row.request)) as ProjectThreadStart;
    });
  }

  /** Oldest first, so a thread receives its messages in order. */
  pending(): Delivery[] {
    return this.database.use((db) => db.prepare("SELECT id, kind, thread_id, request FROM deliveries WHERE state='pending' ORDER BY seq").all()
      .map((row) => ({ id: String(row.id), kind: row.kind, threadId: String(row.thread_id), request: JSON.parse(String(row.request)) }) as Delivery));
  }

  isPending(id: string): boolean {
    return this.database.use((db) => !!db.prepare("SELECT 1 FROM deliveries WHERE id=? AND state='pending'").get(id));
  }

  /** Messages a thread holds whose turn has not been reported. */
  unreported(threadId: string): string[] {
    return this.database.use((db) => db.prepare("SELECT id FROM deliveries WHERE state='delivered' AND thread_id=? ORDER BY seq").all(threadId).map((row) => String(row.id)));
  }

  /** Whether the thread still has a request to take or to answer. */
  unfinished(threadId: string): boolean {
    return this.database.use((db) => !!db.prepare("SELECT 1 FROM deliveries WHERE state IN ('pending','delivered') AND thread_id=? LIMIT 1").get(threadId));
  }

  unreportedThreads(): string[] {
    return this.database.use((db) => db.prepare("SELECT DISTINCT thread_id FROM deliveries WHERE state='delivered'").all().map((row) => String(row.thread_id)));
  }

  delivered(id: string): boolean {
    return this.database.use((db) => changed(db.prepare("UPDATE deliveries SET state='delivered', request=NULL WHERE id=? AND state IN ('pending','delivered')").run(id)));
  }

  /** Checks the thread requested that the hub has not collected yet. */
  uncollectedChecks(threadId: string): number {
    return this.database.use((db) => Number(db.prepare("SELECT count(*) AS n FROM reports WHERE json_extract(report, '$.check') IS NOT NULL AND json_extract(report, '$.threadId')=?").get(threadId)!.n));
  }

  /** The caller gets the interruption directly. Do not replay these deliveries or synthesize reports for them. Results of checks
   * that the thread does not hold yet stay pending. */
  interrupt(threadId: string): void {
    this.database.transaction((db) => {
      db.prepare("UPDATE deliveries SET state='finished', request=NULL WHERE thread_id=? AND state IN ('pending','delivered') AND json_extract(request, '$.report') IS NULL").run(threadId);
      this.prune(db);
    });
  }

  /** A retry the thread is about to take. Its turn is reported like one after a message. */
  retrying(id: string, threadId: string): void {
    this.database.use((db) => db.prepare("INSERT INTO deliveries(id,kind,thread_id,fingerprint,state) VALUES(?,'retry',?,'','delivered')").run(id, threadId));
  }

  /** The thread refused the retry. */
  withdraw(id: string): void { this.database.use((db) => db.prepare("DELETE FROM deliveries WHERE id=? AND kind='retry'").run(id)); }

  /** A delivery that can never succeed. Its report tells the hub why. */
  fail(id: string, error: string, report?: ProjectThreadReport): void {
    this.database.transaction((db) => {
      if (!changed(db.prepare("UPDATE deliveries SET state='failed', request=NULL, error=? WHERE id=? AND state='pending'").run(error.slice(0, 512), id))) return;
      if (report) this.insertReport(db, report);
      this.prune(db);
    });
  }

  /** The one way to store a report. It also finishes the deliveries whose turn it covers, or moves the thread's position. */
  report(report: ProjectThreadReport, covers: string[] = [], position?: ReportPosition): void {
    this.database.transaction((db) => {
      this.finishAll(db, covers);
      this.insertReport(db, report);
      if (position) this.setPosition(db, report.threadId, position);
    });
  }

  /** Store a thread's request for a check once. */
  requestCheck(request: CheckRequest): void {
    this.database.transaction((db) => {
      if (db.prepare("SELECT 1 FROM reports WHERE id=?").get(request.id)) return;
      const waiting = db.prepare("SELECT count(*) AS n FROM reports WHERE json_extract(report, '$.check') IS NOT NULL").get()!;
      if (Number(waiting.n) >= MAX_UNFINISHED) throw new CommandError("queue_limit", `This host already has ${MAX_UNFINISHED} checks waiting for the hub`);
      this.insertReport(db, request);
    });
  }

  position(threadId: string): ReportPosition | undefined {
    return this.database.use((db) => {
      const row = db.prepare("SELECT entry_id, entry_time, bytes FROM report_positions WHERE thread_id=?").get(threadId);
      return row && { entry: row.entry_id === null ? null : { id: String(row.entry_id), time: String(row.entry_time) }, bytes: Number(row.bytes) };
    });
  }

  /** Move a position without a report: there was nothing to report. */
  advance(threadId: string, position: ReportPosition): void { this.database.use((db) => this.setPosition(db, threadId, position)); }

  private setPosition(db: DatabaseSync, threadId: string, { entry, bytes }: ReportPosition): void {
    db.prepare("INSERT OR REPLACE INTO report_positions(thread_id, entry_id, entry_time, bytes) VALUES(?,?,?,?)")
      .run(threadId, entry?.id ?? null, entry?.time ?? null, bytes);
  }

  /** When this database began to keep positions. In older threads, everything before it counts as reported, also after the file was lost. */
  reportStart(): string { return this.database.use((db) => String(db.prepare("SELECT time FROM report_start").get()!.time)); }

  /** Close deliveries that need no report. */
  finish(ids: string[]): void { this.database.transaction((db) => this.finishAll(db, ids)); }

  private finishAll(db: DatabaseSync, ids: string[]): void {
    const finish = db.prepare("UPDATE deliveries SET state='finished' WHERE id=? AND state='delivered'");
    for (const id of ids) finish.run(id);
    this.prune(db);
  }

  private prune(db: DatabaseSync): void {
    db.prepare(`DELETE FROM deliveries WHERE seq IN (SELECT seq FROM deliveries WHERE state IN ('finished','failed')
      ORDER BY seq DESC LIMIT -1 OFFSET ${MAX_FINISHED})`).run();
  }

  private insertReport(db: DatabaseSync, report: ProjectThreadReport | CheckRequest): void {
    db.prepare("INSERT INTO reports(id, report) VALUES(?,?)").run(report.id, JSON.stringify(report));
    // Only a hub that never collects reaches this; its oldest reports are the least useful. A thread waits for its check.
    const dropped = db.prepare(`DELETE FROM reports WHERE seq IN (SELECT seq FROM reports WHERE json_extract(report, '$.check') IS NULL ORDER BY seq DESC LIMIT -1 OFFSET ${MAX_REPORTS})`).run();
    if (changed(dropped)) console.error(JSON.stringify({ type: "project_reports_dropped", count: Number(dropped.changes) }));
  }

  /** Oldest unacknowledged reports and check requests. */
  reports(): { reports: (ProjectThreadReport | CheckRequest)[]; more: boolean } {
    return this.database.use((db) => {
      const rows = db.prepare("SELECT report FROM reports ORDER BY seq LIMIT ?").all(REPORT_PAGE + 1);
      return { reports: rows.slice(0, REPORT_PAGE).map((row) => JSON.parse(String(row.report)) as ProjectThreadReport | CheckRequest), more: rows.length > REPORT_PAGE };
    });
  }

  /** The hub has stored these. Unknown IDs were acknowledged before. */
  acknowledge(ids: string[]): void {
    this.database.transaction((db) => {
      const remove = db.prepare("DELETE FROM reports WHERE id=?");
      for (const id of ids) remove.run(id);
    });
  }
}

/** Keep the start of a long report and say that it was cut. */
export function reportText(text: string, limit = REPORT_BYTES): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const marker = `\n\n[Report truncated: ${bytes.length} bytes in total]`;
  if (limit < marker.length) return "";
  // Decoding in stream mode leaves out a character cut in half.
  return new TextDecoder().decode(bytes.subarray(0, limit - marker.length), { stream: true }) + marker;
}

/** Fit a follow-up in the remaining space without trimming any earlier reply. */
export function appendReportText(text: string, followUp: string): string {
  return followUp ? text + reportText(`${text ? "\n\n" : ""}${followUp}`, REPORT_BYTES - Buffer.byteLength(text)) : text;
}
