import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { MergeLink } from "./merge-link.js";
import { MergeState, validMergeId, type Job } from "./merge-state.js";
import { mergeRegistry, pendingKey, plannedMerge, readPlan, type MergeSide } from "./merge-plan.js";
export { MERGE_FRAME, MERGE_PATH } from "./merge-link.js";
import { peerEndpoint } from "../../pi/extensions/shared/read-host-registry.mjs";
import type { HostOwner } from "./host-owner.js";
import type { HubSync } from "./hub-sync.js";
import { hostAlias, hubOf, isFingerprint, memberOf, requireNetwork, revisionOf, validHostId, validateRegistry, type Registry } from "./network.js";
import type { DialerClaim, PairPreview } from "./peer-pairing.js";
import { answersAt, type TrustedPeer } from "./peer-trust.js";
import { object } from "./pi-records.js";
import { validProjectId } from "./project-definition.js";
import { CommandError } from "./thread-commands.js";

const VERSION = 1;
const SESSION_MS = 120_000;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
type Blocker = { code: string; message: string; side?: "local" | "peer" };
type Project = { id: string; name?: string; archived: boolean };
type Side = MergeSide;
type Offer = { sessionId: string; hub: TrustedPeer; expiresAt: number };
type Session = { offer: Offer; receiver: string; receiverFingerprint: string; dialer: DialerClaim; group: string };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The user confirmed the projects in the preview, no others. */
function sameProjects(previewed: Side, now: Side): void {
  if (JSON.stringify(previewed.projects) !== JSON.stringify(now.projects)) throw new CommandError("resource_conflict", "Projects changed since preview. Pair again");
}

const uiFields = {
  "hub.merge.start": ["id", "winner", "hostRenames", "projectRenames", "localGeneration", "peerGeneration", "confirmed"],
  "hub.merge.status": ["id"], "hub.merge.cancel": ["id"], "hub.merge.complete": ["id"],
  "hub.merge.discard": ["id"], "hub.merge.recover": ["id", "confirmed"],
} as const;
function checkUi(method: string, p: Record<string, unknown>): void {
  const fields: readonly string[] | undefined = Object.hasOwn(uiFields, method) ? uiFields[method as keyof typeof uiFields] : undefined;
  if (!fields) throw new CommandError("unsupported_command", "Unknown merge command");
  if (Object.keys(p).some(key => !fields.includes(key))) throw new CommandError("invalid_command", "Unexpected merge argument");
  if (p.id !== undefined && !validMergeId(p.id)) throw new CommandError("invalid_command", "Invalid attempt or merge ID");
}

function trusted(value: unknown): TrustedPeer {
  if (!object(value) || !validHostId(value.hostId) || !isFingerprint(value.fingerprint)) throw new Error("Invalid merge peer");
  return { hostId: value.hostId, fingerprint: value.fingerprint, endpoint: peerEndpoint(value.endpoint) };
}
function readOffer(value: unknown): Offer {
  if (!object(value) || typeof value.sessionId !== "string" || !UUID.test(value.sessionId) || typeof value.expiresAt !== "number"
    || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now() || value.expiresAt > Date.now() + SESSION_MS + 10_000) throw new Error("Invalid or expired merge offer");
  return { sessionId: value.sessionId, expiresAt: value.expiresAt, hub: trusted(value.hub) };
}

function readSide(value: unknown, offer?: Offer): Side {
  if (!object(value) || typeof value.version !== "number" || !Array.isArray(value.projects) || !Array.isArray(value.blockers)) throw new Error("Invalid merge preview");
  const projects = value.projects.map((p: unknown): Project => {
    if (!object(p) || !validProjectId(p.id) || typeof p.archived !== "boolean" || p.name !== undefined && typeof p.name !== "string") throw new Error("Invalid project in merge preview");
    return { id: p.id, archived: p.archived, name: p.name as string | undefined };
  });
  const blockers = value.blockers.map((b: unknown): Blocker => {
    if (!object(b) || typeof b.code !== "string" || typeof b.message !== "string") throw new Error("Invalid blocker in merge preview");
    return { code: b.code, message: b.message };
  });
  const registry = validateRegistry(value.registry);
  return { version: value.version, registry, projects, blockers, proposedEndpoint: hubOf(registry).remote ? undefined : offer?.hub.endpoint };
}

