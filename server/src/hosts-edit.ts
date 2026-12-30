import { endpointFields, hostOrigin, peerEndpoint, registryDocument, registryYaml } from "../../pi/extensions/shared/read-host-registry.mjs";
import { hostAlias, hubOf, revisionOf, validateRegistry, type Member, type PendingHost, type Registry } from "./network.js";
import { object } from "./pi-records.js";
import { CommandError } from "./thread-commands.js";

/** Generations count within one group only. */
export type HostsBase = { group: string; generation: number };
export type HostEntry = { hostId?: string; alias: string; remote?: string; hub?: boolean; enabled?: boolean; replicate?: boolean };
export type HostsVersion = HostsBase & { text: string };

const BASE = /^# Network ([a-f0-9-]{36}), version (\d{1,15})\./;
const fail = (message: string): never => { throw new CommandError("invalid_command", message); };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class HostsConflict extends CommandError {
  constructor(readonly current: HostsVersion) { super("hosts_conflict", "Hosts changed since this version was opened. Review the current list and make the change again."); }
}

/** The editable text. Identities stay in network.json. */
export function renderHosts({ group, generation, members, pending }: Registry): string {
  return [`# Network ${group}, version ${generation}. Keep this line: it tells which version you edited.\n`,
    "# Change alias, endpoint, port (default 8443), enabled or replicate, or delete a host to remove it. A new entry waits until you add that machine.\n",
    ...members.map(({ alias, remote, hub, enabled, replicate }) => registryYaml([{ alias, ...(remote ? endpointFields(remote) : {}), ...(hub ? { hub } : {}),
      ...(enabled === false ? { enabled } : {}), ...(replicate === false ? { replicate } : {}) }])),
    ...pending.map(({ alias, remote }) => "# Waiting to join\n" + registryYaml([{ alias, ...endpointFields(remote) }]))].join("");
}
export const hostsVersion = (registry: Registry): HostsVersion => ({ group: registry.group, generation: registry.generation, text: renderHosts(registry) });

export function parseHosts(text: string): { base?: HostsBase; hosts: unknown[] } {
  const found = BASE.exec(text);
  let hosts: unknown[];
  try { hosts = registryDocument(text).hosts; }
  catch (error) { return fail(`Invalid YAML: ${message(error)}`); }
  return { hosts, ...(found ? { base: { group: found[1]!, generation: Number(found[2]) } } : {}) };
}

function entry(value: unknown, structured: boolean): HostEntry {
  if (!object(value)) return fail("Each host needs an alias and an endpoint");
  const unknown = Object.keys(value).find((key) => !["alias", "endpoint", "port", "remote", "hub", "enabled", "replicate", ...(structured ? ["hostId"] : [])].includes(key));
  if (unknown) fail(`Unknown host setting: ${unknown}`);
  if (value.hostId !== undefined && typeof value.hostId !== "string") fail("Invalid host ID");
  for (const key of ["hub", "enabled", "replicate"]) if (value[key] !== undefined && typeof value[key] !== "boolean") fail(`${key} must be true or false`);
  try {
    const { endpoint, port, remote, ...fields } = value;
    if (remote !== undefined && (endpoint !== undefined || port !== undefined)) return fail("Use endpoint and port instead of mixing them with a legacy URL");
    const origin = remote !== undefined ? peerEndpoint(remote) : endpoint !== undefined || port !== undefined ? hostOrigin(endpoint, port) : undefined;
    return { ...fields, alias: hostAlias(value.alias), ...(origin ? { remote: origin } : {}) } as HostEntry;
  } catch (error) { return fail(message(error)); }
}

