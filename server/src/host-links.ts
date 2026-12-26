import { readHostRegistry, type RegisteredHost } from "../../pi/extensions/shared/read-host-registry.mjs";
import { identifier } from "./host-commands.js";
import { LocalClient } from "./local-client.js";
import { object } from "./pi-records.js";
import type { Channel } from "./session-catalog.js";

const REQUEST_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;

/** One connected thread host. The hub's own host is a peer too, without a connection. */
export type Peer = {
  readonly hostId: string;
  readonly alias: string;
  request: (method: string, payload: unknown) => Promise<unknown>;
  /** The host broke the protocol or stopped answering: drop the connection and try again later. */
  fail: (error: Error) => void;
};
type Link = {
  target: RegisteredHost;
  abort: AbortController;
  client?: LocalClient;
  peer?: Peer;
  connecting: boolean;
  retryAt: number;
  attempts: number;
  /** From its latest connection. The registry's pin is not proof that this host has that ID. */
  hostId?: string;
  error?: string;
  /** Connected, but cannot run threads for this hub. */
  refused?: string;
};
export type KnownHost = { hostId?: string; alias: string; enabled: boolean; connected: boolean; refused?: string };
type Events = { /** Without work for them, hosts are left alone. */ needed: () => boolean; connected: (peer: Peer) => void; summaries: (peer: Peer, value: unknown) => void };

/** The hub's outbound connections, one per enabled registered host. Thread hosts never dial the hub. */
export class HostLinks {
  private readonly links = new Map<string, Link>();
  private registry: RegisteredHost[] = [];
  private registryError?: string;
  private open = true;

  constructor(private readonly channel: Channel, private readonly hostId: string, private readonly events: Events) {}

  close(): void {
    this.open = false;
    this.clear();
  }

  peers(): Peer[] { return [...this.links.values()].flatMap(({ peer }) => peer ? [peer] : []); }

  /** Registered hosts, connected ones first. One host can be registered under several addresses. */
  hosts(): KnownHost[] {
    const local = this.registry.find((host) => !host.remote && !host.root);
    return [{ hostId: this.hostId, alias: local?.alias ?? "localhost", enabled: true, connected: true },
      ...this.registry.filter((host) => host.remote).map(({ key, alias, enabled, hostId }) => {
        const link = this.links.get(key);
        return { hostId: hostId ?? link?.hostId, alias, enabled, connected: !!link?.peer, ...(link?.refused ? { refused: link.refused } : {}) };
      }).sort((left, right) => Number(right.connected) - Number(left.connected) || Number(right.enabled) - Number(left.enabled))];
  }

  /** Enabled hosts that have neither a pinned ID nor connected since the hub started. */
  unidentified(): string[] { return this.hosts().flatMap((host) => host.enabled && !host.hostId ? [host.alias] : []); }

  /** Why no request may be queued for this host. Undefined also while it cannot be told whether the host was removed:
   * the hosts file is invalid, or the host may be one of the unidentified ones. */
  unavailable({ hostId, hostAlias }: { hostId: string; hostAlias: string }): string | undefined {
    if (this.registryError) return;
    const hosts = this.hosts(), same = hosts.filter((host) => host.hostId === hostId);
    if (same.length ? same.some((host) => host.enabled) : this.unidentified().length) return;
    return same.length || hosts.some((host) => !host.hostId && host.alias === hostAlias) ? `${hostAlias} is disabled in Hosts` : `${hostAlias} is not registered on the hub`;
  }

  refresh(): void {
    if (!this.open) return;
    try {
      this.registry = readHostRegistry(this.channel);
      this.registryError = undefined;
    } catch (error) {
      // Invalid configuration must revoke existing connections, not leave stale targets active.
      this.registry = [];
      const message = error instanceof Error ? error.message : "Invalid host registry";
      if (message !== this.registryError) this.report("registry", message);
      this.registryError = message;
    }
    const targets = this.events.needed() ? this.registry.filter((host) => host.enabled && host.remote) : [];
    for (const [key, link] of this.links) {
      const target = targets.find((target) => target.key === key);
      if (target && target.remote === link.target.remote && (!target.hostId || !link.hostId || target.hostId === link.hostId)) continue;
      this.disconnect(link);
      this.links.delete(key);
    }
    for (const target of targets) {
      let link = this.links.get(target.key);
      if (!link) this.links.set(target.key, link = { target, abort: new AbortController(), connecting: false, retryAt: 0, attempts: 0 });
      link.target = target; // Alias edits do not require reconnecting.
      if (!link.client && !link.connecting && Date.now() >= link.retryAt) void this.connect(link);
    }
  }

  private clear(): void {
    for (const link of this.links.values()) this.disconnect(link);
    this.links.clear();
  }

  private disconnect(link: Link): void {
    link.abort.abort();
    link.client?.close();
    link.client = link.peer = undefined;
  }

  private report(host: string, message: string): void {
    console.error(JSON.stringify({ type: "project_host_error", host, message }));
  }

  private async connect(link: Link): Promise<void> {
    link.connecting = true;
    let failed = false, peer: Peer | undefined, early: unknown;
    const current = () => this.open && this.links.get(link.target.key) === link && !failed;
    const fail = (error: Error): void => {
      if (!current()) return;
      failed = true;
      link.client?.close();
      link.client = link.peer = undefined;
      link.retryAt = Date.now() + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(link.attempts++, 5));
      if (link.error !== error.message) this.report(link.target.alias, error.message);
      link.error = error.message;
    };
    try {
      const { client, hello } = await LocalClient.openRemote(link.target.remote!, this.channel, (record) => {
        if (!current()) return;
        if (record.type === "disconnected") fail(new Error(String(record.message)));
        else if (record.type === "summaries") {
          if (peer) this.events.summaries(peer, record.result);
          else early = record.result; // Newer than the subscription's own reply.
        }
      }, link.abort.signal);
      if (!current()) { client.close(); return; }
      link.client = client;
      const { hostId } = hello, capabilities = hello.capabilities as unknown[];
      if (link.target.hostId && hostId !== link.target.hostId) throw new Error("Host identity changed; confirm the replacement in Hosts");
      if (!identifier(hostId)) throw new Error("Invalid host identity");
      link.hostId = hostId;
      if (hostId === this.hostId) throw new Error("Ignoring this server's own endpoint");
      const assertOnce = () => {
        if ([...this.links.values()].some((other) => other !== link && other.peer?.hostId === hostId)) throw new Error("This host is registered twice; remove one entry in Hosts");
      };
      assertOnce();
      link.refused = !capabilities.includes("projects") ? "This host does not support projects; update pi-console there and restart it"
        : capabilities.includes("projects.hub") ? "This host is a project hub itself; only one host can be the hub" : undefined;
      if (link.refused) throw new Error(link.refused);
      const request = async (method: string, payload: unknown): Promise<unknown> => {
        if (!current()) throw new Error("The host is not connected");
        const deadline = setTimeout(() => fail(new Error("The host did not answer in time")), REQUEST_MS);
        try { return await client.request(method, payload); }
        finally { clearTimeout(deadline); }
      };
      const created: Peer = { hostId, get alias() { return link.target.alias; }, request, fail };
      const summaries = await request("sessions.subscribe", {});
      if (!object(summaries) || summaries.hostId !== hostId) throw new Error("Invalid session subscription identity");
      if (!current()) return;
      assertOnce(); // The other entry may have connected at the same time.
      link.attempts = 0;
      link.error = undefined;
      link.peer = peer = created;
      this.events.summaries(peer, early ?? summaries);
      this.events.connected(peer);
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Connection failed"));
    } finally { link.connecting = false; }
  }
}
