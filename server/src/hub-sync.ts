import { lstat, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { registryPath } from "../../pi/extensions/shared/read-host-registry.mjs";
import { hostAlias, hubOf, memberOf, ownNetwork, readNetwork, requireNetwork, revisionOf, saveNetwork, UndecidedNetwork, validateRegistry,
  type Member, type Network, type Registry } from "./network.js";
import { endpointFields } from "../../pi/extensions/shared/read-host-registry.mjs";
import { editHosts, HostsConflict, hostsVersion, renderHosts, type HostsVersion } from "./hosts-edit.js";
import { HostsFile } from "./hosts-file.js";
import { HubReplica } from "./hub-replica.js";
import type { HostOwner } from "./host-owner.js";
import { LocalClient } from "./local-client.js";
import { answersAt, createIdentity, loadIdentity, saveIdentity, type PeerIdentity } from "./peer-trust.js";
import { object } from "./pi-records.js";
import { validProjectId } from "./project-definition.js";
import { defaultRoot } from "./service-paths.js";
import { CommandError, type CommandErrorCode } from "./thread-commands.js";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
/** Its identity was verified before it answered. */
const refusedByHub = (error: unknown) => /Unexpected server response: 4(0[13]|10)/.test(message(error));
/** See HubSync.removed(). A disabled member gets 403 instead, and so does everyone from an older hub. */
const removedByHub = (error: unknown) => /Unexpected server response: 410/.test(message(error));
const refusal = (hub: Member) => `${hub.alias} does not accept this machine. It may have been removed from the network or disabled.`;
const missing = (error: unknown) => object(error) && error.code === "ENOENT";

// A recovering replica may not have seen the hub's last edits. Its revision must still be the newest.
const RECOVERY_STEP = 1000;

/** `identity`: this machine is not who the others expect. `refused`: the hub does not accept it.
 * `undecided`: a change of hub may or may not have been saved, so no hub runs until a restart. */
export type NetworkProblem = { code: "identity" | "refused" | "undecided"; message: string };

/** The first start creates a network of one. Older state is kept on disk, but not read. */
async function openNetwork(owner: HostOwner): Promise<{ identity: PeerIdentity; problem?: NetworkProblem }> {
  const { root } = owner.hubData.catalog, network = readNetwork(root), alone = !network || network.registry.members.length === 1;
  if (network && network.hostId !== owner.hostId) throw new Error("network.json belongs to another service profile");
  let identity: PeerIdentity | undefined, unreadable: string | undefined;
  try { identity = loadIdentity(root); }
  catch (error) { if (alone) throw error; unreadable = message(error); }
  if (!identity) {
    identity = await createIdentity(root);
    if (alone) await saveIdentity(root, identity);
  }
  if (!network) {
    if (root === defaultRoot()) {
      const path = registryPath(), taken = await lstat(`${path}.before-network`).then(() => true, () => false);
      await rename(path, `${path}.before-network${taken ? `-${Date.now()}` : ""}`)
        .catch(error => { if (!missing(error)) console.error(JSON.stringify({ type: "hosts_file_error", message: message(error) })); });
    }
    await owner.hubData.projects.deactivate("copies");
    saveNetwork(root, undefined, ownNetwork(owner.hostId, identity.fingerprint));
    return { identity };
  }
  const own = memberOf(network.registry, owner.hostId)!;
  if (own.fingerprint === identity.fingerprint) return { identity };
  if (alone) {
    saveNetwork(root, revisionOf(network.registry), { ...network, registry: { ...network.registry, members: [{ ...own, fingerprint: identity.fingerprint }] } });
    return { identity };
  }
  return { identity, problem: { code: "identity",
    message: `The other hosts do not recognize this machine: ${unreadable ?? "its peer identity is missing or changed"}. Restore peer-identity.pem and restart, or leave the network.` } };
}

/** Members pull from their hub. A former hub redirects late members. After a recovery the old hub cannot,
 * so members, and that hub once it returns, look for a newer hub themselves. */
export class HubSync {
  private readonly replica: HubReplica;
  private readonly root: string;
  private timer?: NodeJS.Timeout;
  private fileTimer?: NodeJS.Timeout;
  /** Only the default profile has a hosts.yaml. */
  private readonly file?: HostsFile;
  private syncing?: Promise<void>;
  mergeLocked = () => false;
  private changing = false;
  /** The hub handles this machine's change, which can be a transfer to this machine. */
  private forwarding = false;
  /** This machine is leaving its hub or replacing it. */
  private detaching = false;
  private stopped = false;
  private hubChecked = -Infinity;
  private issue?: string;
  private syncedAt?: string;
  generation: number;

  private constructor(private readonly owner: HostOwner, readonly identity: PeerIdentity, private problem?: NetworkProblem) {
    this.root = owner.hubData.catalog.root;
    this.replica = new HubReplica(owner);
    if (this.root === defaultRoot()) this.file = new HostsFile(this.root, (text) => this.submit(text));
    this.generation = this.network.registry.generation;
  }

  static async open(owner: HostOwner): Promise<HubSync> {
    const { identity, problem } = await openNetwork(owner);
    const sync = new HubSync(owner, identity, problem);
    await sync.replica.load(sync.network.registry.group);
    // A crash while it stepped down can have left projects without a marker. No mirror is accepted yet.
    if (!sync.isHub) await owner.hubData.projects.deactivate("unmarked");
    await sync.file?.poll(); // Finish an interrupted write before the first change. An edit waits for the next polls.
    owner.forwardProjectProposal = (input, signal) => sync.forwardProjectProposal(input, signal);
    return sync;
  }
  start() {
    this.timer = setInterval(() => this.tick(), 12000);
    if (this.file) this.fileTimer = setInterval(() => { if (!this.stopped && this.problem?.code !== "undecided") void this.file!.poll(); }, 2000);
    this.tick();
  }
  close() { clearInterval(this.timer); clearInterval(this.fileTimer); this.stopped = true; }

  private get network(): Network { return requireNetwork(this.root); }
  private self(registry: Registry) { return memberOf(registry, this.owner.hostId); }
  get isHub(): boolean { return !!this.self(this.network.registry)?.hub; }
  /** Another member may have recovered the hub while this machine was off. Without its identity nobody would answer. */
  get canBeReplaced(): boolean { return this.problem?.code !== "identity" && this.network.registry.members.some(m => m.enabled !== false && m.hostId !== this.owner.hostId); }

  /** Every change of the registry goes through here. As with saveNetwork, throwing means that nothing changed. */
  save(expected: string, registry: Registry, previous: Network["previous"] | null = this.network.previous) {
    this.check();
    try { saveNetwork(this.root, expected, { hostId: this.owner.hostId, registry, previous: previous ?? undefined }); }
    catch (error) {
      if (error instanceof UndecidedNetwork) this.problem = { code: "undecided", message: error.message };
      throw error;
    }
    this.generation = registry.generation;
    if (this.problem?.code === "refused" && this.isHub) this.problem = undefined;
    void this.file?.poll();
  }

  private tick() {
    // During a merge only a restarted hub that still has to be confirmed looks for a newer one.
    if (this.mergeLocked() && !(this.owner.projectHub && !this.owner.mergeHubConfirmed)) return;
    if (this.stopped || this.changing || this.syncing || this.problem?.code === "identity" || this.problem?.code === "undecided") return;
    this.syncing = this.pull().catch(error => this.leaveAfterRemoval(error)).then(() => { this.issue = undefined; }, error => { this.issue = message(error); })
      .finally(() => { this.syncing = undefined; });
  }
  private async contact<T>(hostId: string, run: (client: LocalClient, hello: Record<string, unknown>) => Promise<T>, { timeout = 120000, address, signal }: { timeout?: number; address?: string; signal?: AbortSignal } = {}) {
    const deadline = AbortSignal.timeout(timeout);
    const { client, hello } = await LocalClient.openRemote(this.root, hostId, undefined, signal ? AbortSignal.any([signal, deadline]) : deadline, address);
    try { return await run(client, hello); } finally { client.close(); }
  }
  private async statusOf(client: LocalClient): Promise<{ registry: Registry; active: boolean }> {
    const status = await client.request("hub.status", {});
    if (!object(status)) throw new Error("Invalid hub reply");
    return { registry: validateRegistry(status.registry), active: status.active === true };
  }
  private check() { if (this.stopped || this.owner.shutdownStarted) throw new Error("Server stopping"); }

  async mergeFence(): Promise<void> { await this.syncing; this.check(); }

  async recoveryWarnings(previous: Registry): Promise<string[]> {
    const probes = previous.members.filter(m => m.hostId !== this.owner.hostId && m.enabled !== false);
    const found = await Promise.allSettled(probes.map(m => this.contact(m.hostId, async c => {
      const { registry } = await this.statusOf(c);
      return registry.lineage.some(x => x.group === previous.group) ? m.alias : undefined;
    }, { timeout: 5000 })));
    return found.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : []);
  }

  private async pull() {
    const { registry } = this.network;
    if (this.owner.projectHub) { await this.checkReplaced(registry); return; }
    const hub = hubOf(registry);
    if (hub.hostId === this.owner.hostId) { await this.owner.promote(); return; }
    try {
      await this.pullFrom(hub.hostId, registry);
      this.problem = undefined;
    } catch (error) {
      if (this.problem?.code === "undecided") throw error;
      this.problem = refusedByHub(error) ? { code: "refused",
        message: refusal(hub) } : undefined;
      if (this.network.previous?.waiting) throw error;
      const latest = await this.newerHub(registry);
      if (!latest) throw error;
      this.save(revisionOf(registry), latest);
      this.problem = undefined;
    }
  }
  /** The hub removed this machine, and pull() found no newer hub that lists it. While a merge is waiting, the staying hub
   * does not list it yet. */
  private async leaveAfterRemoval(error: unknown) {
    const { registry, previous } = this.network;
    if (!removedByHub(error) || previous?.waiting) throw error;
    this.check();
    this.detaching = true;
    try { await this.startOver(registry); } finally { this.detaching = false; }
    console.error(JSON.stringify({ type: "network_left", message: `${hubOf(registry).alias} removed this machine from its network` }));
  }
  /** A member that is the active hub of this group with a newer revision. */
  private async newerHub(registry: Registry): Promise<Registry | undefined> {
    const others = registry.members.filter(m => m.enabled !== false && m.hostId !== this.owner.hostId);
    const found = await Promise.allSettled(others.map(m => this.contact(m.hostId, async client => {
      const { registry: latest, active } = await this.statusOf(client);
      return active && latest.group === registry.group && hubOf(latest).hostId === m.hostId && this.self(latest) ? latest : undefined;
    }, { timeout: 10000 })));
    const hubs = found.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : [])
      .sort((left, right) => right.generation - left.generation);
    if (hubs[0] && this.owner.projectHub && hubs[0].generation === registry.generation) {
      throw new Error(`${hubOf(hubs[0]).alias} is also an active hub at the same revision. Stop one of them.`);
    }
    return hubs[0] && hubs[0].generation > registry.generation ? hubs[0] : undefined;
  }
  private async checkReplaced(registry: Registry) {
    if (performance.now() - this.hubChecked < 60000) return;
    const merging = this.mergeLocked();
    let latest: Registry | undefined;
    try { latest = await this.newerHub(registry); }
    catch (error) { this.owner.confirmHub(); throw error; }
    if (latest && merging) throw new Error(`${hubOf(latest).alias} is the new hub. This host follows it once the merge is completed or discarded.`);
    // If stepping down fails, coordinators stay off and the next tick tries again.
    if (latest) await this.stepDown(async () => {
      await this.replica.backup(`hub-backup-${registry.group.slice(0, 8)}-${registry.generation}`);
      this.save(revisionOf(registry), latest!);
    });
    this.owner.confirmHub();
    this.hubChecked = performance.now();
  }
  /** Freeze the hub while `run` hands it over. It resumes if `run` throws, unless nobody can tell whether the change was saved. */
  async stepDown(run: () => Promise<void>) {
    await this.owner.freezeHub();
    try { await run(); }
    catch (error) {
      if (!(error instanceof UndecidedNetwork)) this.owner.finishTransfer(false);
      throw error;
    }
    // The new hub's mirrors bring back the projects it has. Until then it is refused, so that no fresh mirror is marked.
    this.detaching = true;
    try {
      this.owner.finishTransfer(true);
      await this.owner.hubData.projects.deactivate("all");
    } catch (error) { console.error(JSON.stringify({ type: "project_deactivation_error", message: message(error) })); }
    finally { this.detaching = false; }
  }

  private pullFrom(hub: string, registry: Registry, address?: string) {
    return this.contact(hub, async client => {
      const { registry: latest } = await this.statusOf(client), revision = revisionOf(registry);
      const same = latest.group === registry.group;
      if (same ? latest.generation < registry.generation : !latest.lineage.some(({ group }) => group === registry.group)) throw new Error("The hub has an older or unrelated network state");
      if (same && latest.generation === registry.generation && revisionOf(latest) !== revision) throw new Error("Conflicting hub revisions");
      const own = this.self(latest);
      if (!own || own.fingerprint !== this.identity.fingerprint) throw new Error("The hub no longer lists this machine");
      if (own.hub) {
        if (!latest.activation || latest.activation !== this.replica.revision) throw new Error("Transfer snapshot does not match");
        await this.activate(latest, revision);
        return;
      }
      const prior = this.network.previous;
      if (prior?.waiting && !latest.lineage.some(x => x.mergeId === prior.mergeId)) throw new Error("Waiting for the staying hub to install the merge");
      if (revisionOf(latest) !== revision || prior?.waiting) this.save(revision, latest, prior && { ...prior, waiting: false });
      if (!same) await this.replica.load(latest.group);
      if (hubOf(latest).hostId !== hub || own.replicate === false) return;
      const snapshot = await client.request("hub.snapshot", { revision: this.replica.revision });
      if (!object(snapshot)) throw new Error("Missing hub snapshot");
      if (snapshot.manifest) await this.replica.receive(latest.group, snapshot.manifest, id => client.request("hub.chunk", { id }));
      if (!snapshot.revision || snapshot.revision !== this.replica.revision) throw new Error("Incomplete snapshot");
      this.syncedAt = new Date().toISOString();
    }, { address });
  }
  private async activate(next: Registry, expected: string) {
    this.detaching = true;
    try {
      await this.replica.restore(next.activation!, false);
      await this.replica.restore(next.activation!, true);
      this.save(expected, next);
      await this.owner.promote();
    } finally { this.detaching = false; }
  }
  private withHub(registry: Registry, hostId: string, activation: string, step: number): Registry {
    return { ...registry, generation: registry.generation + step, activation,
      members: registry.members.map(m => ({ ...m, hub: m.hostId === hostId ? true : undefined })) };
  }

  private transfer(registry: Registry, target: Member, admission: () => void) {
    if (target.hub || target.enabled === false || target.replicate === false) throw new CommandError("invalid_command", "Choose an enabled host with replication");
    const revision = revisionOf(registry);
    return this.stepDown(async () => {
      await this.replica.snapshot(registry.group, true);
      const activation = this.replica.revision!;
      await this.contact(target.hostId, async client => {
        const result = await client.request("hub.ready", { revision, activation });
        if (!object(result) || result.ready !== activation) throw new Error("Destination not ready");
      });
      await this.replica.snapshot(registry.group, true);
      if (activation !== this.replica.revision) throw new Error("Hub changed during transfer. Try again.");
      admission();
      // Only the durable decision at the former hub permits the prepared destination to activate.
      this.save(revision, this.withHub(registry, target.hostId, activation, 1));
    });
  }
  private async recover(p: Record<string, unknown>, registry: Registry, admission: () => void) {
    if (this.problem?.code === "identity") throw new CommandError("resource_unavailable", this.problem.message);
    if (this.owner.projectHub || p.hostId !== this.owner.hostId || !this.replica.revision || p.activation !== this.replica.revision
      || this.self(registry)?.replicate === false) throw new CommandError("resource_unavailable", "Select a complete local replica for recovery");
    const hub = hubOf(registry);
    const reachable = await this.contact(hub.hostId, async () => true).catch(error => {
      if (refusedByHub(error)) throw new CommandError("resource_conflict", "The hub is running but does not accept this machine. Leave the network instead.");
      return false;
    });
    if (reachable) throw new CommandError("resource_conflict", "The hub is reachable. Use Set as hub instead.");
    const newer = await this.newerHub(registry);
    if (newer) throw new CommandError("resource_conflict", `${hubOf(newer).alias} is already the new hub. This host follows it at the next sync.`);
    admission();
    await this.activate(this.withHub(registry, this.owner.hostId, this.replica.revision, RECOVERY_STEP), revisionOf(registry));
  }

  private async change(p: Record<string, unknown>, peer: string | undefined, admission: () => void) {
    const { registry } = this.network, revision = revisionOf(registry);
    if (p.confirmed !== true) throw new CommandError("invalid_command", "Confirm the change");
    if (p.revision !== revision) throw new HostsConflict(hostsVersion(registry));
    if (p.action === "recover") {
      if (peer) throw new CommandError("permission_denied", "Recover the hub on the machine that takes over");
      return this.recover(p, registry, admission);
    }
    if (!this.owner.projectHub) {
      if (peer) throw new CommandError("resource_conflict", "This machine is not the hub");
      this.forwarding = true;
      try { return await this.forward("hub.change", p); } finally { this.forwarding = false; }
    }
    const members = registry.members.slice(), index = members.findIndex(m => m.hostId === p.hostId), prior = members[index];
    if (!prior) throw new CommandError("resource_unavailable", "Unknown host");
    if (p.action === "transfer") return this.transfer(registry, prior, admission);
    if (p.action === "rename") {
      let alias: string;
      try { alias = hostAlias(p.alias); } catch (error) { throw new CommandError("invalid_command", message(error)); }
      if ([...members, ...registry.pending].some(other => other !== prior && other.alias === alias)) throw new CommandError("invalid_command", `Another host is already named ${JSON.stringify(alias)}`);
      members[index] = { ...prior, alias };
    } else if (prior.hub) throw new CommandError("resource_conflict", "Transfer the hub before removing or disabling it");
    else if (p.action === "remove") members.splice(index, 1);
    else if (p.action === "replicate") members[index] = { ...prior, replicate: prior.replicate === false ? undefined : false };
    else if (p.action === "enable") members[index] = { ...prior, enabled: prior.enabled === false ? undefined : false };
    else throw new CommandError("invalid_command", "Invalid host action");
    admission();
    this.save(revision, { ...registry, members, generation: registry.generation + 1 });
  }
  /** Replace the whole list, from a form, a text buffer or hosts.yaml. Members send it to the hub. */
  private async edit(p: Record<string, unknown>, peer: string | undefined, admission: () => void): Promise<HostsVersion> {
    if (!this.owner.projectHub) {
      if (peer) throw new CommandError("resource_conflict", "This machine is not the hub");
      const { registry } = this.network, hub = hubOf(registry), address = this.newHubAddress(registry, p);
      try { return await this.forward("hub.edit", p, address) as HostsVersion; }
      // Also after a refusal: the hub answers at its new address, and only its registry makes this machine use it.
      finally { await (address ? this.pullFrom(hub.hostId, registry, address) : this.pull()).catch(() => undefined); }
    }
    const { registry } = this.network, next = editHosts(registry, p, peer ?? this.owner.hostId);
    if (!next) return hostsVersion(registry);
    const moved = next.members.filter(({ hostId, remote }) => remote && remote !== memberOf(registry, hostId)!.remote);
    const answers = await Promise.all(moved.map(({ remote, fingerprint }) => answersAt(remote!, fingerprint)));
    const wrong = moved.find((_, index) => !answers[index]);
    if (wrong) {
      const { endpoint, port = 8443 } = endpointFields(wrong.remote!);
      throw new CommandError("invalid_command", `The hub could not verify ${wrong.alias} at https://${endpoint}:${port}. Check the endpoint and port.`);
    }
    admission();
    this.save(revisionOf(registry), { ...next, generation: registry.generation + 1 });
    return hostsVersion(this.network.registry);
  }
  /** Members sync at the address they know. If the hub's address changes and the old one stops answering, each member that did
   * not sync in between needs this edit made on it too. The hub's pinned certificate must answer at the new address. */
  private newHubAddress(registry: Registry, p: Record<string, unknown>): string | undefined {
    try {
      const next = editHosts(registry, p, this.owner.hostId), address = next && hubOf(next).remote;
      return address === hubOf(registry).remote ? undefined : address;
    } catch { return; } // The hub decides, and words the refusal.
  }
  /** For hosts.yaml, which is written from this machine's state: the edit is done once it arrived here. */
  private async submit(text: string): Promise<void> {
    const { group, generation } = await this.request("hub.edit", { text }, undefined, () => undefined) as HostsVersion;
    const { registry } = this.network;
    if (registry.group === group && registry.generation < generation) throw new CommandError("resource_unavailable", "The hub accepted this edit. Waiting for the next sync");
  }
  get mergeReady(): boolean {
    return !this.network.previous?.waiting && !this.stopped && !this.changing && !this.detaching && !this.problem && this.isHub && this.owner.mergeHubActive && this.owner.mergeHubConfirmed;
  }

  /** Whether a machine that dials as a member of `group` was removed from it. Only the hub in charge can tell. */
  removed(fingerprint: string, group: unknown): boolean {
    try {
      const { registry } = this.network;
      return this.mergeReady && registry.group === group && !registry.members.some(m => m.fingerprint === fingerprint);
    } catch { return false; }
  }

  /** The hub answers, but does not accept this machine. */
  refused(): Promise<boolean> { return this.contact(hubOf(this.network.registry).hostId, async () => false, { timeout: 10000 }).catch(refusedByHub); }

  /** Sync membership, not the project snapshot, before asking the hub to act on a pairing. */
  async pairingHub(): Promise<Member> {
    await this.syncing;
    this.check();
    if (this.changing || this.detaching || this.problem?.code === "identity" || this.problem?.code === "undecided") throw new Error("This machine cannot sync with its hub right now");
    const { registry } = this.network, hub = hubOf(registry);
    if (hub.hostId === this.owner.hostId) return hub;
    return this.contact(hub.hostId, async client => {
      const { registry: latest, active } = await this.statusOf(client), own = this.self(latest);
      if (!active || latest.group !== registry.group || hubOf(latest).hostId !== hub.hostId || latest.generation < registry.generation
        || !own || own.enabled === false || own.fingerprint !== this.identity.fingerprint) throw new Error("The current hub is not active or does not list this machine");
      const previous = revisionOf(registry), next = revisionOf(latest);
      if (previous !== next) {
        if (latest.generation === registry.generation || this.changing || this.detaching) throw new Error("The network is not synced with its hub");
        this.save(previous, latest);
      }
      return hubOf(latest);
    }, { timeout: 10000 }).catch(async error => {
      if (removedByHub(error)) {
        this.tick(); // Leaves the network.
        await this.syncing;
        const now = hubOf(this.network.registry);
        if (now.hostId === this.owner.hostId) return now;
      }
      throw refusedByHub(error) ? new Error(`${refusal(hub)} Enable it on the hub, or use Leave network in Hosts before pairing it again.`) : error;
    });
  }

  async pairingRequest(hub: Member, method: string, p: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    try { return await this.contact(hub.hostId, client => client.request(method, p), { timeout: 20000, signal }); }
    catch (error) {
      const code = object(error) ? error.code : undefined;
      if (code === "invalid_command" || code === "resource_conflict" || code === "permission_denied" || code === "unsupported_command") throw new CommandError(code, message(error));
      throw new CommandError("resource_unavailable", `${hub.alias} (hub): ${message(error)}`);
    }
  }

  /** Review against the hub's files, never a possibly stale local mirror. The dialog stays on the requesting host. */
  private async forwardProjectProposal(input: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    this.check();
    const { registry, previous } = this.network, hub = hubOf(registry);
    if (hub.hostId === this.owner.hostId || this.detaching || this.changing || this.mergeLocked() || previous?.waiting || this.problem) {
      throw new CommandError("resource_unavailable", "Project proposals require a connection to the active hub");
    }
    return this.contact(hub.hostId, (client, hello) => {
      signal.throwIfAborted();
      if (!Array.isArray(hello.capabilities) || !hello.capabilities.includes("projects.proposals")) {
        throw new CommandError("unsupported_command", "This hub does not support project proposals; update the hub and try again");
      }
      if (revisionOf(this.network.registry) !== revisionOf(registry)) throw new CommandError("resource_conflict", "The project network changed; read the project again");
      return client.request("project.proposal", { ...input, group: registry.group });
    }, { timeout: 20000, signal });
  }

  /** The hub's refusal keeps its code. */
  private async forward(method: string, p: Record<string, unknown>, address?: string): Promise<unknown> {
    const hub = hubOf(this.network.registry);
    try { return await this.contact(hub.hostId, client => client.request(method, p), { address }); }
    catch (error) {
      const code = object(error) && typeof error.code === "string" ? error.code : "";
      if (code === "hosts_conflict" && object(error) && object(error.current)) throw new HostsConflict(error.current as HostsVersion);
      if (["resource_conflict", "resource_unavailable", "invalid_command", "permission_denied", "thread_busy"].includes(code)) throw new CommandError(code as CommandErrorCode, message(error));
      throw new CommandError("resource_unavailable", `${hub.alias} (hub): ${message(error)}`);
    }
  }

  /** Start a network of one. Threads stay. Projects stay too if this machine is the hub; a member's copies become inactive. */
  private async leave(p: Record<string, unknown>, admission: () => void) {
    // A transfer that was not synced yet can have made this machine the hub, or moved the hub elsewhere.
    if (this.problem?.code !== "identity") await this.pull().catch(() => undefined);
    const { registry } = this.network, revision = revisionOf(registry), own = this.self(registry)!;
    if (p.confirmed !== true) throw new CommandError("invalid_command", "Confirm leaving the network");
    if (p.revision !== revision) throw new HostsConflict(hostsVersion(registry));
    if (registry.members.length === 1) throw new CommandError("invalid_command", "This machine is already alone in its network");
    const broken = this.problem?.code === "identity";
    if (own.hub && !broken) throw new CommandError("resource_conflict", "Make another host the hub before leaving");
    let informed = false;
    if (!own.hub && !broken) {
      // Without the hub's answer it lists this machine until someone removes it there.
      const hub = hubOf(registry).hostId;
      let accepted = false;
      await this.contact(hub, async client => {
        const { registry: latest } = await this.statusOf(client);
        accepted = true;
        await client.request("hub.change", { action: "remove", hostId: own.hostId, revision: revisionOf(latest), confirmed: true });
      }).catch(() => undefined);
      // The hub drops a removed member before it can answer, so only its refusal shows that the removal took effect.
      informed = accepted && await this.refused();
    }
    admission();
    this.detaching = true;
    if (broken) {
      const stored = (() => { try { return loadIdentity(this.root); } catch { return; } })();
      if (!stored) {
        const path = join(this.root, "peer-identity.pem");
        await rename(path, `${path}.${Date.now()}`).catch(error => { if (!missing(error)) throw error; });
        await saveIdentity(this.root, this.identity);
      }
    }
    await this.startOver(registry);
    return { informed, inactive: this.owner.hubData.projects.inactive };
  }
  /** Replace the membership with a network of one. The caller sets `detaching`. */
  private async startOver(registry: Registry) {
    const hub = this.owner.projectHub, own = this.self(registry)!;
    if (!hub) {
      await this.owner.hubData.projects.deactivate("all");
      this.replica.clearHub();
    }
    const next = ownNetwork(own.hostId, this.identity.fingerprint, own.alias).registry;
    this.save(revisionOf(registry), own.remote ? { ...next, members: [{ ...next.members[0]!, remote: own.remote }] } : next, null);

    this.problem = this.issue = this.syncedAt = undefined;
    if (!hub) await this.owner.hubData.catalog.leaveProjects();
    await this.replica.load(next.group);
    if (!hub) await this.owner.promote();
  }

  assertProjectRelay(group: unknown): void {
    const { registry, previous } = this.network;
    if (group !== registry.group || !this.isHub || this.detaching || this.changing || this.mergeLocked() || previous?.waiting || this.problem) {
      throw new CommandError("resource_unavailable", "Project proposal relay requires the active hub of this network");
    }
  }

  /** Mirrors and thread requests from the network come from the current hub only. */
  assertFromHub(peer: string | undefined) {
    if (this.detaching || !peer || hubOf(this.network.registry).hostId !== peer) throw new CommandError("permission_denied", "Only the current hub manages projects and their threads on this host");
  }

  private status(peer: string | undefined) {
    const { registry, previous } = this.network, { projects } = this.owner.hubData;
    const visible = previous?.waiting && peer && memberOf(previous.registry, peer) ? previous.registry : registry;
    return { registry: visible, mergeWaiting: previous?.waiting === true, revision: revisionOf(visible), self: this.owner.hostId, hub: hubOf(registry).hostId, active: this.owner.projectHub,
      activation: this.replica.revision, issue: this.issue, syncedAt: this.syncedAt, problem: this.problem, inactive: projects.hub ? projects.inactive : [], text: renderHosts(registry),
      ...(this.file && !peer ? { file: { path: this.file.path, problem: this.file.problem } } : {}) };
  }

  async request(method: string, p: Record<string, unknown>, peer: string | undefined, admission: () => void) {
    if (method === "hub.status") return this.status(peer);
    if (method === "hub.file") {
      if (peer || !this.file) throw new CommandError("permission_denied", "Manage hosts.yaml on its own machine");
      if (p.action === "retry") await this.file.retry();
      else if (p.action === "discard") await this.file.discard(p.digest);
      else throw new CommandError("invalid_command", "Retry or discard the text in hosts.yaml");
      return this.file.problem ? { problem: this.file.problem } : {};
    }
    if (method === "hub.change" || method === "hub.edit" || method === "hub.leave") {
      if (method === "hub.leave" && peer) throw new CommandError("permission_denied", "Leave the network on the machine itself, or remove it on the hub");
      if (this.problem?.code === "undecided") throw new CommandError("resource_unavailable", this.problem.message);
      if (this.network.previous?.waiting) throw new CommandError("resource_conflict", "Waiting for the merge. Recover the previous network instead");
      if (this.changing || this.mergeLocked()) throw new CommandError("thread_busy", "A host change or merge is in progress");
      this.changing = true;
      try {
        await this.syncing; this.check(); admission();
        if (method === "hub.leave") return await this.leave(p, admission);
        if (method === "hub.edit") return await this.edit(p, peer, admission);
        await this.change(p, peer, admission);
        return {};
      } finally { this.changing = this.detaching = false; this.tick(); }
    }
    const { registry } = this.network, caller = peer === undefined ? undefined : memberOf(registry, peer);
    if (!caller) throw new CommandError("permission_denied", "Only members of the network can replicate the hub");
    if (method === "hub.ready" && caller.hub && !this.owner.projectHub && (!this.changing || this.forwarding)) {
      await this.syncing;
      if (revisionOf(this.network.registry) !== p.revision || !p.activation || p.activation !== this.replica.revision) throw new Error("Replica not current. Wait for sync, then retry.");
      await this.replica.restore(this.replica.revision, false);
      return { ready: this.replica.revision };
    }
    if (!this.owner.projectHub || caller.replicate === false) throw new Error("Replication is disabled");
    if (method === "hub.chunk") return this.replica.chunk(p.id);
    if (method !== "hub.snapshot") throw new Error("Invalid hub request");
    const manifest = await this.replica.snapshot(registry.group);
    return { revision: this.replica.revision, manifest: this.replica.revision === p.revision ? undefined : manifest };
  }
  async storage(id: unknown) {
    if (!validProjectId(id)) throw new Error("Invalid project ID");
    const { catalog } = this.owner.hubData, directory = join(catalog.root, "projects", id);
    const bytes = async (file: string) => (await stat(file).catch(error => { if (error.code !== "ENOENT") throw error; }))?.size ?? 0;
    const files = await readdir(join(directory, "memory")).catch(error => { if (error.code !== "ENOENT") throw error; return [] as string[]; });
    const settings = await bytes(join(directory, "project.yaml")) + await bytes(join(directory, "INSTRUCTIONS.md"));
    const memory = (await Promise.all(files.filter(name => name.endsWith(".md")).map(name => bytes(join(directory, "memory", name))))).reduce((a, b) => a + b, 0);
    const coordinator = this.owner.projectHub && catalog.coordinator(id);
    const history = coordinator ? await bytes(catalog.sessionFile(coordinator.id)) : this.replica.bytes(id);
    const replication = this.owner.projectHub ? "Hub" : this.self(this.network.registry)?.replicate === false
      ? "Replication off" : this.issue ?? (this.syncedAt ? `Last sync ${this.syncedAt}` : "Waiting for sync");
    return { settings, memory, history, replication };
  }
}