/** The registry a full list asks for, with the generation unchanged. `caller` is the machine that makes the edit. */
function plan(registry: Registry, values: unknown[], structured: boolean, caller: string): Registry {
  const entries = values.map((value) => entry(value, structured)), hub = hubOf(registry);
  const targets: (Member | PendingHost)[] = [...registry.members, ...registry.pending];
  const matched = new Map<Member | PendingHost, HostEntry>(), open = new Set(entries);
  // An address belongs to one machine, so it identifies an entry better than its name.
  const match = (same: (target: Member | PendingHost, item: HostEntry) => boolean) => {
    for (const item of open) {
      const target = targets.find((candidate) => !matched.has(candidate) && same(candidate, item));
      if (target) { matched.set(target, item); open.delete(item); }
    }
  };
  match((target, item) => item.hostId !== undefined && "hostId" in target && target.hostId === item.hostId);
  const lost = [...open].find((item) => item.hostId !== undefined);
  if (lost) fail(`${lost.alias} is not a member of the network`);
  // Without an ID, a name and an address of two different hosts do not tell which one is meant.
  const left = targets.filter((target) => !matched.has(target));
  for (const item of open) {
    const address = item.remote && left.find(({ remote }) => remote === item.remote), name = left.find(({ alias }) => alias === item.alias);
    if (address && name && address !== name) fail(`${item.alias} has the address of ${address.alias}. Save one change at a time`);
  }
  match((target, item) => item.remote !== undefined && target.remote === item.remote);
  match((target, item) => target.alias === item.alias);
  match((target, item) => target === hub && item.hub === true);

  const members = registry.members.flatMap((member): Member[] => {
    const item = matched.get(member);
    if (!item) {
      if (member.hub) fail(`${member.alias} is the hub. Use Set as hub on another host before removing it`);
      if (member.hostId === caller) fail(`${member.alias} is this machine. Use Leave network instead of removing it`);
      return [];
    }
    if (!!item.hub !== !!member.hub) fail(`${hub.alias} is the hub. Use Set as hub to move it; editing hub: true does not`);
    if (member.hub && (item.enabled === false || item.replicate === false)) fail("The hub cannot be disabled or stop replicating");
    if (member.hostId === caller && item.enabled === false && member.enabled !== false) fail(`${member.alias} is this machine. Disable it from another host`);
    return [{ hostId: member.hostId, fingerprint: member.fingerprint, alias: item.alias, ...(item.remote ? { remote: item.remote } : {}), ...(member.hub ? { hub: true } : {}),
      ...(item.enabled === false ? { enabled: false } : {}), ...(item.replicate === false ? { replicate: false } : {}) }];
  });
  // It may be one host whose name and address both changed.
  if (!structured && open.size && members.length < registry.members.length) fail("This removes a host and adds another. Save the two changes separately");
  const waiting = (item: HostEntry): PendingHost => {
    if (item.hub) fail(`${hub.alias} is the hub. Use Set as hub to move it; editing hub: true does not`);
    if (item.enabled === false || item.replicate === false) fail(`${item.alias} has not joined yet, so it cannot be disabled`);
    return { alias: item.alias, remote: item.remote ?? fail(`${item.alias} needs an endpoint`) };
  };
  const pending = [...registry.pending.flatMap((host) => { const item = matched.get(host); return item ? [waiting(item)] : []; }), ...[...open].map(waiting)];
  try { return validateRegistry({ ...registry, members, pending }); }
  catch (error) { return fail(message(error)); }
}

/** Undefined if the list is what the registry already says, whatever version it was based on: repeating an edit is harmless. */
export function editHosts(registry: Registry, input: { text?: unknown; hosts?: unknown; base?: unknown }, caller: string): Registry | undefined {
  const structured = input.text === undefined;
  if (structured ? !Array.isArray(input.hosts) : typeof input.text !== "string" || input.hosts !== undefined) fail("Send either the list of hosts or its text");
  const { hosts, base = input.base } = structured ? { hosts: input.hosts as unknown[] } as ReturnType<typeof parseHosts> : parseHosts(input.text as string);
  if (!object(base) || typeof base.group !== "string" || typeof base.generation !== "number") return fail("The first line, which names the edited version, is missing. Reload the list and make the change again");
  const current = base.group === registry.group && base.generation === registry.generation;
  let next: Registry;
  try { next = plan(registry, hosts, structured, caller); }
  catch (error) {
    if (current) throw error;
    throw new HostsConflict(hostsVersion(registry)); // The refusal may only be due to the old version.
  }
  if (revisionOf(next) === revisionOf(registry)) return;
  if (!current) throw new HostsConflict(hostsVersion(registry));
  return next;
}