export function mergePreview(local: Side, peer: Side) {
  const l = local.registry, r = mergeRegistry(peer), a = hubOf(l), c = hubOf(r);
  const blockers: Blocker[] = [...local.blockers.map(b => ({ ...b, side: "local" as const })), ...peer.blockers.map(b => ({ ...b, side: "peer" as const }))];
  if (local.version !== peer.version) blockers.push({ code: "incompatible_version", message: "These hubs use incompatible merge versions. Update both before merging." });
  const related = l.lineage.some(({ group }) => group === r.group) || r.lineage.some(({ group }) => group === l.group);
  const hostClashes: { name: string; localHostId: string; peerHostId: string }[] = [];
  for (const x of l.members) for (const y of r.members) {
    const same = x.hostId === y.hostId && x.fingerprint === y.fingerprint;
    if (related && same) continue;
    if (x.hostId === y.hostId || x.fingerprint === y.fingerprint || (x.remote && x.remote === y.remote)) blockers.push({ code: "same_machine", message: `${x.alias} and ${y.alias} identify the same machine.` });
    if (x.alias === y.alias) hostClashes.push({ name: x.alias, localHostId: x.hostId, peerHostId: y.hostId });
  }
  const peerProjects = new Map(peer.projects.map(project => [project.id, project]));
  const peerNames = new Map<string, Project[]>();
  for (const project of peer.projects) if (project.name) {
    const key = project.name.toLowerCase();
    const names = peerNames.get(key) ?? [];
    names.push(project); peerNames.set(key, names);
  }
  const sharedProjects: { id: string; localName?: string; peerName?: string }[] = [];
  const projectClashes: { name: string; localProjectId: string; peerProjectId: string }[] = [];
  for (const x of local.projects) {
    const y = peerProjects.get(x.id);
    if (y) {
      if (UUID.test(x.id)) sharedProjects.push({ id: x.id, localName: x.name, peerName: y.name });
      else blockers.push({ code: "same_legacy_project_id", message: `Both networks have a project with the older ID ${x.id}.` });
    }
    if (x.name) for (const clash of peerNames.get(x.name.toLowerCase()) ?? []) if (clash.id !== x.id) {
      projectClashes.push({ name: x.name, localProjectId: x.id, peerProjectId: clash.id });
    }
  }
  const live = new Set([...l.members, ...r.members].map(m => m.remote));
  const hostRows = (registry: Registry) => [...registry.members.map(m => ({ id: m.hostId, ...m })),
    ...registry.pending.filter(m => !live.has(m.remote)).map(m => ({ id: pendingKey(m.remote), ...m }))];
  for (const x of hostRows(l)) for (const y of hostRows(r)) if (x.id !== y.id && x.alias === y.alias && (x.id.startsWith("pending:") || y.id.startsWith("pending:"))) {
    hostClashes.push({ name: x.alias, localHostId: x.id, peerHostId: y.id });
  }
  const view = (registry: Registry, projects: Project[]) => ({ group: registry.group, generation: registry.generation,
    machines: registry.members.map(({ fingerprint: _fingerprint, ...member }) => member), pending: registry.pending, projects });
  return { local: view(l, local.projects), peer: view(r, peer.projects), candidateHubs: [a, c].map(({ hostId, alias, remote }) => ({ hostId, alias, remote })),
    hostClashes, projectClashes, sharedProjects, blockers };
}

/** Admission from a verified receiver, and a separate read-only channel between the hubs. */
export class HubMerge {
  private session?: Session;
  readonly state: MergeState;
  private outgoing?: { offer: Offer; local: Side; peer: Side; id?: string; actor?: string };
  private run?: { id: string; mergeId: string; actor: string; state: string; message?: string; link?: MergeLink; abort: AbortController; hub: TrustedPeer };
  constructor(private readonly owner: HostOwner, private readonly sync: HubSync, private readonly addresses: string[]) {
    this.state = new MergeState(owner, sync);
  }
  private get network() { return requireNetwork(this.owner.hubData.catalog.root); }

