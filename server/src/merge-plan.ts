import { hostAlias, hubOf, validateRegistry, type Registry } from "./network.js";
import { object } from "./pi-records.js";
import { validDisplayName } from "./project-definition.js";
import { CommandError } from "./thread-commands.js";

export type MergeSide = { version: number; registry: Registry; proposedEndpoint?: string; projects: { id: string; name?: string; archived: boolean }[];
  blockers: { code: string; message: string }[] };
export type Plan = { winner: string; hostRenames: Record<string, string>; projectRenames: Record<string, string>; localGeneration: number; peerGeneration: number };
export const pendingKey = (remote: string) => `pending:${remote}`;
const bad = (message: string): never => { throw new CommandError("invalid_command", message); };
export function readPlan(p: Record<string, unknown>): Plan {
  if (typeof p.winner !== "string" || !Number.isSafeInteger(p.localGeneration) || !Number.isSafeInteger(p.peerGeneration)) return bad("Choose a hub and both network generations");
  const names = (v: unknown, project = false) => {
    if (!object(v) || Object.keys(v).length > 2048) return bad("Invalid merge rename map");
    return Object.fromEntries(Object.entries(v).map(([id, name]) => {
      if (project && !validDisplayName(name)) return bad("Give each project a name of at most 128 bytes");
      return [id, project ? name as string : hostAlias(name)];
    }));
  };
  return { winner: p.winner, localGeneration: Number(p.localGeneration), peerGeneration: Number(p.peerGeneration), hostRenames: names(p.hostRenames), projectRenames: names(p.projectRenames, true) };
}

// Keep the original registry for revision checks and recovery until the merge commits.
export function mergeRegistry({ registry, proposedEndpoint }: MergeSide): Registry {
  if (!proposedEndpoint) return registry;
  const hub = hubOf(registry);
  if (registry.members.length !== 1 || hub.remote) return bad("Only a standalone hub without an endpoint can use the dialed address");
  return validateRegistry({ ...registry, members: [{ ...hub, remote: proposedEndpoint }] });
}

export function plannedMerge(local: MergeSide, peer: MergeSide, plan: Plan, mergeId: string) {
  const a = hubOf(local.registry), c = hubOf(peer.registry);
  if (a.hostId === c.hostId || ![a.hostId, c.hostId].includes(plan.winner)) return bad("Choose one of the two hubs");
  if (local.version !== peer.version || local.registry.generation !== plan.localGeneration || peer.registry.generation !== plan.peerGeneration) {
    throw new CommandError("resource_conflict", "The version or generation changed. Preview both networks again.");
  }
  const [win, lose] = plan.winner === a.hostId ? [local, peer] : [peer, local], w = mergeRegistry(win), l = mergeRegistry(lose);
  for (const [side, loser] of [[win, false], [lose, true]] as const) for (const b of side.blockers) {
    if (b.code !== "running_coordinators" || loser) throw new CommandError("resource_conflict", b.message);
  }
  const related = w.lineage.some(x => x.group === l.group) || l.lineage.some(x => x.group === w.group);
  const members = w.members.slice();
  for (const m of l.members) {
    const same = members.find(x => x.hostId === m.hostId || x.fingerprint === m.fingerprint || x.remote === m.remote);
    if (same) {
      if (related && same.hostId === m.hostId && same.fingerprint === m.fingerprint) continue;
      return bad(`Both networks list the same machine: ${m.alias}`);
    }
    members.push({ ...m, hub: undefined });
  }
  const seen = new Set(members.map(m => m.remote));
  const pending = [...w.pending, ...l.pending].filter(m => { if (seen.has(m.remote)) return false; seen.add(m.remote); return true; });
  const hostKeys = new Set([...members.map(m => m.hostId), ...pending.map(m => pendingKey(m.remote))]);
  if (Object.keys(plan.hostRenames).some(id => !hostKeys.has(id))) return bad("A host rename no longer refers to a host or pending address");
  const lineage = new Map([...w.lineage, ...l.lineage].filter(x => x.group !== w.group && x.group !== l.group).map(x => [x.group, x]));
  lineage.set(l.group, { group: l.group, mergeId });
  const registry = validateRegistry({ group: w.group, generation: w.generation + 1, lineage: [...lineage.values()],
    members: members.map(m => ({ ...m, alias: Object.hasOwn(plan.hostRenames, m.hostId) ? plan.hostRenames[m.hostId] : m.alias })),
    pending: pending.map(m => ({ ...m, alias: Object.hasOwn(plan.hostRenames, pendingKey(m.remote)) ? plan.hostRenames[pendingKey(m.remote)] : m.alias })) });
  const shared = new Set<string>(), names = new Set<string>(), projects = new Set<string>();
  for (const [side, losing] of [[win, false], [lose, true]] as const) for (const p of side.projects) {
    if (losing && projects.has(p.id)) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(p.id)) return bad(`Both networks have the old project ID ${p.id}`);
      shared.add(p.id); continue;
    }
    projects.add(p.id);
    const name = Object.hasOwn(plan.projectRenames, p.id) ? plan.projectRenames[p.id] : p.name;
    if (!name || names.has(name.normalize().toLowerCase())) return bad(`Choose a distinct name for project ${name ?? p.id}`);
    names.add(name.normalize().toLowerCase());
  }
  if (Object.keys(plan.projectRenames).some(id => !projects.has(id))) return bad("A project rename no longer refers to a project");
  return { registry, shared, win, lose };
}
