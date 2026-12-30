import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { peerEndpoint } from "../../pi/extensions/shared/read-host-registry.mjs";
import { object } from "./pi-records.js";

export type Member = { hostId: string; fingerprint: string; alias: string;
  /** Absent only while the machine is alone in its network. */
  remote?: string; hub?: true; enabled?: false; replicate?: false };
export type PendingHost = { alias: string; remote: string };
/** Shared by all members. Only the hub changes it. */
export type Registry = { group: string; generation: number;
  /** The networks merged into this one, so that their old members recognize it. */
  lineage: { group: string; mergeId: string }[];
  members: Member[]; pending: PendingHost[];
  /** The snapshot a hub transfer handed over. */
  activation?: string };
/** This machine's network.json: the registry and what concerns only this machine. */
export type Network = { hostId: string; registry: Registry;
  /** Digest of the hosts.yaml text last written, to tell an outdated file from an edited one. */
  rendered?: string;
  previous?: { registry: Registry; mergeId: string; waiting: boolean } };
export type RegisteredHost = { key: string; hostId: string; fingerprint: string; alias: string; enabled: boolean; remote: string };

export const digest = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
export const validHostId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
export const isFingerprint = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
export const hubOf = (registry: Registry): Member => registry.members.find((member) => member.hub)!;
export const memberOf = (registry: Registry, hostId: string): Member | undefined => registry.members.find((member) => member.hostId === hostId);
export const revisionOf = (registry: Registry): string => digest(JSON.stringify(registry));

export function hostAlias(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) throw new Error("Give each host a name of at most 200 characters");
  return value.trim();
}

function member(value: unknown): Member {
  if (!object(value) || !validHostId(value.hostId) || !isFingerprint(value.fingerprint)
    || [value.hub, value.enabled, value.replicate].some((flag) => flag !== undefined && typeof flag !== "boolean")) throw new Error("Invalid network member");
  return { hostId: value.hostId, fingerprint: value.fingerprint, alias: hostAlias(value.alias),
    ...(value.remote === undefined ? {} : { remote: peerEndpoint(value.remote) }), ...(value.hub ? { hub: true } : {}),
    ...(value.enabled === false ? { enabled: false } : {}), ...(value.replicate === false ? { replicate: false } : {}) };
}

/** Rebuilt in a fixed key order: revisions cover the serialized value. */
export function validateRegistry(value: unknown): Registry {
  if (!object(value) || !uuid(value.group) || !Number.isSafeInteger(value.generation) || Number(value.generation) < 1
    || !Array.isArray(value.members) || value.members.length > 512 || !Array.isArray(value.pending) || value.pending.length > 512
    || !Array.isArray(value.lineage) || !value.lineage.every((entry) => object(entry) && uuid(entry.group) && uuid(entry.mergeId))
    || value.activation !== undefined && !isFingerprint(value.activation)) throw new Error("Invalid network registry");
  const members = value.members.map(member);
  const pending = value.pending.map((entry: unknown): PendingHost => {
    if (!object(entry)) throw new Error("Invalid pending host");
    return { alias: hostAlias(entry.alias), remote: peerEndpoint(entry.remote) };
  });
  const hubs = members.filter(({ hub }) => hub);
  if (hubs.length !== 1 || hubs[0]!.enabled === false || hubs[0]!.replicate === false) throw new Error("A network needs exactly one enabled hub");
  if (members.length > 1 && members.some(({ remote }) => !remote)) throw new Error("Every host in a network needs an endpoint");
  const unique = (values: (string | undefined)[], label: string) => {
    const present = values.filter((item) => item !== undefined);
    if (new Set(present).size !== present.length) throw new Error(`Two hosts have the same ${label}`);
  };
  unique(members.map(({ hostId }) => hostId), "host ID");
  unique(members.map(({ fingerprint }) => fingerprint), "certificate");
  unique([...members, ...pending].map(({ alias }) => alias), "name");
  unique([...members, ...pending].map(({ remote }) => remote), "address");
  return { group: value.group, generation: Number(value.generation),
    lineage: value.lineage.map(({ group, mergeId }) => ({ group: String(group), mergeId: String(mergeId) })), members, pending,
    ...(value.activation === undefined ? {} : { activation: String(value.activation) }) };
}

