import { stat } from "node:fs/promises";
import type { ReportPosition } from "./catalog-storage.js";
import type { OwnedThread } from "./host-owner.js";
import { object } from "./pi-records.js";
import type { ProjectStore } from "./project-store.js";
import type { CatalogThread, ThreadCatalog } from "./thread-catalog.js";
import { CommandError } from "./thread-commands.js";
import type { ProjectThreadStore } from "./project-thread-store.js";
import { HelperUnresolved } from "./unsaved-helper.js";

/** The helper reads at most `bytes`, with a hard file-order `projectBaseline` separate from prior reports. */
export type SummaryRequest = { file: string; bytes: number; since?: string; reported: NonNullable<ReportPosition["entry"]>[]; projectBaseline?: NonNullable<ReportPosition["entry"]> };
type Summary = { entry: ReportPosition["entry"]; text?: string };
export type SummaryReply = { status: "stored" | "nothing" } | { status: "failed"; error: string };
/** Its message is for the client that asked. A provider's words can quote the thread, so only `reason` is logged. */
class SummaryFailure extends Error {
  constructor(message: string, readonly reason: string) { super(message); }
}
type Host = {
  lookup: (id: string) => OwnedThread | undefined;
  /** Run the helper process. Rejects if it or the model fails. */
  summarize: (request: SummaryRequest, signal: AbortSignal) => Promise<unknown>;
};
type Run = { record: CatalogThread; done: Promise<SummaryReply>; start: () => void };

/** Reports on conversations that no coordinator message asked for: the user's own. One at a time, by an unsaved
 * helper process that only reads the session file, so it never touches the thread. */
export class ProjectThreadSummaries {
  private readonly queue: Run[] = [];
  private readonly runs = new Map<string, Run>();

  private readonly closing = new AbortController();
  private active?: Promise<unknown>;

  private unresolved?: HelperUnresolved;

  constructor(private readonly store: ProjectThreadStore, private readonly projects: ProjectStore, private readonly catalog: ThreadCatalog, private readonly host: Host,
    private readonly save: (threadId: string, text: string, position: ReportPosition) => void) {}

  /** Stop any outstanding user-requested summary. */
  async close(): Promise<void> {
    this.closing.abort(new CommandError("thread_unavailable", "Host service is stopping"));
    for (const { start } of this.queue.splice(0)) start(); // Ends at once.
    await this.active;
  }

  /** Concurrent requests for the same membership share a helper. */
  async request(threadId: string): Promise<SummaryReply> {
    let earlier: SummaryReply | undefined;
    const record = this.available(threadId);
    await this.projects.requireActive(record.projectId!);
    for (;;) {
      const bytes = await this.size(threadId);
      this.assertMembership(record);
      this.available(threadId);
      const run = this.runs.get(threadId), queued = this.queue.findIndex((item) => item === run);
      if (queued > 0) this.queue.unshift(...this.queue.splice(queued, 1));
      if (run && !sameMembership(run.record, record)) {
        await run.done.catch(() => undefined);
        continue;
      }
      const reply = await (run ?? this.enqueue(record)).done;
      this.assertMembership(record);
      const result = earlier && reply.status === "nothing" ? earlier : reply;
      // A run that had already started may have read the file before the newest turn. Then another one is needed.
      if (!run || queued >= 0 || reply.status === "failed" || this.covered(record).some((position) => position.bytes === bytes)) return result;
      earlier = result;
    }
  }

  private enqueue(record: CatalogThread): Run {
    const threadId = record.id;
    let start!: () => void;
    const turn = new Promise<void>((resolve) => { start = resolve; });
    const done = turn.then(() => this.run(record)).finally(() => { this.runs.delete(threadId); });
    const run = { record, done, start };
    this.runs.set(threadId, run);
    this.queue.push(run);
    this.next();
    return run;
  }

  private next(): void {
    if (this.active) return;
    const run = this.queue.shift();
    if (!run) return;
    run.start();
    this.active = run.done.then(() => undefined, () => undefined).then(() => { this.active = undefined; this.next(); });
  }