  private requireAddress(proposedEndpoint?: string) {
    const hub = hubOf(this.network.registry);
    const endpoint = hub.remote ?? proposedEndpoint;
    if (!endpoint) throw new CommandError("invalid_command", `Set ${hub.alias}'s endpoint before pairing. Listener addresses: ${this.addresses.join(", ")}`);
    return { hostId: hub.hostId, fingerprint: hub.fingerprint, endpoint };
  }
  async ready(receive: boolean) {
    const hub = await this.sync.pairingHub().catch(error => { throw new CommandError("resource_unavailable", message(error)); });
    if (!receive) this.requireAddress();
    if ((!receive && hub.hostId !== this.owner.hostId) || hub.hostId === this.owner.hostId && !this.sync.mergeReady) {
      throw new CommandError("resource_unavailable", "The hub is not synced and active yet. Try pairing again in a moment.");
    }
    return this.network.registry;
  }

  async offer(peer: DialerClaim, expiresAt: number, signal: AbortSignal, proposedEndpoint?: string): Promise<Offer> {
    const hub = await this.sync.pairingHub();
    const p = { ...peer, expiresAt };
    signal.throwIfAborted();
    return hub.hostId === this.owner.hostId ? this.admit(p, this.owner.hostId, () => signal.throwIfAborted(), proposedEndpoint)
      : readOffer(await this.sync.pairingRequest(hub, "hub.merge.admit", p, signal));
  }

  async admit(p: Record<string, unknown>, receiver: string, admission: () => void, proposedEndpoint?: string): Promise<Offer> {
    const dialer = { ...trusted(p), alias: hostAlias(p.alias) };
    if (typeof p.expiresAt !== "number" || p.expiresAt <= Date.now() || p.expiresAt > Date.now() + SESSION_MS + 10_000) throw new CommandError("invalid_command", "Pairing expired");
    const before = this.network.registry, revision = revisionOf(before), member = memberOf(before, receiver);
    if (!member || member.enabled === false || !this.sync.mergeReady) throw new CommandError("resource_unavailable", "The receiving hub is not synced and active or does not list the receiver");
    if (this.current()) throw new CommandError("resource_conflict", "The receiving hub is already waiting for a merge");
    const hub = this.requireAddress(proposedEndpoint);
    if (!await answersAt(dialer.endpoint, dialer.fingerprint)) throw new CommandError("resource_unavailable", `The initiating hub does not answer with its verified identity at ${dialer.endpoint}`);
    admission();
    if (Date.now() >= p.expiresAt || revisionOf(this.network.registry) !== revision || !this.sync.mergeReady) throw new CommandError("resource_conflict", "Pairing expired or the receiving network changed. Try again.");
    if (this.current()) throw new CommandError("resource_conflict", "The receiving hub is already waiting for a merge");
    const offer = { sessionId: randomUUID(), expiresAt: Date.now() + SESSION_MS, hub };
    this.session = { offer, receiver, receiverFingerprint: member.fingerprint, dialer, group: before.group };
    return offer;
  }

  private current(): Session | undefined {
    const s = this.session;
    if (!s) return;
    const { registry } = this.network, member = memberOf(registry, s.receiver);
    if (Date.now() >= s.offer.expiresAt || registry.group !== s.group || hubOf(registry).hostId !== this.owner.hostId
      || !member || member.enabled === false || member.fingerprint !== s.receiverFingerprint) return this.session = undefined;
    return s;
  }

  private async side(except?: Session): Promise<Side> {
    const blockers: Blocker[] = [];
    const { projects } = this.owner.hubData;
    let list: Project[] = [];
    try {
      await projects.refreshNow();
      if (projects.scanProblem) blockers.push({ code: "unreadable_project", message: projects.scanProblem });
      list = projects.summaries().map(p => {
        const broken = "error" in p ? p.error : p.memoryErrors?.join("; ");
        if (broken) blockers.push({ code: "unreadable_project", message: `${p.name ?? p.id}: ${broken}` });
        return { id: p.id, name: p.name, archived: "archived" in p && !!p.archived };
      });
    } catch (error) { blockers.push({ code: "unreadable_project", message: message(error) }); }
    const registry = this.network.registry;
    if (!this.sync.mergeReady) blockers.push({ code: "inactive_hub", message: `${hubOf(registry).alias} is not synced and active.` });
    const session = this.current();
    if (this.state.locked || session && session !== except) blockers.push({ code: "merge_waiting", message: `${hubOf(registry).alias} is already waiting for a merge.` });
    const running = this.owner.runningCoordinators();
    if (running.length) blockers.push({ code: "running_coordinators", message: `Stop the running coordinators if this hub will move: ${running.map(id => list.find(p => p.id === id)?.name ?? id).join(", ")}.` });
    return { version: VERSION, registry, projects: list, blockers, proposedEndpoint: hubOf(registry).remote ? undefined : except?.offer.hub.endpoint };
  }

