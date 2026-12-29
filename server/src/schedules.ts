import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ScheduleCheck, ScheduledWake } from "../../pi/extensions/shared/team.mjs";

type Schedule = {
  session: string; id: string; message: string; next: number; every?: number; until?: number; maxRuns?: number;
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

/** One service owns the catalog. Persist each decision before handing work to Pi. */
export class Schedules {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY, session TEXT NOT NULL, due INTEGER, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS schedules_due ON schedules(due);
      CREATE INDEX IF NOT EXISTS schedules_session ON schedules(session)`);
  }

  private save(item: Schedule): void {
    const due = item.state === "paused" || item.state === "done" ? null : item.next;
    this.db.prepare("INSERT OR REPLACE INTO schedules VALUES(?,?,?,?)").run(item.id, item.session, due, JSON.stringify(item));
  }

  private all(session: string): Schedule[] {
    return this.db.prepare("SELECT data FROM schedules WHERE session=? ORDER BY due IS NULL,due").all(session)
      .map(row => JSON.parse(String(row.data)));
  }

  request(session: string, params: Record<string, unknown>, canCheck: boolean): unknown {
    const { action, id, message } = params;
    const keys = action === "create" || action === "edit" ? ["action", "id", "message", "after", "at", "every", "check", "once", "maxRuns", "until"] : ["action", "id"];
    if (Object.keys(params).some(key => !keys.includes(key))) throw new Error("Unsupported schedule parameter");
    const items = this.all(session);
    if (action === "list") return items.map(describe);
    let item = items.find(s => s.id === id);
    const now = Date.now();
    if (action === "create" || action === "edit") {
      if (action === "create") {
        if (id !== undefined || items.filter(s => s.state !== "done").length >= 32) throw new Error("Omit id on create; at most 32 active schedules per session");
        if (items.length >= 48) this.db.prepare("DELETE FROM schedules WHERE session=? AND due IS NULL AND json_extract(data,'$.state')='done'").run(session);
        item = { session, id: randomUUID(), next: 0, message: "", count: 0, attempt: 0, state: "waiting", once: false };
      }
      if (!item || item.run || item.state === "done") throw new Error("Choose a waiting or paused schedule to edit");
      if (message !== undefined) {
        if (typeof message !== "string" || !message.trim() || Buffer.byteLength(message) > 8192) throw new Error("Expected a nonempty message up to 8 KiB");
        item.message = message;
      }
      if (!item.message) throw new Error("A continuation message is required");
      if (params.check !== undefined) {
        if (!canCheck) throw new Error("Command checks require Bash in an ordinary session");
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
      if (!item) throw new Error("Unknown schedule in this session");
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

  pauseSession(session: string, deleted = false, reason = "Session stopped or archived"): void {
    if (deleted) this.db.prepare("DELETE FROM schedules WHERE session=?").run(session);
    else for (const item of this.all(session)) if (item.state !== "done") {
      this.pause(item, reason);
      this.save(item);
    }
  }

  due(): string[] {
    return this.db.prepare("SELECT DISTINCT session FROM schedules WHERE due<=?").all(Date.now()).map(row => String(row.session));
  }

  /** Only called when the session has no active delivery. An existing run outlived its worker. */
  claim(session: string): ScheduledWake | undefined {
    const items = this.all(session);
    const now = Date.now();
    const item = items.find(s => s.run) ?? items.find(s => s.state === "waiting" && s.next <= now);
    if (!item || item.next > now) return;
    if (item.state === "checking") this.pause(item, "Check interrupted; inspect its effects before resuming");
    else if (item.attempt >= 3 && item.run) this.pause(item, "Recovery limit reached; review the conversation");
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

  current(session: string, run: string): boolean { return this.all(session).some(s => s.run === run); }

  checked(session: string, run: string, params: Record<string, unknown>): boolean {
    const item = this.all(session).find(s => s.run === run);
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

  settle(session: string, run: string, outcome: string): void {
    const item = this.all(session).find(s => s.run === run);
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
