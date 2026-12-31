import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { changed, fingerprint, type ProjectDatabase } from "./project-database.js";
import { cut, DeliveryRepository, type RemoteState, type Source } from "./project-delivery-git.js";
import type { DeliveryPolicy } from "./project-definition.js";
import type { HubReport } from "./hub-store.js";
import type { ProjectThread } from "./project-hub.js";
import type { ProjectStore } from "./project-store.js";
import { privateDirectory } from "./catalog-storage.js";
import { object } from "./pi-records.js";
import { checkTexts, REPORT_BYTES, validThreadBranch, type ProjectThreadStart } from "./project-thread-requests.js";
import { CommandError } from "./thread-commands.js";

const MAX_SOURCES = 16;
const MESSAGE_BYTES = 16 * 1024;
const RESULT_BYTES = 8 * 1024;
const CONFIRM_MS = 60_000;
/** More than the note that a report was cut takes. With less room left, a later reply is dropped without one. */
const CUT_BYTES = 256;
/** How long a push that was never answered may still arrive, as for thread branches. */
const ARRIVAL_MS = 10 * 60_000;
/** Of each project. Older branches are no longer shown as merged. */
const MAX_LANDED = 500;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type LandedSource = Source & { deleted?: true };
/** `open` until it lands or is given up. `landing` is saved before the push, and stays while its outcome is unknown. */
type Delivery = {
  id: string; projectId: string; state: "open" | "landing" | "landed";
  repo: string; target: string; base: string; candidate: string;
  /** Holds the candidate on the remote, for the check and for the user to look at. */
  ref: string;
  policy: DeliveryPolicy; message: string; sources: LandedSource[];
  stat: string; diff: string; diffBytes: number;
  verification: { threadId: string; host: string; run: string };
  /** When the last push of a `landing` delivery began. */
  pushedAt?: string;
};
type Verification = { status: "waiting" | "passed" | "failed"; reportId?: string; text?: string };

/** Deliveries in projects.sqlite. They move with the hub, so branches stay marked as merged and open ones can continue. */
export class DeliveryStore {
  constructor(private readonly database: ProjectDatabase) {}

  save(delivery: Delivery): void {
    this.database.transaction((db) => {
      db.prepare(`INSERT INTO hub_deliveries(id,project_id,state,delivery) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state, delivery=excluded.delivery`).run(delivery.id, delivery.projectId, delivery.state, JSON.stringify(delivery));
      db.prepare(`DELETE FROM hub_deliveries WHERE seq IN (SELECT seq FROM hub_deliveries WHERE state='landed' AND project_id=?
        ORDER BY seq DESC LIMIT -1 OFFSET ${MAX_LANDED})`).run(delivery.projectId);
    });
  }

  remove(id: string): boolean { return this.database.use((db) => changed(db.prepare("DELETE FROM hub_deliveries WHERE id=?").run(id))); }

  list(projectId: string): Delivery[] {
    return this.database.use((db) => db.prepare("SELECT delivery FROM hub_deliveries WHERE project_id=? ORDER BY seq").all(projectId)
      .map((row) => JSON.parse(String(row.delivery)) as Delivery));
  }

  /** Marks what landed. Only the exact commit counts, so work published afterwards is not merged. */
  mark<T extends ProjectThread>(projectId: string, threads: T[]): T[] {
    if (!threads.some(({ branches }) => branches)) return threads;
    const key = (threadId: string, ref: string, commit: string) => `${threadId} ${ref} ${commit}`;
    const landed = new Map(this.list(projectId).filter(({ state }) => state === "landed")
      .flatMap(({ sources }) => sources.map((source) => [key(source.threadId, source.ref, source.commit), source] as const)));
    return landed.size ? threads.map((thread) => ({ ...thread, ...(thread.branches ? { branches: thread.branches.map((branch) => {
      const source = landed.get(key(thread.threadId, branch.ref, branch.commit));
      return source ? { ...branch, merged: true, ...(source.deleted ? { deleted: true as const } : {}) } : branch;
    }) } : {}) })) : threads;
  }
}