  async preview(receiver: DialerClaim, offered: unknown, signal: AbortSignal, id: string, actor: string): Promise<PairPreview> {
    const offer = readOffer(offered);
    const reply = await this.ask(offer, "hub.merge.preview", signal);
    const peer = readSide(reply, offer), hub = hubOf(mergeRegistry(peer)), d = memberOf(peer.registry, receiver.hostId);
    if (hub.hostId !== offer.hub.hostId || hub.fingerprint !== offer.hub.fingerprint || hub.remote !== offer.hub.endpoint
      || (peer.proposedEndpoint && (receiver.hostId !== hub.hostId || receiver.endpoint !== peer.proposedEndpoint))
      || !d || d.enabled === false || d.fingerprint !== receiver.fingerprint) throw new Error("The receiving hub does not list the machine just verified, or its own identity changed");
    const local = await this.side();
    signal.throwIfAborted();
    this.outgoing = { offer, local, peer, id, actor };
    return { preview: { ...mergePreview(local, peer), expiresAt: offer.expiresAt }, expiresAt: offer.expiresAt,
      release: async () => {
        // The merge now owns the other hub's session.
        if (this.run?.id === id && this.run.state === "merging") return;
        if (this.outgoing?.id === id) this.outgoing = undefined;
        await this.ask(offer, "hub.merge.release", AbortSignal.timeout(5000));
      } };
  }

  private async ask(offer: Offer, method: string, signal: AbortSignal): Promise<unknown> {
    const link = await MergeLink.open(offer.hub, this.sync.identity, AbortSignal.any([signal, AbortSignal.timeout(15000)]), async () => { throw new Error("Preview only"); });
    try { return await link.call(method, { sessionId: offer.sessionId, version: VERSION }); }
    finally { link.close(); }
  }

  allowsStatus(p: unknown, actor: string): boolean {
    return object(p) && this.run?.actor === actor && p.id === this.run.id;
  }

  async ui(method: string, p: Record<string, unknown>, actor: string, admission: () => void) {
    checkUi(method, p);
    const id = typeof p.id === "string" ? p.id : undefined, action = method.slice("hub.merge.".length);
    const run = this.run;
    if (action === "status") {
      if (id && run?.id === id && actor === run.actor) {
        const durable = this.state.status(run.mergeId);
        return { ...durable, id, mergeId: run.mergeId, state: durable.state === "idle" ? run.state : durable.state,
          message: durable.message ?? run.message, actions: durable.state === "idle" && run.state === "merging" ? ["cancel"] : durable.actions };
      }
      return this.state.status(id);
    }
    if (!id) throw new CommandError("invalid_command", "Specify a merge ID");
    if (run?.id === id && actor === run.actor && action !== "start") {
      if (action === "cancel" && run.state === "merging" && this.state.status(run.mergeId).state === "idle") {
        run.abort.abort(); return { id, state: "cancelling", actions: [] };
      }
      return this.state.command(action, run.mergeId, p.confirmed === true);
    }
    if (action !== "start") return this.state.command(action, id, p.confirmed === true);
    const out = this.outgoing;
    if (p.confirmed !== true) throw new CommandError("invalid_command", "Confirm the merge plan");
    if (!out || out.id !== id || out.actor !== actor || Date.now() >= out.offer.expiresAt || !this.sync.mergeReady || this.state.locked || this.run?.state === "merging") {
      throw new CommandError("resource_conflict", "No live preview for this caller, or a merge is already running");
    }
    const plan = readPlan(p), job = { id: randomUUID(), plan, local: await this.side(), peer: out.peer };
    sameProjects(out.local, job.local);
    plannedMerge(job.local, job.peer, plan, job.id);
    admission();
    if (this.outgoing !== out) throw new CommandError("resource_conflict", "Preview changed");
    this.outgoing = undefined;
    const start = { id, actor, mergeId: job.id, state: "merging", abort: new AbortController(), hub: out.offer.hub };
    this.run = start;
    void this.execute(start, out.offer, job);
    return { id, mergeId: job.id, state: start.state, actions: ["cancel"] };
  }

