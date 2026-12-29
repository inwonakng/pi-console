import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { peerEndpoint } from "../../pi/extensions/shared/read-host-registry.mjs";
import { hubOf, member, readRegistry, saveRegistry, validateRegistry, type Registry } from "./hub-registry.js";
import { HubReplica } from "./hub-replica.js";
import type { HostOwner } from "./host-owner.js";
import { LocalClient } from "./local-client.js";
import { localOrigins, matches } from "./local-origins.js";
import { outboundPeer } from "./peer-trust.js";
import { object } from "./pi-records.js";
import { validProjectId } from "./project-definition.js";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

// A recovering replica may not have seen the hub's last edits. Its revision must still be the newest.
const RECOVERY_STEP = 1000;

/** Members pull from their configured, paired hub. A former hub redirects late members. After a
 * recovery the old hub cannot, so members, and that hub once it returns, look for a newer hub themselves. */
export class HubSync {
  private readonly replica: HubReplica;
  private timer?: NodeJS.Timeout;
  private syncing?: Promise<void>;
  private changing = false;
  private stopped = false;
  private hubChecked = -Infinity;
  private issue?: string;
  private syncedAt?: string;
  private self?: string;
  generation = 0;
  constructor(private readonly owner: HostOwner, private readonly fingerprint: string) { this.replica = new HubReplica(owner); }