/** Rows copied from another hub. */
export function validateDelivery(row: Record<string, unknown>): void {
  const value: unknown = JSON.parse(String(row.delivery));
  if (!object(value) || value.id !== row.id || value.projectId !== row.project_id || value.state !== row.state || !["open", "landing", "landed"].includes(String(row.state))
    || ![value.repo, value.target, value.ref, value.policy, value.message, value.stat, value.diff].every((item) => typeof item === "string")
    || ![value.base, value.candidate].every((item) => typeof item === "string" && OID.test(item))
    || !String(value.target).startsWith("refs/heads/") || !validThreadBranch(value.ref) && !(value.ref === "" && value.state === "landed")
    || value.state === "landing" && Number.isNaN(Date.parse(String(value.pushedAt)))
    || !object(value.verification) || typeof value.verification.threadId !== "string" || typeof value.verification.host !== "string" || typeof value.verification.run !== "string"
    || !Array.isArray(value.sources) || !value.sources.every((source) => object(source) && typeof source.commit === "string" && OID.test(source.commit)
      && validThreadBranch(source.ref) && [source.threadId, source.name].every((item) => typeof item === "string"))) throw new Error("Invalid project delivery");
}

type Hub = {
  threads: (projectId: string) => ProjectThread[];
  /** The latest result of a thread, not counting summaries of the user's own conversation. */
  result: (projectId: string, threadId: string) => HubReport | undefined;
  host: (name?: string) => { hostId: string; alias: string };
  /** Start a check thread whose result goes to the coordinator. */
  verify: (start: ProjectThreadStart, host: { hostId: string; alias: string }, topicId?: number) => void;
  /** Throws while this host may not act as the hub. */
  assertActive: () => void;
  /** `thread_stop` without force. The thread's host refuses if it is viewed, working or has unpublished work. */
  stop: (projectId: string, threadId: string) => Promise<unknown>;
};

function fail(message: string): never { throw new CommandError("invalid_command", message); }
/** The inputs changed since they were combined and verified. */
class Stale extends CommandError { constructor(message: string) { super("resource_conflict", message); } }
const STILL_ARRIVING = "a push of the combined commit got no clear answer and can still arrive. Land it again to find out, or try again in ten minutes.";
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The coordinator's `project_merge`: combine published commits on the remote's default branch, have the result checked, and
 * land exactly that commit. This service only runs fixed Git commands; the check runs in a thread, like any other work. */
export class ProjectDelivery {
  private readonly busy = new Set<string>();
  private readonly directory: string;
  private directoryReady?: Promise<void>;

  /** Temporary repositories go below projects/, which sandboxed Bash cannot write, however wide its writable paths are. */
  constructor(private readonly store: DeliveryStore, private readonly projects: ProjectStore, serviceRoot: string, private readonly hub: Hub) {
    this.directory = join(serviceRoot, "projects", ".deliveries");
  }

  private async use<T>(repo: string, signal: AbortSignal | undefined, run: (repository: DeliveryRepository) => Promise<T>): Promise<T> {
    // A crash can leave some behind.
    this.directoryReady ??= rm(this.directory, { recursive: true, force: true }).then(() => privateDirectory(this.directory));
    try { await this.directoryReady; }
    catch (error) { this.directoryReady = undefined; throw error; }
    return DeliveryRepository.use(this.directory, repo, signal, run);
  }

  async request(projectId: string, { action, ...params }: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (action === "status") return this.status(projectId);
    if (this.busy.has(projectId)) throw new CommandError("thread_busy", "Another delivery operation of this project is still running");
    this.hub.assertActive();
    this.busy.add(projectId);
    try {
      if (action === "prepare") return await this.prepare(projectId, params, signal);
      const delivery = this.store.list(projectId).find(({ id }) => id === params.deliveryId);
      if (!delivery) throw new CommandError("resource_unavailable", "Unknown delivery; it may have been cancelled or replaced");
      if (action === "cancel") return await this.cancel(delivery, signal);
      if (action !== "review" && action !== "land") fail("Unknown delivery action");
      if (delivery.state === "landed") return { status: "landed", ...summary(delivery), cleanup: await this.cleanUp(delivery) };
      try { return action === "review" ? await this.review(delivery, signal) : await this.land(delivery, params.approval, signal); }
      catch (error) {
        if (!(error instanceof Stale)) throw error;
        if (await this.undecided(delivery)) throw new CommandError("resource_conflict", `${error.message} The delivery stays open, because ${STILL_ARRIVING}`);
        throw new CommandError("resource_conflict", `${error.message} Nothing was landed and this delivery is closed. Prepare it again to combine and verify the current state.${await this.discard(delivery)}`);
      }
    } finally { this.busy.delete(projectId); }
  }