  private async execute(run: NonNullable<HubMerge["run"]>, offer: Offer, job: Job) {
    let link: MergeLink | undefined;
    try {
      link = await MergeLink.open(offer.hub, this.sync.identity, AbortSignal.any([run.abort.signal, AbortSignal.timeout(120000)]),
        async (method, p) => this.work(job, link!, method, p));
      run.link = link;
      const checked = await link.call("hub.merge.begin", { sessionId: offer.sessionId, job });
      const peer = readSide(checked, offer);
      if (revisionOf(peer.registry) !== revisionOf(job.peer.registry)) throw new Error("Peer registry changed; preview again");
      sameProjects(job.peer, peer);
      job.peer = peer;
      if (job.plan.winner !== this.owner.hostId) await this.state.lose(job, link);
      else await link.call("hub.merge.lose", { mergeId: job.id });
      run.state = "waiting";
    } catch (error) {
      const state = this.state.status(job.id);
      run.state = ["prepared", "committed", "waiting", "installed"].includes(state.state) ? "waiting" : "failed";
      run.message = message(error);
    } finally { link?.close(); }
  }

  async pollRun() {
    const run = this.run;
    if (!run || run.state !== "waiting") return;
    if (this.state.status(run.mergeId).state === "installed") { run.state = "installed"; return; }
    const outcome = await this.state.peerOutcome(run.hub, run.mergeId).catch(() => undefined);
    if (outcome === "installed") run.state = "installed";
    else if (outcome === "unknown" && this.state.status(run.mergeId).state === "idle") run.state = "failed";
  }

  private async work(job: Job, link: MergeLink, method: string, p: Record<string, unknown>) {
    if (p.mergeId !== job.id) throw new Error("Wrong merge ID");
    if (method === "hub.merge.lose") return this.state.lose(job, link);
    if (method === "hub.merge.prepare") return this.state.prepare(job, p.snapshot, link);
    if (method === "hub.merge.prepared") return this.state.prepared(job.id, link);
    if (method === "hub.merge.block") return this.state.chunk(p.id, link);
    throw new CommandError("unsupported_command", "Unknown merge RPC");
  }

  hasSession(fingerprint: string): boolean { return this.current()?.dialer.fingerprint === fingerprint; }

  accept(ws: WebSocket, fingerprint: string, sessionRoute: boolean): void {
    let job: Job | undefined, starting = false;
    const deadline = setTimeout(() => ws.terminate(), 120000);
    ws.once("close", () => clearTimeout(deadline));
    const link: MergeLink = new MergeLink(ws, async (method, p): Promise<unknown> => {
      if (method === "hub.merge.outcome" && Object.keys(p).length === 1 && validMergeId(p.mergeId)) return { outcome: this.state.outcome(p.mergeId) };
      if (job) return this.work(job, link, method, p);
      const session = sessionRoute ? this.current() : undefined;
      if (!session || session.dialer.fingerprint !== fingerprint || p.sessionId !== session.offer.sessionId) throw new CommandError("permission_denied", "No live merge session");
      if (method === "hub.merge.release" && !starting) { this.session = undefined; return {}; }
      if (method === "hub.merge.preview" && !starting) return this.side(session);
      if (method !== "hub.merge.begin" || starting || !object(p.job) || !validMergeId(p.job.id) || !object(p.job.plan)) throw new CommandError("unsupported_command", "No confirmed merge plan");
      starting = true;
      const plan = readPlan(p.job.plan), local = readSide(p.job.local), peer = await this.side(session);
      const a = hubOf(local.registry), c = hubOf(peer.registry);
      if (a.hostId !== session.dialer.hostId || a.fingerprint !== fingerprint || a.remote !== session.dialer.endpoint
        || c.fingerprint !== this.sync.identity.fingerprint || this.current() !== session || this.state.locked) throw new Error("Merge identities or session changed");
      const candidate = { id: p.job.id, plan, local, peer };
      plannedMerge(local, peer, plan, candidate.id);
      link.signal.throwIfAborted();
      if (revisionOf(readSide(p.job.peer).registry) !== revisionOf(peer.registry)) throw new Error("Peer registry changed; preview again");
      job = candidate;
      this.session = undefined;
      return peer;
    }, !sessionRoute);
  }
}
