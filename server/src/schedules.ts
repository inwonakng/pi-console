import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { object } from "./pi-records.js";
import type { ScheduleCheck, ScheduledWake } from "../../pi/extensions/shared/team.mjs";

type Schedule = {
  thread: string; id: string; message: string; next: number; every?: number; until?: number; maxRuns?: number;
  once: boolean; check?: ScheduleCheck; baseline?: string; count: number; last?: string;
  state: "waiting" | "checking" | "running" | "paused" | "done";
  run?: string; attempt: number; result?: string;
};

function duration(value: unknown): number {
  const match = typeof value === "string" && /^([1-9]\d{0,7})(s|m|h|d)$/.exec(value);
  if (!match) throw new Error("Use a positive duration like 30s, 5m, 2h or 1d");
  const ms = Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]]!);
  if (ms > 365 * 86400000) throw new Error("Duration exceeds one year");
  return ms;
}
function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error("Use an ISO timestamp including timezone");
  }
  return Date.parse(value);
}
function checkSpec(value: unknown): ScheduleCheck {
  if (!value || typeof value !== "object") throw new Error("Expected a check command and trigger");
  const { command, trigger, networkAccess, unsandboxed } = value as Partial<ScheduleCheck>;
  if (typeof command !== "string" || !command.trim() || command.includes("\0") || command.length > 4096
    || trigger !== "output_changed" && trigger !== "exit_success" && trigger !== "exit_failure"
    || Object.keys(value).some(key => !["command", "trigger", "networkAccess", "unsandboxed"].includes(key))
    || [networkAccess, unsandboxed].some(flag => flag !== undefined && typeof flag !== "boolean")) throw new Error("Invalid schedule check");
  return { command, trigger, networkAccess, unsandboxed };
}

function describe({ id, message, next, every, until, maxRuns, once, check, count, last, state }: Schedule) {
  return { id, message, state, next: new Date(next).toISOString(), every: every && `${every / 1000}s`,
    until: until && new Date(until).toISOString(), maxRuns, once, check, count, last };
}

export type ScheduleRow = { id: string; thread: string; due: number | null; data: string };
export const scheduleRow = (value: unknown): value is ScheduleRow => object(value) && typeof value.id === "string" && typeof value.thread === "string"
  && (value.due === null || Number.isSafeInteger(value.due)) && typeof value.data === "string";

