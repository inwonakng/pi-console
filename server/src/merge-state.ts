import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { privateDirectory, replacePrivateFile, syncDirectory } from "./catalog-storage.js";
import type { HostOwner } from "./host-owner.js";
import { HubReplica } from "./hub-replica.js";
import type { HubSync } from "./hub-sync.js";
import { hubOf, isFingerprint, requireNetwork, revisionOf, UndecidedNetwork, validateRegistry, type Registry } from "./network.js";
import type { TrustedPeer } from "./peer-trust.js";
import { mergeRegistry, plannedMerge, type MergeSide, type Plan } from "./merge-plan.js";
import { object } from "./pi-records.js";
import { MergeLink } from "./merge-link.js";
import { CommandError } from "./thread-commands.js";

export const validMergeId = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const peerOf = (r: Registry): TrustedPeer => { const m = hubOf(r); if (!m.remote) throw new Error("Missing hub address"); return { hostId: m.hostId, fingerprint: m.fingerprint, endpoint: m.remote }; };
export type Job = { id: string; plan: Plan; local: MergeSide; peer: MergeSide };
type RecordOnDisk = { job: Job; phase: "prepared" | "committed"; snapshot: string };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const fail = (text: string): never => { throw new CommandError("resource_conflict", text); };

export class MergeState {
  active?: { id: string; abort: AbortController };
  record?: RecordOnDisk;
  private processing = false;
  private polling?: Promise<void>;
  private preparedLink?: MergeLink;
  private readyToDecide = false;
  private timer?: NodeJS.Timeout;
  private undecided?: string;
  issue?: string;
  private readonly dir: string;
  constructor(private readonly owner: HostOwner, private readonly sync: HubSync) {
    this.dir = join(owner.hubData.catalog.root, "hub-merge");
    sync.mergeLocked = () => this.locked;
  }
  get locked() { return !!(this.active || this.record || this.processing || this.undecided); }
  private get network() { return requireNetwork(this.owner.hubData.catalog.root); }
  private directory(id: string) { if (!validMergeId(id)) throw new Error("Invalid merge ID"); return join(this.dir, id); }
  private replica(id: string) { return new HubReplica(this.owner, this.directory(id)); }
  private async clear(id: string) {
    await rm(this.directory(id), { recursive: true, force: true });
    await syncDirectory(this.dir);
    if (this.record?.job.id === id) { this.readyToDecide = false; this.record = undefined; }
  }
  private async write(record: RecordOnDisk) {
    const path = join(this.directory(record.job.id), "decision.json"), text = JSON.stringify(record);
    try { await replacePrivateFile(path, text); }
    catch (error) {
      const actual = await readFile(path, "utf8").catch(e => { if (e.code !== "ENOENT") this.undecided = record.job.id; });
      if (actual !== text) throw error;
    }
    this.record = record;
  }
  async open() {
    const present = await lstat(this.dir).catch(e => { if (e.code !== "ENOENT") throw e; });
    if (!present) return;
    await privateDirectory(this.dir);
    for (const id of await readdir(this.dir)) {
      if (!validMergeId(id)) continue;
      const text = await readFile(join(this.directory(id), "decision.json"), "utf8").catch(e => { if (e.code !== "ENOENT") throw e; });
      if (this.network.previous?.mergeId === id) continue; // Retain the losing hub's recovery snapshot.
      if (!text || this.network.registry.lineage.some(x => x.mergeId === id)) { await this.clear(id); continue; }
      const value = JSON.parse(text) as RecordOnDisk;
      if (value.job?.id !== id || !isFingerprint(value.snapshot) || !["prepared", "committed"].includes(value.phase) || this.record) throw new Error("Invalid durable merge state");
      this.record = value;
    }
    // Ordinary threads do not need the merge. poll() tries again.
    if (this.record?.phase === "committed") await this.install(this.record).catch(error => { this.issue = message(error); });
  }
  /** Decided, but not in network.json yet. No hub may run on the half-installed projects. */
  get installing() { return this.record?.phase === "committed" && this.outcome(this.record.job.id) !== "installed"; }
  start() {
    this.timer = setInterval(() => { this.polling ??= this.poll().finally(() => { this.polling = undefined; }); }, 1200);
    this.timer.unref();
  }
  close() { clearInterval(this.timer); this.active?.abort.abort(); }
  outcome(id: string) {
    const n = this.network;
    if (n.previous?.mergeId === id) return "committed";
    if (n.registry.lineage.some(x => x.mergeId === id)) return "installed";
    if (this.undecided === id || (this.active?.id === id && !this.active.abort.signal.aborted) || this.record?.job.id === id) return "pending";
    return "unknown";
  }
  status(id?: string) {
    const record = this.record, prior = this.network.previous;
    if (record && (!id || record.job.id === id)) return { id: record.job.id, state: record.phase, message: this.issue,
      warning: record.phase === "prepared" ? "If the losing hub cannot be reached, its decision is unknown. Complete installs the staged network; Discard abandons it." : undefined,
      actions: record.phase === "prepared" ? ["cancel", "complete", "discard"] : ["complete"] };
    if (prior && (!id || prior.mergeId === id)) return { id: prior.mergeId, state: prior.waiting ? "waiting" : "installed", actions: ["recover"] };
    if (this.undecided && (!id || this.undecided === id)) return { id: this.undecided, state: "undecided", message: "The decision could not be read; restart the server", actions: [] };
    if (this.active && (!id || this.active.id === id)) return { id: this.active.id, state: "merging", actions: ["cancel"] };
    if (id && this.outcome(id) === "installed") return { id, state: "installed", actions: [] };
    return { id, state: "idle", actions: [] };
  }
  async peerOutcome(peer: TrustedPeer, id: string) {
    const link = await MergeLink.open(peer, this.sync.identity, AbortSignal.timeout(5000), async () => { throw new Error("Outcome only"); });
    try {
      const r = await link.call("hub.merge.outcome", { mergeId: id });
      if (!object(r) || !["pending", "committed", "installed", "unknown"].includes(String(r.outcome))) throw new Error("Invalid merge outcome");
      return String(r.outcome);
    } finally { link.close(); }
  }
  private async poll() {
    const r = this.record;
    if (!r || this.processing) return;
    this.processing = true;
    try {
      if (r.phase === "committed") await this.install(r);
      else {
        const { lose } = plannedMerge(r.job.local, r.job.peer, r.job.plan, r.job.id);
        const outcome = await this.peerOutcome(peerOf(mergeRegistry(lose)), r.job.id);
        if (outcome === "committed" || outcome === "installed") await this.install(r);
        else if (outcome === "unknown") await this.clear(r.job.id);
      }
      this.issue = undefined;
    } catch (error) { this.issue = message(error); }
    finally { this.processing = false; }
  }
  async command(method: string, id: string, confirmed = false) {
    if (method === "cancel" && this.active?.id === id) { this.active.abort.abort(); return this.status(id); }
    if (method === "recover") return this.recover(id, confirmed);
    if (this.record?.job.id !== id) return fail("No available prepared merge");
    await this.polling;
    const r = this.record;
    if (!r) return this.status(id); // The poll resolved it.
    if (this.processing) return fail("Another merge command is running");
    this.processing = true;
    try {
      const { lose } = plannedMerge(r.job.local, r.job.peer, r.job.plan, id), loser = peerOf(mergeRegistry(lose));
      if (method === "cancel") {
        if (r.phase !== "prepared") return fail("Merge is already committed");
        this.readyToDecide = false;
        this.preparedLink?.close();
        const outcome = await this.peerOutcome(loser, id);
        if (outcome === "unknown") await this.clear(id);
        else return fail("The losing hub has not confirmed cancellation; cancel there or wait for the connection to close");
      } else if (method === "complete" || method === "discard" && r.phase === "prepared") {
        const outcome = r.phase === "committed" ? "committed" : await this.peerOutcome(loser, id).catch(() => undefined);
        if (outcome === "pending") return fail("The losing hub is still deciding; wait or cancel first");
        if (outcome === "committed" || outcome === "installed") {
          if (method === "discard") return fail("The losing hub committed; complete the merge instead");
          await this.install(r);
        } else if (outcome === "unknown" || method === "discard") await this.clear(id);
        else await this.install(r);
      }
      else return fail("This merge cannot be discarded");
      return this.status(id);
    } finally { this.processing = false; }
  }
  private async recover(id: string, confirmed: boolean) {
    const n = this.network, prior = n.previous;
    if (!prior || prior.mergeId !== id || this.locked || this.sync.isHub) return fail("No previous network to recover");
    const outcome = await this.peerOutcome(peerOf(n.registry), id).catch(() => undefined);
    if (outcome === "pending") return fail("The staying hub has not finished the merge. Complete or discard it there");
    if (outcome === "installed" && !await this.sync.refused()) return fail("The staying hub installed the merge and accepts this machine. Wait for sync.");
    if (!outcome && await this.sync.pairingHub().then(() => true, () => false)) return fail("The staying hub is reachable and lists this machine");
    const moved = await this.sync.recoveryWarnings(prior.registry);
    if (moved.length && !confirmed) return { ...this.status(id), warning: `These hosts already joined the merged network: ${moved.join(", ")}. Confirm recovery to continue.` };
    if (this.locked) return fail("Another merge command is running");
    this.processing = true;
    try {
      await this.sync.mergeFence();
      if (revisionOf(n.registry) !== revisionOf(this.network.registry) || this.network.previous?.waiting !== prior.waiting) return fail("The network synced meanwhile; check its current status");
      const replica = this.replica(id);
      await replica.load(prior.registry.group);
      const revision = replica.revision;
      if (!revision) return fail("The previous network snapshot is unavailable");
      await replica.backup(`hub-before-recover-${id}`, true);
      if (!prior.waiting) await this.owner.hubData.projects.deactivate("all");
      await replica.restore(revision, true);
      this.sync.save(revisionOf(n.registry), { ...prior.registry, generation: prior.registry.generation + 1 }, null);
      await this.owner.promote();
      await this.clear(id);
      return { id, state: "recovered", actions: [] };
    } finally { this.processing = false; }
  }
  private assertCurrent(r: Registry) {
    if (revisionOf(this.network.registry) !== revisionOf(r)) fail("Registry changed during merge; preview again");
  }
  async lose(job: Job, link: MergeLink) {
    if (this.locked || !this.sync.mergeReady) return fail("Losing hub is not ready or another merge is in progress");
    const { lose, registry } = plannedMerge(job.local, job.peer, job.plan, job.id);
    if (hubOf(lose.registry).hostId !== this.owner.hostId) return fail("Wrong losing hub");
    const abort = new AbortController(), active = { id: job.id, abort };
    this.active = active;
    const signal = AbortSignal.any([abort.signal, link.signal, AbortSignal.timeout(120_000)]);
    let decided = false;
    let cancelled = (): void => undefined;
    try {
      cancelled = () => { abort.abort(); link.close(); };
      signal.addEventListener("abort", cancelled, { once: true });
      await this.sync.mergeFence(); this.assertCurrent(lose.registry);
      await this.sync.stepDown(async () => {
        signal.throwIfAborted();
        await privateDirectory(this.dir);
        const replica = this.replica(job.id), snapshot = await replica.snapshot(lose.registry.group, true), first = replica.revision!;
        this.sending = { link, replica };
        await link.call("hub.merge.prepare", { mergeId: job.id, snapshot });
        await replica.backup(`hub-backup-${job.id}`);
        const accepted = await link.call("hub.merge.prepared", { mergeId: job.id });
        if (!object(accepted) || accepted.revision !== revisionOf(registry)) return fail("Staying hub did not confirm the checked registry");
        await replica.snapshot(lose.registry.group, true);
        if (replica.revision !== first) return fail("Losing hub changed during preparation; try again");
        this.assertCurrent(lose.registry);
        signal.throwIfAborted();
        if (this.active !== active) return fail("Merge cancelled");
        try { this.sync.save(revisionOf(lose.registry), registry, { registry: lose.registry, mergeId: job.id, waiting: true }); }
        catch (error) { if (error instanceof UndecidedNetwork) { this.undecided = job.id; decided = true; } throw error; }
        decided = true;
      });
      return { id: job.id, state: "waiting" };
    } finally {
      signal.removeEventListener("abort", cancelled);
      this.sending = undefined;
      this.active = undefined;
      if (!decided) await this.clear(job.id).catch(() => undefined);
    }
  }
  private sending?: { link: MergeLink; replica: HubReplica };
  async chunk(id: unknown, link: MergeLink) {
    if (this.sending?.link !== link) return fail("No active merge snapshot");
    return this.sending.replica.chunk(id);
  }
  async prepare(job: Job, snapshot: unknown, link: MergeLink) {
    if (this.locked || !this.sync.mergeReady) return fail("Staying hub is not ready or another merge is in progress");
    const { win, lose, shared } = plannedMerge(job.local, job.peer, job.plan, job.id);
    if (hubOf(win.registry).hostId !== this.owner.hostId) return fail("Wrong staying hub");
    this.processing = true;
    try {
      await this.sync.mergeFence(); this.assertCurrent(win.registry);
      await privateDirectory(this.dir);
      const replica = this.replica(job.id);
      await replica.receive(lose.registry.group, snapshot, id => link.call("hub.merge.block", { mergeId: job.id, id }));
      await replica.merge(lose.registry, lose.projects, shared, job.plan.projectRenames, false);
      this.assertCurrent(win.registry);
      link.signal.throwIfAborted();
      await this.write({ job, phase: "prepared", snapshot: replica.revision! });
      this.readyToDecide = true;
      this.preparedLink = link;
      link.signal.addEventListener("abort", () => { if (this.preparedLink === link) this.preparedLink = undefined; }, { once: true });
      return {};
    } catch (error) {
      if (!this.record && !this.undecided) await this.clear(job.id).catch(() => undefined);
      throw error;
    } finally { this.processing = false; }
  }
  prepared(id: string, link: MergeLink) {
    const r = this.record;
    if (!r || r.job.id !== id || r.phase !== "prepared" || !this.readyToDecide || this.preparedLink !== link) return fail("No prepared merge");
    const { win, registry } = plannedMerge(r.job.local, r.job.peer, r.job.plan, id);
    this.assertCurrent(win.registry);
    return { revision: revisionOf(registry) };
  }
  private async install(record: RecordOnDisk) {
    const { job } = record, { registry, win, lose, shared } = plannedMerge(job.local, job.peer, job.plan, job.id);
    if (this.network.registry.lineage.some(x => x.mergeId === job.id)) { await this.clear(job.id); return; }
    this.assertCurrent(win.registry);
    if (record.phase !== "committed") await this.write({ ...record, phase: "committed" });
    await this.owner.installMerge(async () => {
      const replica = this.replica(job.id);
      await replica.load(lose.registry.group);
      if (replica.revision !== record.snapshot) throw new Error("Prepared snapshot is missing or damaged");
      // First free the names that the other network's projects take over.
      const own = new Set(win.projects.map(p => p.id));
      await this.owner.hubData.projects.mergeRename(new Map(Object.entries(job.plan.projectRenames).filter(([id]) => own.has(id))));
      await replica.merge(lose.registry, lose.projects, shared, job.plan.projectRenames, true);
      this.sync.save(revisionOf(win.registry), registry, null);
    });
    await this.clear(job.id);
  }
}