  private status(projectId: string) {
    const deliveries = this.store.list(projectId);
    return { open: deliveries.filter(({ state }) => state !== "landed").map((delivery) => ({ ...summary(delivery), verification: { ...delivery.verification, status: this.verification(delivery).status },
      ...(delivery.state === "landing" ? { note: "A push was started and its outcome is unknown. Land again to find out." } : {}) })),
    landed: deliveries.filter(({ state }) => state === "landed").slice(-5).map(summary) };
  }

  private async prepare(projectId: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const project = await this.projects.requireActive(projectId);
    const { repo, message, topicId } = params;
    if (project.delivery === "manual") return { status: "manual", message: "The project's delivery policy is manual: work is only published. Tell the user which commits are ready to land." };
    if (typeof repo !== "string" || !project.repos.includes(repo)) throw new CommandError("resource_unavailable", "The repository is not part of this project");
    if (typeof message !== "string" || !message.trim() || message.includes("\0") || Buffer.byteLength(message) > MESSAGE_BYTES) fail("A commit message of at most 16 KiB describing the combined change is required");
    if (topicId !== undefined && !Number.isSafeInteger(topicId)) fail("Invalid topic");
    const { run, expect } = checkTexts(params);
    const host = this.hub.host(params.host === undefined ? undefined : String(params.host));
    const open = this.store.list(projectId).find((delivery) => delivery.repo === repo && delivery.state !== "landed");
    if (open) throw new CommandError("resource_conflict", `Delivery ${open.id} for this repository is still open. Land or cancel it first.`);
    const sources = this.sources(projectId, repo, params.sources);
    const id = randomUUID();
    const base = { id, projectId, repo, policy: project.delivery, message: message.trim(), sources };
    return this.use(repo, signal, async (repository) => {
      const remote = await repository.remote(sources.map(({ ref }) => ref));
      assertSources(remote, sources);
      await repository.fetch(new Map([[remote.target, remote.base], ...sources.map(({ ref, commit }) => [ref, commit] as const)]));
      const merged = await Promise.all(sources.map(({ commit }) => repository.contains(remote.base, commit)));
      if (merged.every(Boolean)) {
        // Someone landed them already. Only the bookkeeping is left.
        const delivery: Delivery = { ...base, state: "landed", target: remote.target, base: remote.base, candidate: remote.base, ref: "", stat: "", diff: "", diffBytes: 0,
          verification: { threadId: "", host: "", run: "" } };
        this.store.save(delivery);
        return { status: "already landed", ...summary(delivery), cleanup: await this.cleanUp(delivery) };
      }
      const trailers = [...new Set(sources.map(({ threadId }) => `Ubipi-Thread: ${threadId}`))].join("\n");
      const result = await repository.combine(remote.base, sources, `${base.message}\n\n${trailers}`);
      if ("files" in result) return { status: "conflict", repo, base: remote.base, conflict: result, message: "Nothing was pushed. Have a thread resolve this on top of the default branch and publish, then prepare again." };
      const slug = project.name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "") || "project";
      const threadId = randomUUID();
      const delivery: Delivery = { ...base, state: "open", target: remote.target, base: remote.base, candidate: result.commit, ref: `refs/heads/ubipi/${slug}/delivery-${id.slice(-8)}`,
        stat: result.stat, diff: result.diff, diffBytes: result.diffBytes, verification: { threadId, host: host.alias, run } };
      signal.throwIfAborted();
      this.hub.assertActive();
      this.store.save(delivery);
      try {
        await repository.publish(delivery.ref, delivery.candidate);
        this.hub.verify({ threadId, projectId, repo, name: threadName(`Verify: ${base.message.split("\n", 1)[0]}`), task: verificationTask(delivery, run, expect),
          check: { ref: delivery.ref, commit: delivery.candidate } }, host, topicId as number | undefined);
      } catch (error) {
        throw new CommandError("resource_unavailable", `${errorText(error)} Nothing was landed.${await this.discard(delivery)}`);
      }
      return { status: "verifying", ...summary(delivery), stat: delivery.stat, verification: delivery.verification };
    });
  }

  /** Threads of other projects are as unknown as missing ones. */
  private sources(projectId: string, repo: string, value: unknown): Source[] {
    if (!Array.isArray(value) || !value.length || value.length > MAX_SOURCES) fail(`Name 1 to ${MAX_SOURCES} published commits`);
    const threads = this.hub.threads(projectId);
    const sources = value.map((source: unknown): Source => {
      if (!object(source) || typeof source.commit !== "string" || !OID.test(source.commit)) fail("Each source needs its thread and the full ID of the published commit");
      const thread = threads.find(({ threadId, check, managed }) => threadId === source.threadId && managed && !check);
      const branch = thread?.branches?.find((branch) => branch.repo === repo && branch.commit === source.commit && !branch.deleted
        // A host reports these. Nothing outside ubipi/ is a thread's branch, whatever its record says.
        && validThreadBranch(branch.ref));
      if (!thread || !branch) throw new CommandError("resource_unavailable", `No thread ${String(source.threadId).slice(0, 64)} of this project currently publishes ${source.commit} to this repository`);
      return { threadId: thread.threadId, name: thread.name, ref: branch.ref, commit: branch.commit };
    });
    if (new Set(sources.map(({ ref }) => ref)).size !== sources.length) fail("Name each branch once");
    return sources;
  }

  /** Passes only if the report completed and its last line is the verdict for this very commit, without any other verdict. Later
   * replies are appended to a report. One that is nearly full can have been cut, even without a marker, so it never passes. */
  private verification({ projectId, candidate, verification: { threadId } }: Delivery): Verification {
    const report = this.hub.result(projectId, threadId);
    if (!report || /\d+ background command\(s\) still running$/.test(report.text)) return { status: "waiting" };
    const lines = report.text.trimEnd().split("\n");
    const passed = report.outcome === "completed" && Buffer.byteLength(report.text) <= REPORT_BYTES - CUT_BYTES && lines.pop() === `VERDICT: PASS ${candidate}`
      && !lines.some((line) => /^[\W\d_]*verdict\W*:|\bverdict\W+fail/i.test(line));
    return { status: passed ? "passed" : "failed", reportId: report.id, text: report.text };
  }

  private async assertCurrent(delivery: Delivery, remote: RemoteState): Promise<void> {
    if (remote.target !== delivery.target) throw new Stale(`The default branch is now ${remote.target}.`);
    if (remote.base !== delivery.base) throw new Stale(`${delivery.target} moved from ${delivery.base} to ${remote.base}.`);
    if (remote.heads.get(delivery.ref) !== delivery.candidate) throw new Stale("The branch of the combined commit was changed or deleted.");
    assertSources(remote, delivery.sources);
    const project = await this.projects.requireActive(delivery.projectId);
    if (!project.repos.includes(delivery.repo)) throw new Stale("The repository is no longer part of this project.");
    const threads = this.hub.threads(delivery.projectId);
    if (delivery.sources.some(source => !threads.some(t => t.threadId === source.threadId && t.managed && !t.offline))) {
      throw new Stale("A source thread is no longer managed or online.");
    }
    if (project.delivery !== delivery.policy) throw new Stale(`The delivery policy changed from ${delivery.policy} to ${project.delivery}.`);
  }

  private requireVerified(delivery: Delivery): Verification & { reportId: string; text: string } {
    const { status, reportId, text } = this.verification(delivery);
    if (status === "waiting" || !reportId || text === undefined) throw new CommandError("resource_unavailable", `The check in thread ${delivery.verification.threadId} has not reported yet. Its result arrives as a message.`);
    if (status === "failed") throw new CommandError("resource_conflict", `The check did not confirm ${delivery.candidate}, so it cannot be landed. Read thread ${delivery.verification.threadId}, cancel this delivery, have the problem fixed and prepare again.`);
    return { status, reportId, text };
  }

  /** Everything the user approves, named by one value. */
  private approval({ id, projectId, repo, target, base, candidate, policy, sources }: Delivery, reportId: string): string {
    return fingerprint([id, projectId, repo, target, base, candidate, policy, sources.map(({ threadId, ref, commit }) => [threadId, ref, commit]), reportId]);
  }

  /** Checked before the user is asked, so that nobody approves what cannot land. */
  private async review(delivery: Delivery, signal: AbortSignal): Promise<unknown> {
    const verified = await this.use(delivery.repo, signal, async (repository) => {
      const remote = await repository.remote([delivery.ref, ...delivery.sources.map(({ ref }) => ref)]);
      if (await landedOn(repository, remote, delivery)) return;
      const verified = this.requireVerified(delivery);
      await this.assertCurrent(delivery, remote);
      return verified;
    });
    if (!verified) return this.finish(delivery);
    const { reportId, text } = verified;
    const { policy, message, stat, diff, diffBytes, verification: { host, run } } = delivery;
    return { status: "ready", policy, ...summary(delivery), candidateBranch: delivery.ref, message, stat, diff, diffBytes,
      verification: { host, run: cut(run, RESULT_BYTES), text: cut(text, RESULT_BYTES), trimmed: Buffer.byteLength(text) > RESULT_BYTES || Buffer.byteLength(run) > RESULT_BYTES },
      ...(policy === "auto" ? {} : { approval: this.approval(delivery, reportId) }) };
  }

  private async land(delivery: Delivery, approval: unknown, signal: AbortSignal): Promise<unknown> {
    const { repo, target, base, candidate, sources } = delivery;
    const refs = [delivery.ref, ...sources.map(({ ref }) => ref)];
    await this.use(repo, signal, async (repository) => {
      const first = await repository.remote(refs);
      // An earlier push may have arrived, or someone else merged it.
      if (await landedOn(repository, first, delivery)) return;
      const { reportId } = this.requireVerified(delivery);
      if (delivery.policy !== "auto" && approval !== this.approval(delivery, reportId)) throw new CommandError("permission_denied", "The user has not approved exactly this change");
      await this.assertCurrent(delivery, first);
      await repository.fetch(new Map([[delivery.ref, candidate]]));
      if (!await repository.contains(candidate, base)) throw new Stale("The combined commit does not continue the default branch.");
      // Last look, right before the push. The lease covers the default branch from here on. Git cannot lock the source branches,
      // so one that moves now lands as reviewed, and its newer commit is left alone below.
      await this.assertCurrent(delivery, await repository.remote(refs));
      this.hub.assertActive();
      signal.throwIfAborted();
      this.store.save({ ...delivery, state: "landing", pushedAt: new Date().toISOString() });
      // Not cut short by Stop, which would leave the outcome open.
      const pushed = await repository.land(target, candidate, base, AbortSignal.timeout(CONFIRM_MS * 2));
      const unknown = (reason: string) => new CommandError("resource_unavailable", `${reason} It is not known whether ${candidate} landed on ${target}. Nothing was cleaned up, and the delivery stays open. Land again to find out; that never pushes anything but this commit.`);
      const after = await repository.remote(refs, AbortSignal.timeout(CONFIRM_MS)).catch(() => { throw unknown("The remote could not be read after the push."); });
      if (after.target !== target) throw unknown(`The default branch changed to ${after.target} during the push.`);
      if (after.base === candidate) return;
      if (after.base === base) {
        if (pushed === "accepted") throw unknown(`The remote accepted the push but still shows ${base}.`);
        // An earlier push without an answer is not settled by the refusal of this one.
        if (pushed === "unknown" || delivery.state === "landing") throw unknown(pushed === "unknown" ? "The push got no clear answer." : "The remote refused this push, but an earlier one got no clear answer.");
        this.store.save(delivery);
        throw new CommandError("resource_unavailable", `The remote did not accept the push to ${target}, for example because of branch protection or missing permission. It has not landed. Tell the user; land again to retry.`);
      }
      // Someone may have continued from it already.
      if (await landedOn(repository, after, delivery, AbortSignal.timeout(CONFIRM_MS)).catch(() => { throw unknown("The default branch is moving."); })) return;
      throw new Stale(`${target} moved to ${after.base} before the push arrived.`);
    });
    return this.finish(delivery);
  }

  /** The default branch contains the combined commit. The check is named, because someone else can have merged it without one. */
  private async finish({ pushedAt: _pushedAt, ...delivery }: Delivery): Promise<unknown> {
    const result: Delivery = { ...delivery, state: "landed", diff: "" };
    this.store.save(result);
    return { status: "landed", ...summary(result), verification: this.verification(result).status, cleanup: await this.cleanUp(result) };
  }

  /** Whether an unanswered push may still take effect, or just did. The lease stops it once the branch is anywhere else. */
  private async undecided({ projectId, id }: Delivery): Promise<boolean> {
    const delivery = this.store.list(projectId).find((item) => item.id === id);
    if (delivery?.state !== "landing") return false;
    return this.use(delivery.repo, undefined, async (repository) => {
      const remote = await repository.remote([delivery.target]);
      return await landedOn(repository, remote, delivery)
        || remote.heads.get(delivery.target) === delivery.base && Date.now() - Date.parse(delivery.pushedAt!) < ARRIVAL_MS;
    }).catch(() => true);
  }

  /** After a confirmed landing. Failures are reported per branch, never thrown, and landing again repeats the cleanup. */
  private async cleanUp(delivery: Delivery): Promise<unknown> {
    const { projectId, repo, sources } = delivery;
    const cleaned = sources.map((source) => ({ ...source }));
    const branches = new Map<string, string>();
    const threads = this.hub.threads(projectId);
    const find = (threadId: string) => threads.find((thread) => thread.threadId === threadId);
    let candidate = delivery.ref ? "kept: the remote could not be read" : undefined;
    // The landing is already certain, so Stop does not leave this half done.
    await this.use(repo, undefined, async (repository) => {
      const { target, base, heads } = await repository.remote([...(delivery.ref ? [delivery.ref] : []), ...sources.map(({ ref }) => ref)]);
      await repository.fetch(new Map([[target, base]]));
      const remove = async (ref: string, commit: string): Promise<string> => {
        if (!validThreadBranch(ref)) return "kept: it is not a branch under ubipi/";
        const head = heads.get(ref);
        if (head === undefined) return "deleted";
        if (head !== commit) return `kept: it moved to ${head}, which is not merged`;
        // The record alone is not enough to delete: the default branch must still have this very commit.
        if (!await repository.contains(base, commit)) return `kept: ${target} does not contain ${commit}`;
        return repository.delete(ref, commit).then(() => "deleted", () => "kept: the remote did not delete it");
      };
      if (delivery.ref) candidate = await remove(delivery.ref, delivery.candidate);
      for (const source of cleaned) {
        const thread = find(source.threadId);
        const moved = heads.has(source.ref) && heads.get(source.ref) !== source.commit;
        const outcome = moved ? await remove(source.ref, source.commit) : !thread?.managed ? "kept: independent thread"
          : !settled(thread) ? `kept: the thread is ${thread.offline ? "offline" : "still in use"} (${thread.status})` : await remove(source.ref, source.commit);
        branches.set(source.ref, outcome);
        if (outcome === "deleted") source.deleted = true;
      }
    }).catch((error: unknown) => { for (const { ref } of cleaned) if (!branches.has(ref)) branches.set(ref, `kept: ${errorText(error)}`); });
    if (cleaned.some(({ deleted }, index) => deleted !== sources[index]!.deleted)) this.store.save({ ...delivery, sources: cleaned });
    const stopped = new Map<string, string>();
    for (const threadId of new Set(sources.map(({ threadId }) => threadId))) stopped.set(threadId, await this.stopFinished(projectId, threadId, cleaned, branches));
    return { ...(candidate ? { candidateBranch: candidate } : {}),
      sources: cleaned.map(({ threadId, ref, commit }) => ({ threadId, ref, commit, branch: branches.get(ref), thread: stopped.get(threadId) })) };
  }

  /** The thread's own host has the last word on what only it knows: viewers and unpublished work. */
  private async stopFinished(projectId: string, threadId: string, sources: LandedSource[], branches: Map<string, string>): Promise<string> {
    const thread = this.hub.threads(projectId).find((thread) => thread.threadId === threadId);
    if (!thread) return "unknown";
    if (thread.status === "Stopped" || thread.archived) return "already stopped";
    if (!thread.managed) return "left alone: independent thread";
    if (thread.pinned) return "left alone: it is pinned";
    // Stopping would pause its schedules without asking.
    if (thread.scheduled !== false) return thread.scheduled ? "left alone: it has a schedule" : "left alone: its host does not say whether it has schedules";
    if (!settled(thread)) return `left alone: it is ${thread.offline ? "offline" : "still in use"} (${thread.status})`;
    if (sources.some((source) => source.threadId === threadId && branches.get(source.ref) !== "deleted")
      || thread.branches?.some(({ merged }) => !merged)) return "left alone: it has a branch that is not merged and cleaned up";
    try { await this.hub.stop(projectId, threadId); return "stopped; its history is kept"; }
    // Its advice to use force is not for this caller.
    catch (error) { return `left alone: ${errorText(error).replace(/ (?:Use|With) force: true.*$/s, "")}`; }
  }

  private async cancel(delivery: Delivery, signal: AbortSignal): Promise<unknown> {
    if (delivery.state === "landed") fail("This delivery has already landed");
    const landed = await this.use(delivery.repo, signal, async (repository) => landedOn(repository, await repository.remote([]), delivery));
    if (landed) throw new CommandError("resource_conflict", "This delivery did land. Land it again to finish its cleanup.");
    if (await this.undecided(delivery)) throw new CommandError("resource_conflict", `The delivery cannot be cancelled yet, because ${STILL_ARRIVING}`);
    return { status: "cancelled", message: `${delivery.target} does not contain the combined commit.${await this.discard(delivery)}` };
  }

  /** Forget a delivery and delete the branch of its combined commit. Returns what the caller should add to its answer. */
  private async discard({ id, repo, ref, candidate }: Delivery): Promise<string> {
    this.store.remove(id);
    try {
      await this.use(repo, undefined, async (repository) => {
        if ((await repository.remote([ref])).heads.get(ref) === candidate) await repository.delete(ref, candidate);
      });
      return "";
    } catch { return ` The branch ${ref} could not be deleted from the remote.`; }
  }
}