  private async run(record: CatalogThread): Promise<SummaryReply> {
    const { id: threadId, projectBaseline } = record;
    const { signal } = this.closing;
    signal.throwIfAborted();
    this.assertMembership(record);
    this.available(threadId);
    try {
      if (this.unresolved) throw this.unresolved;
      const bytes = await this.size(threadId);
      // Idle until here, so these bytes end with a finished turn.
      this.assertMembership(record);
      this.available(threadId);
      if (!bytes) return { status: "nothing" };
      const lastReported = this.store.position(threadId)?.entry;
      const { entry, text } = summary(await this.host.summarize({ file: this.catalog.sessionFile(threadId), bytes, since: this.since(record),
        reported: lastReported ? [lastReported] : [], projectBaseline: projectBaseline?.entry ?? undefined }, signal));
      this.assertMembership(record);
      const position = { entry, bytes };
      if (text) this.save(threadId, text, position);
      else this.store.advance(threadId, position);

      return { status: text ? "stored" : "nothing" };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CommandError && ["thread_busy", "resource_conflict"].includes(error.code)) throw error;
      // Without proof that a helper ended, no other one starts until the service restarts.
      if (error instanceof HelperUnresolved) this.unresolved = error;
      console.error(JSON.stringify({ type: "thread_summary_failed", threadId, message: error instanceof SummaryFailure ? error.reason : message(error) }));
      return { status: "failed", error: message(error) };
    }
  }

  private assertMembership(record: CatalogThread): void {
    const now = this.catalog.find(record.id);
    if (!now || now.deleted || !sameMembership(now, record)) throw new CommandError("resource_conflict", "The thread's project membership changed");
  }

  /** Matching either file size avoids an unnecessary run; only the project baseline is a hard cutoff. */
  private covered({ id, projectBaseline }: CatalogThread): ReportPosition[] {
    return [this.store.position(id), projectBaseline].filter((position) => position !== undefined);
  }

  private since({ createdAt }: CatalogThread): string | undefined {
    const start = this.store.reportStart();
    return Date.parse(createdAt) < Date.parse(start) ? start : undefined;
  }

  /** 0 if the file is gone. */
  private size(threadId: string): Promise<number> {
    return stat(this.catalog.sessionFile(threadId)).then(({ size }) => size, (error: unknown) => {
      if (object(error) && error.code === "ENOENT") return 0;
      throw error;
    });
  }

  private available(threadId: string): CatalogThread {
    const problem = this.problem(threadId);
    if (problem) throw problem;
    return this.catalog.find(threadId)!;
  }

  private problem(threadId: string): CommandError | undefined {
    const record = this.catalog.find(threadId);
    if (!record || record.deleted) return new CommandError("thread_unavailable", "Unknown thread on this host");
    if (!record.projectId) return new CommandError("thread_unavailable", "This thread does not belong to a project");
    if (record.parentThreadId || record.role) return new CommandError("thread_unavailable", "Only a project's threads can report");
    if (record.archived) return new CommandError("thread_unavailable", "The thread is archived; unarchive it first");
    if (this.host.lookup(threadId)?.midTurn) return new CommandError("thread_busy", "The thread is still working or waiting for an answer; report when its turn has ended");
    if (this.store.unfinished(threadId)) return new CommandError("thread_busy", "The thread is working for the coordinator and reports that by itself when it is done");
  }
}

const sameMembership = (a: CatalogThread, b: CatalogThread): boolean => a.projectId === b.projectId && a.membershipId === b.membershipId;


function summary(value: unknown): Summary {
  if (object(value) && value.status === "failed" && typeof value.error === "string" && typeof value.reason === "string") throw new SummaryFailure(value.error, value.reason);
  if (!object(value) || value.status !== "done" || value.text !== undefined && (typeof value.text !== "string" || !value.text.trim())
    || value.entry !== null && (!object(value.entry) || typeof value.entry.id !== "string" || typeof value.entry.time !== "string")) throw new Error("Invalid report from the helper");
  return { entry: value.entry as Summary["entry"], ...(value.text === undefined ? {} : { text: String(value.text) }) };
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