/** A network of one, with this machine as its hub. */
export const ownNetwork = (hostId: string, fingerprint: string, alias = hostname()): Network => ({ hostId,
  registry: { group: randomUUID(), generation: 1, lineage: [], members: [{ hostId, fingerprint, alias, hub: true }], pending: [] } });

const networkFile = (root: string): string => join(root, "network.json");

export function readNetwork(root: string): Network | undefined {
  const path = networkFile(root), stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 1024 * 1024) throw new Error(`Invalid private network state: ${path}`);
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!object(value) || value.version !== 1 || !validHostId(value.hostId)) throw new Error(`Invalid network state: ${path}`);
  const registry = validateRegistry(value.registry);
  if (!memberOf(registry, value.hostId)) throw new Error("This machine is missing from its own network state");
  let previous: Network["previous"];
  if (value.previous !== undefined) {
    if (!object(value.previous) || !uuid(value.previous.mergeId) || typeof value.previous.waiting !== "boolean") throw new Error("Invalid previous network");
    previous = { registry: validateRegistry(value.previous.registry), mergeId: value.previous.mergeId, waiting: value.previous.waiting };
    if (hubOf(previous.registry).hostId !== value.hostId) throw new Error("Invalid previous hub");
  }
  return { hostId: value.hostId, registry, previous, ...(isFingerprint(value.rendered) ? { rendered: value.rendered } : {}) };
}

function write(root: string, { hostId, registry, rendered, previous }: Network): void {
  const path = networkFile(root), temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(file, JSON.stringify({ version: 1, hostId, registry, rendered, previous }, undefined, 2) + "\n");
      fsyncSync(file);
    } finally { closeSync(file); }
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
  const directory = openSync(root, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

/** Nobody can tell which hub is active until the state is read again at the next start. */
export class UndecidedNetwork extends Error {}

/** Replace network.json if it still holds `expected`. Returning means that the change took effect, and throwing anything but
 * UndecidedNetwork that it did not: a failed write can still have replaced the file, so it is read again. */
export function saveNetwork(root: string, expected: string | undefined, next: Network): void {
  const decision = (network: Network | undefined) => network && JSON.stringify([network.hostId, network.registry, network.previous]);
  const previous = readNetwork(root);
  if ((previous && revisionOf(previous.registry)) !== expected) throw new Error("The network changed meanwhile; try again");
  const checked = { ...next, registry: validateRegistry(next.registry), rendered: previous?.rendered }, wanted = decision(checked);
  if (!memberOf(checked.registry, checked.hostId)) throw new Error("This machine is missing from the new network");
  try { write(root, checked); }
  catch (error) {
    let found: string | undefined;
    try { found = decision(readNetwork(root)); }
    catch (cause) { throw new UndecidedNetwork("network.json cannot be read after a failed change. Restart the server", { cause }); }
    if (found === wanted) return;
    if (found === decision(previous)) throw error;
    throw new UndecidedNetwork("network.json has unexpected content after a failed change. Restart the server", { cause: error });
  }
}

/** After hosts.yaml was written. If this fails, the file still equals the state, so nothing is lost. */
export function saveRendered(root: string, rendered: string | undefined): void { write(root, { ...requireNetwork(root), rendered }); }

/** The other members, by what they are dialed and shown with. */
export function otherHosts({ hostId: self, registry }: Network): RegisteredHost[] {
  return registry.members.flatMap(({ hostId, fingerprint, alias, enabled, remote }) => hostId === self || !remote ? []
    : [{ key: hostId, hostId, fingerprint, alias, enabled: enabled !== false, remote }]);
}

export function requireNetwork(root: string): Network {
  const network = readNetwork(root);
  if (!network) throw new Error("This server has no network yet. Start it first");
  return network;
}