  async open() {
    const { registry } = readRegistry();
    if (registry) {
      this.generation = registry.generation;
      this.self = registry.members.find(m => localOrigins.includes(m.remote))?.remote;
      await this.replica.load(registry.group);
    }
    this.timer = setInterval(() => this.tick(), 12000);
    this.tick();
  }
  close() { clearInterval(this.timer); this.stopped = true; }
  private tick() {
    if (this.stopped || this.changing || this.syncing) return;
    this.syncing = this.pull().then(() => { this.issue = undefined; }, error => { this.issue = message(error); })
      .finally(() => { this.syncing = undefined; });
  }
  private async contact<T>(remote: string, run: (client: LocalClient) => Promise<T>) {
    const { client } = await LocalClient.openRemote(remote, undefined, AbortSignal.timeout(120000));
    try { return await run(client); } finally { client.close(); }
  }
  private check() { if (this.stopped || this.owner.shutdownStarted) throw new Error("Server stopping"); }
  private async identify(registry: Registry) {
    const local = registry.members.filter(m => m.enabled !== false && (localOrigins.includes(m.remote) || m.remote === this.self));
    if (!local.length) {
      for (const host of registry.members) if (host.enabled !== false && await matches(host.remote, this.fingerprint)) local.push(host);
    }
    if (local.length !== 1) throw new Error("Register this machine's reachable HTTPS address exactly once on the hub");
    return local[0]!;
  }
  private async pull() {
    const { registry, revision } = readRegistry();
    if (!registry) return;
    if (this.owner.projectHub) { await this.checkReplaced(registry, revision); return; }
    const host = await this.identify(registry);
    this.self = host.remote;
    const origin = hubOf(registry).remote;
    if (origin === this.self) { await this.owner.promote(); return; }
    try { await this.pullFrom(origin, registry, revision, host.replicate !== false); }
    catch (error) {
      const latest = await this.newerHub(registry);
      if (!latest) throw error;
      await this.identify(latest);
      this.check();
      saveRegistry(revision, latest);
      this.generation = latest.generation;
    }
  }
  /** A paired member that is the active hub of this group with a newer revision. */
  private async newerHub(registry: Registry): Promise<Registry | undefined> {
    const others = registry.members.filter(m => m.enabled !== false && m.remote !== this.self);
    const found = await Promise.allSettled(others.map(m => this.contact(m.remote, async client => {
      const status = await client.request("hub.status", {});
      if (!object(status) || !status.active) return;
      const latest = validateRegistry(status.registry);
      return latest.group === registry.group && hubOf(latest).remote === m.remote ? latest : undefined;
    })));
    const hubs = found.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : [])
      .sort((left, right) => right.generation - left.generation);
    if (hubs[0] && this.owner.projectHub && hubs[0].generation === registry.generation) {
      throw new Error(`${hubOf(hubs[0]).alias} is also an active hub at the same revision. Stop one of them.`);
    }
    return hubs[0] && hubs[0].generation > registry.generation ? hubs[0] : undefined;
  }
  private async checkReplaced(registry: Registry, revision: string) {
    if (performance.now() - this.hubChecked < 60000) return;
    this.self ??= hubOf(registry).remote;
    const latest = await this.newerHub(registry);
    if (latest) {
      this.owner.freezeHub();
      let committed = false;
      try {
        await this.replica.backup(`hub-backup-${registry.generation}`);
        this.check();
        saveRegistry(revision, latest);
        this.generation = latest.generation;
        committed = true;
      } finally { this.owner.finishTransfer(committed); }
    }
    this.hubChecked = performance.now();
  }
  private pullFrom(origin: string, registry: Registry, revision: string, replicate: boolean) {
    return this.contact(origin, async client => {
      const status = await client.request("hub.status", {});
      if (!object(status)) throw new Error("Invalid hub reply");
      const latest = validateRegistry(status.registry);
      if (latest.group !== registry.group || latest.generation < registry.generation) throw new Error("Hub registry conflict");
      const target = hubOf(latest).remote;
      const local = await this.identify(latest);
      if (local.remote !== this.self) throw new Error("Local endpoint changed");
      if (latest.generation === registry.generation && JSON.stringify(registry) !== JSON.stringify(latest)) throw new Error("Conflicting hub revisions");
      this.check();
      if (target === this.self) {
        if (!latest.activation || latest.activation !== this.replica.revision) throw new Error("Transfer snapshot does not match");
        await this.activate(latest, revision);
        return;
      }
      saveRegistry(revision, latest);
      this.generation = latest.generation;
      if (target !== origin || !replicate || local.replicate === false) return;
      const snapshot = await client.request("hub.snapshot", { revision: this.replica.revision });
      if (!object(snapshot)) throw new Error("Missing hub snapshot");
      if (snapshot.manifest) await this.replica.receive(latest.group, snapshot.manifest, id => client.request("hub.chunk", { id }));
      if (!snapshot.revision || snapshot.revision !== this.replica.revision) throw new Error("Incomplete snapshot");
      this.syncedAt = new Date().toISOString();
    });
  }
  private preflight(registry: Registry) {
    for (const host of registry.members) if (host.enabled !== false && host.remote !== this.self) {
      try { outboundPeer(this.owner.hubData.catalog.root, host.remote); }
      catch { throw new Error(`Pair the destination with ${host.alias} before transfer`); }
    }
  }
  private async activate(next: Registry, expected: string) {
    await this.replica.restore(next.activation!, false);
    await this.replica.restore(next.activation!, true);
    this.check();
    saveRegistry(expected, next);
    this.generation = next.generation;
    await this.owner.promote();
  }
  private async transfer(registry: Registry, revision: string, remote: string, admission: () => void) {
    const dest = registry.members.find(m => m.remote === remote);
    if (!dest || dest.hub || dest.enabled === false || dest.replicate === false) throw new Error("Choose an enabled replica");
    this.owner.freezeHub();
    let committed = false;
    try {
      await this.replica.snapshot(registry.group, true);
      const activation = this.replica.revision!;
      await this.contact(remote, async client => {
        const result = await client.request("hub.ready", { revision, activation });
        if (!object(result) || result.ready !== activation) throw new Error("Destination not ready");
      });
      await this.replica.snapshot(registry.group, true);
      if (activation !== this.replica.revision) throw new Error("Hub changed during transfer. Try again.");
      this.check(); admission();
      // Only the durable decision at the former hub permits the prepared destination to activate.
      saveRegistry(revision, { ...registry, generation: registry.generation + 1, activation,
        members: registry.members.map(m => ({ ...m, hub: m.remote === remote ? true : undefined })) });
      committed = true;
    } finally { this.owner.finishTransfer(committed); }
  }
  private async change(p: Record<string, unknown>, peer: string | undefined, admission: () => void) {
    const { registry, hosts, revision } = readRegistry();
    if (p.revision !== revision || p.confirmed !== true) throw new Error("Confirm the change against the latest Hosts list");
    const remote = peerEndpoint(p.remote);
    if (!registry) {
      if (peer) throw new Error("Complete setup locally");
      if (p.action === "create") {
        if (!await matches(remote, this.fingerprint)) throw new Error("Enter this host's reachable ubipi HTTPS address");
        const members = hosts.filter(m => m.remote !== undefined && peerEndpoint(m.remote) !== remote).map(m => member({ ...m, alias: m.alias || m.remote, hub: undefined }));
        if (hosts.some(m => m.root || m.host_id)) throw new Error("Move local profile entries and legacy identity pins out of hosts.yaml before sharing it");
        members.unshift(member({ alias: p.alias, remote, hub: true }));
        if (this.owner.projectHub === false && hosts.some(m => m.hub)) throw new Error("Join the existing hub instead");
        admission();
        const next = validateRegistry({ group: randomUUID(), generation: 1, members });
        await this.replica.load(next.group);
        this.check(); saveRegistry(revision, next); this.self = remote;
        if (!this.owner.projectHub) await this.owner.promote();
      } else if (p.action === "join" && !this.owner.projectHub) {
        const status = await this.contact(remote, client => client.request("hub.status", {}));
        if (!object(status) || !status.active) throw new Error("Choose the active hub");
        const next = validateRegistry(status.registry);
        if (hubOf(next).remote !== remote) throw new Error("Hub address mismatch");
        this.self = (await this.identify(next)).remote;
        await this.replica.load(next.group);
        this.check(); admission(); saveRegistry(revision, next);
      } else throw new Error("Create or join a hub first");
      return;
    }
    if (p.action === "recover") {
      if (peer || this.owner.projectHub || !this.self || this.self !== remote || !this.replica.revision || p.activation !== this.replica.revision
        || !registry.members.some(host => host.remote === remote && host.replicate !== false)) throw new Error("Select a complete local replica for recovery");
      const reachable = await this.contact(hubOf(registry).remote, async () => true).catch(() => false);
      if (reachable) throw new Error("The hub is reachable. Use Set as hub instead.");
      const newer = await this.newerHub(registry);
      if (newer) throw new Error(`${hubOf(newer).alias} is already the new hub. This host follows it at the next sync.`);
      this.preflightRecovery(registry);
      admission();
      await this.activate({ ...registry, generation: registry.generation + RECOVERY_STEP, activation: this.replica.revision,
        members: registry.members.map(m => ({ ...m, hub: m.remote === remote ? true : undefined })) }, revision);
      return;
    }
    if (!this.owner.projectHub) {
      if (peer) throw new Error("Only the active hub accepts edits");
      return this.contact(hubOf(registry).remote, async client => { await client.request("hub.change", p); });
    }
    if (p.action === "transfer") return this.transfer(registry, revision, remote, admission);
    const entries = registry.members.slice(), index = entries.findIndex(m => m.remote === remote), prior = entries[index];
    if (p.action === "add" && !prior) entries.push(member({ remote, alias: p.alias }));
    else if (!prior) throw new Error("Unknown host");
    else if (p.action === "rename") entries[index] = member({ ...prior, alias: p.alias });
    else if (prior.hub) throw new Error("Transfer the hub before removing or disabling it");
    else if (p.action === "remove") entries.splice(index, 1);
    else if (p.action === "replicate") entries[index] = member({ ...prior, replicate: prior.replicate === false });
    else if (p.action === "enable") entries[index] = member({ ...prior, enabled: prior.enabled === false });
    else throw new Error("Invalid host action");
    admission(); saveRegistry(revision, { ...registry, members: entries, generation: registry.generation + 1 });
  }
  private preflightRecovery(registry: Registry) { this.preflight({ ...registry, members: registry.members.filter(host => !host.hub) }); }
  assertMirror(endpoint?: string) {
    const { registry } = readRegistry();
    if (registry && (!endpoint || endpoint !== hubOf(registry).remote)) throw new Error("Only the current hub can mirror projects");
  }
  async request(method: string, p: Record<string, unknown>, peer: string | undefined, admission: () => void) {
    const { registry, revision, hosts } = readRegistry();
    const caller = registry?.members.find(m => m.remote === peer && m.enabled !== false);
    if (peer && !caller) throw new Error("Host not in the shared registry");
    if (method === "hub.status") return { registry, revision, active: this.owner.projectHub, self: this.self,
      activation: this.replica.revision, issue: this.issue, syncedAt: this.syncedAt,
      candidates: !registry ? hosts.map(m => ({ alias: m.alias, remote: m.remote, hub: m.hub })) : undefined };
    if (method === "hub.change") {
      if (this.changing) throw new Error("Another host change is in progress");
      this.changing = true;
      try { await this.syncing; this.check(); admission(); await this.change(p, peer, admission); return {}; }
      finally { this.changing = false; this.generation = readRegistry().registry?.generation ?? 0; this.tick(); }
    }
    if (!registry || !caller || !peer) throw new Error("Paired host required");
    if (method === "hub.ready" && caller.hub && !this.owner.projectHub && !this.changing) {
      await this.syncing;
      if (revision !== p.revision || !this.self || !p.activation || p.activation !== this.replica.revision) throw new Error("Replica not current. Wait for sync, then retry.");
      this.preflight(registry);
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
    const registry = readRegistry().registry;
    const replication = this.owner.projectHub ? "Hub" : !registry ? "Setup required" : registry.members.find(m => m.remote === this.self)?.replicate === false
      ? "Replication off" : this.issue ?? (this.syncedAt ? `Last sync ${this.syncedAt}` : "Waiting for sync");
    return { settings, memory, history, replication };
  }
}