const summary = ({ id, repo, target, base, candidate, sources }: Delivery) => ({ deliveryId: id, repo, target, base, candidate, sources });
/** Nothing is running in it, as far as its connected host says. */
const settled = ({ offline, status }: ProjectThread): boolean => !offline && ["Idle", "Done", "Stopped"].includes(status);
const threadName = (text: string): string => cut(text.replace(/\p{Cc}+/gu, " "), 128).trimEnd();

/** Whether the default branch contains the combined commit, also below newer ones. */
async function landedOn(repository: DeliveryRepository, { target, base }: RemoteState, delivery: Delivery, signal?: AbortSignal): Promise<boolean> {
  if (target !== delivery.target) return false;
  await repository.fetch(new Map([[target, base]]), signal);
  return repository.contains(base, delivery.candidate);
}

function assertSources({ heads }: RemoteState, sources: Source[]): void {
  for (const { ref, commit } of sources) {
    const head = heads.get(ref);
    if (head !== commit) throw new Stale(head ? `${ref} moved from ${commit} to ${head}.` : `${ref} no longer exists.`);
  }
}

const verificationTask = ({ candidate, base, target, sources }: Delivery, run: string, expect: string): string => `Verify commit ${candidate} before it lands on ${target}. It combines these published commits with the default branch at ${base}:
${sources.map(({ ref, commit }) => `- ${commit} (${ref})`).join("\n")}

Your working directory is a worktree at the combined commit. Its result decides whether exactly this commit may land, so do not check anything else in its place. Do not push anything.

Run:
${run}

Expected:
${expect}

Report what you ran and its results, in at most 20 KiB. Give the verdict once, after every command and subagent has finished. The last line of your reply must be exactly one of these, without formatting or anything after it. Write no other line that starts with VERDICT:
VERDICT: PASS ${candidate}
VERDICT: FAIL ${candidate}
Use PASS only if you ran every check on this commit and each did what was expected. If a check could not run, use FAIL and say why.`;