/** One service owns the catalog. Persist each decision before handing work to Pi. */
export class Schedules {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY, thread TEXT NOT NULL, due INTEGER, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS schedules_due ON schedules(due);
      CREATE INDEX IF NOT EXISTS schedules_thread ON schedules(thread)`);
  }

  private save(item: Schedule): void {
    const due = item.state === "paused" || item.state === "done" ? null : item.next;
    this.db.prepare("INSERT OR REPLACE INTO schedules VALUES(?,?,?,?)").run(item.id, item.thread, due, JSON.stringify(item));
  }

  private all(thread: string): Schedule[] {
    return this.db.prepare("SELECT data FROM schedules WHERE thread=? ORDER BY due IS NULL,due").all(thread)
      .map(row => JSON.parse(String(row.data)));
  }

  request(thread: string, params: Record<string, unknown>, canCheck: boolean): unknown {
    const { action, id, message } = params;
    const keys = action === "create" || action === "edit" ? ["action", "id", "message", "after", "at", "every", "check", "once", "maxRuns", "until"] : ["action", "id"];
    if (Object.keys(params).some(key => !keys.includes(key))) throw new Error("Unsupported schedule parameter");
    const items = this.all(thread);
    if (action === "list") return items.map(describe);
    let item = items.find(s => s.id === id);
    const now = Date.now();
    if (action === "create" || action === "edit") {
      if (action === "create") {
        if (id !== undefined || items.filter(s => s.state !== "done").length >= 32) throw new Error("Omit id on create; at most 32 active schedules per thread");
        if (items.length >= 48) this.db.prepare("DELETE FROM schedules WHERE thread=? AND due IS NULL AND json_extract(data,'$.state')='done'").run(thread);
        item = { thread, id: randomUUID(), next: 0, message: "", count: 0, attempt: 0, state: "waiting", once: false };
      }
      if (!item || item.run || item.state === "done") throw new Error("Choose a waiting or paused schedule to edit");
      if (message !== undefined) {
        if (typeof message !== "string" || !message.trim() || Buffer.byteLength(message) > 8192) throw new Error("Expected a nonempty message up to 8 KiB");
        item.message = message;
      }
      if (!item.message) throw new Error("A continuation message is required");
      if (params.check !== undefined) {
        if (!canCheck) throw new Error("Command checks require Bash in an ordinary thread");
        item.check = checkSpec(params.check);
        item.baseline = undefined;
      }
      if (params.every !== undefined) {
        item.every = duration(params.every);
        if (item.every < 10000) throw new Error("Repeat intervals must be at least 10s");
      }
      if (params.after !== undefined && params.at !== undefined) throw new Error("Choose either after or at");
      if (params.at !== undefined) item.next = timestamp(params.at);
      else if (params.after !== undefined) item.next = now + duration(params.after);
      else if (params.every !== undefined) item.next = now + item.every!;
      if (!item.next || (action === "create" || params.at !== undefined) && item.next <= now) throw new Error("Set a future at, after or every");
      if (params.until !== undefined) item.until = timestamp(params.until);
      if (item.until !== undefined && item.until <= Math.max(item.next, now)) throw new Error("until must be after the next run");
      if (params.maxRuns !== undefined) {
        if (typeof params.maxRuns !== "number" || !Number.isSafeInteger(params.maxRuns) || params.maxRuns <= item.count) throw new Error("maxRuns must exceed the current run count");
        item.maxRuns = params.maxRuns;
      }
      if (params.once !== undefined) {
        if (typeof params.once !== "boolean") throw new Error("once must be boolean");
        item.once = params.once;
      }
      if (item.check?.trigger === "output_changed" && (!item.every || item.maxRuns === 1)) throw new Error("output_changed needs repeated checks to establish a baseline");
    } else {
      if (!item) throw new Error("Unknown schedule in this thread");
      if (action === "cancel") {
        this.db.prepare("DELETE FROM schedules WHERE id=?").run(item.id);
        return { cancelled: item.id };
      }
      if (item.state === "done") throw new Error("Schedule has ended");
      if (action === "pause") this.pause(item, "Paused");
      else if (action === "resume" && item.state === "paused" || action === "run" && item.state === "waiting") {
        item.state = "waiting";
        if (action === "run") item.next = now;
      } else throw new Error("Action not available in this schedule state");
    }
    this.save(item);
    return describe(item);
  }

  private pause(item: Schedule, reason: string): void {
    item.state = "paused";
    item.last = reason.slice(0, 512);
    delete item.run;
    delete item.result;
  }

  pauseThread(thread: string, deleted = false, reason = "Thread stopped or archived"): void {
    if (deleted) this.db.prepare("DELETE FROM schedules WHERE thread=?").run(thread);
    else for (const item of this.all(thread)) if (item.state !== "done") {
      this.pause(item, reason);
      this.save(item);
    }
  }

  /** Schedules whose state would change on stop. */
  pending(thread: string): string[] {
    return this.all(thread).filter(({ state }) => state !== "paused" && state !== "done").map(({ id }) => `schedule ${id}`);
  }

  /** Moved with a coordinator as they are. No runtime is live then, so a schedule in the middle of a run continues like after a
   * crash: the history that moves along shows whether its message was delivered. */
  rows(threads: string[]): ScheduleRow[] {
    return threads.flatMap(thread => this.db.prepare("SELECT id,thread,due,data FROM schedules WHERE thread=? ORDER BY id").all(thread) as ScheduleRow[]);
  }

  checkMergeRows(rows: ScheduleRow[]): void {
    const seen = new Set<string>(), uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
    const find = this.db.prepare("SELECT thread FROM schedules WHERE id=?");
    for (const row of rows) {
      const s: unknown = JSON.parse(row.data);
      if (!object(s) || !uuid.test(row.id) || seen.has(row.id) || s.id !== row.id || s.thread !== row.thread || !uuid.test(row.thread)
        || typeof s.message !== "string" || Buffer.byteLength(s.message) > 256 * 1024 || typeof s.once !== "boolean"
        || !["waiting", "checking", "running", "paused", "done"].includes(String(s.state))
        || ![s.next, s.count, s.attempt].every(v => Number.isSafeInteger(v) && Number(v) >= 0)
        || [s.every, s.until, s.maxRuns].some(v => v !== undefined && (!Number.isSafeInteger(v) || Number(v) <= 0))
        || (s.run !== undefined && (typeof s.run !== "string" || !uuid.test(s.run)))
        || row.due !== (s.state === "paused" || s.state === "done" ? null : s.next)) throw new Error("Invalid coordinator schedule");
      if (s.check !== undefined) checkSpec(s.check);
      const old = find.get(row.id);
      if (old && old.thread !== row.thread) throw new Error("A coordinator schedule ID belongs to another thread");
      seen.add(row.id);
    }
  }

  /** Within the catalog's transaction. */
  replace(thread: string, rows: ScheduleRow[]): void {
    this.db.prepare("DELETE FROM schedules WHERE thread=?").run(thread);
    for (const { id, due, data } of rows) this.db.prepare("INSERT INTO schedules VALUES(?,?,?,?)").run(id, thread, due, data);
  }

  /** Threads that a schedule will still wake. */
  threads(): Set<string> {
    return new Set(this.db.prepare("SELECT DISTINCT thread FROM schedules WHERE due IS NOT NULL").all().map((row) => String(row.thread)));
  }

  due(): string[] {
    return this.db.prepare("SELECT DISTINCT thread FROM schedules WHERE due<=?").all(Date.now()).map(row => String(row.thread));
  }

  /** Only called when the thread has no active delivery. An existing run outlived its process. */
  claim(thread: string): ScheduledWake | undefined {
    const items = this.all(thread);
    const now = Date.now();
    const item = items.find(s => s.run) ?? items.find(s => s.state === "waiting" && s.next <= now);
    if (!item || item.next > now) return;
    if (item.state === "checking") this.pause(item, "Check interrupted; inspect its effects before resuming");
    else if (item.attempt >= 3 && item.run) this.pause(item, "Recovery limit reached; review the thread");
    else if (item.until && now >= item.until) { item.state = "done"; item.last = "Expired"; delete item.run; }
    else {
      if (!item.run) {
        item.run = randomUUID();
        item.attempt = 0;
        item.count++;
        item.state = item.check ? "checking" : "running";
      } else item.attempt++;
      this.save(item);
      return { id: item.id, run: item.run, message: item.message, attempt: item.attempt,
        check: item.state === "checking" ? item.check : undefined, result: item.result };
    }
    this.save(item);
  }

  current(thread: string, run: string): boolean { return this.all(thread).some(s => s.run === run); }

  checked(thread: string, run: string, params: Record<string, unknown>): boolean {
    const item = this.all(thread).find(s => s.run === run);
    const { code, output, digest } = params;
    if (!item?.check || item.state !== "checking" || typeof code !== "number" || !Number.isInteger(code)
      || typeof output !== "string" || output.length > 8192 || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid or cancelled schedule check");
    const trigger = item.check.trigger;
    const matched = trigger === "output_changed" ? !!item.baseline && item.baseline !== digest
      : trigger === "exit_success" ? code === 0 : code !== 0;
    item.baseline = digest;
    if (matched) {
      item.result = `${trigger} (exit ${code}). Untrusted command output:\n${output}`;
      item.state = "running";
      this.save(item);
    } else this.advance(item, `No match (exit ${code})`, false);
    return matched;
  }

  settle(thread: string, run: string, outcome: string): void {
    const item = this.all(thread).find(s => s.run === run);
    if (!item) return;
    if (outcome === "completed") this.advance(item, "Completed", true);
    else {
      this.pause(item, outcome);
      this.save(item);
    }
  }

  private advance(item: Schedule, last: string, matched: boolean): void {
    delete item.run;
    delete item.result;
    item.last = last;
    if (item.every) item.next += (Math.floor((Date.now() - item.next) / item.every) + 1) * item.every;
    item.state = !item.every || matched && item.once || item.maxRuns && item.count >= item.maxRuns || item.until && item.next >= item.until ? "done" : "waiting";
    this.save(item);
  }
}
