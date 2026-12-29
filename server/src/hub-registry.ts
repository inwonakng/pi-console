import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { peerEndpoint, registryDocument, registryPath, registryYaml } from "../../pi/extensions/shared/read-host-registry.mjs";
import { object } from "./pi-records.js";

export type Member = { remote: string; alias: string; hub?: true; enabled?: false; replicate?: false };
export type Registry = { group: string; generation: number; members: Member[]; activation?: string };
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const hubOf = (registry: Registry) => registry.members.find(member => member.hub)!;
export function member(input: unknown): Member {
  if (!object(input) || typeof input.alias !== "string" || !input.alias.trim() || /[\x00-\x1f\x7f]/.test(input.alias)
    || input.alias.length > 200 || input.root !== undefined || input.host_id !== undefined
    || [input.enabled, input.hub, input.replicate].some(value => value !== undefined && typeof value !== "boolean")) {
    throw new Error("Use a named HTTPS endpoint for each host. Keep profile paths and identity pins local.");
  }
  return { alias: input.alias.trim(), remote: peerEndpoint(input.remote), ...(input.hub ? { hub: true } : {}),
    ...(input.enabled === false ? { enabled: false } : {}), ...(input.replicate === false ? { replicate: false } : {}) };
}
export function validateRegistry(value: unknown): Registry {
  if (!object(value) || typeof value.group !== "string" || !/^[a-f0-9-]{36}$/.test(value.group)
    || typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 1
    || !Array.isArray(value.members) || value.members.length > 512 || (value.activation !== undefined &&
      (typeof value.activation !== "string" || !/^[a-f0-9]{64}$/.test(value.activation)))) throw new Error("Invalid registry revision");
  const members = value.members.map(member);
  if (members.filter(host => host.hub).length !== 1 || members.some(host => host.hub && (host.enabled === false || host.replicate === false))) {
    throw new Error("Choose exactly one enabled hub");
  }
  if (new Set(members.map(host => host.remote)).size !== members.length) throw new Error("Duplicate host endpoint");
  return { group: value.group, generation: value.generation, members, activation: value.activation };
}

// Keep the existing YAML list readable by pairing, discovery and the CLI. The header commits
// the revision together with its contents. Never silently replace a hand-edited replica.
function encode(input: Registry): string {
  const { group, generation, activation, members } = validateRegistry(input);
  const yaml = registryYaml(members);
  return `# ubipi ${group} ${generation} ${activation ?? "-"} ${digest(yaml)}\n${yaml}`;
}
export function readRegistry() {
  const path = registryPath(), file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.())) throw new Error("Use an owned regular hosts.yaml for synchronization");
  const source = file ? readFileSync(path, "utf8") : "";
  const hosts = source ? registryDocument(source).hosts : [];
  let registry: Registry | undefined;
  if (source.startsWith("# ubipi ")) {
    const [, , group, generation, activation] = source.split("\n", 1)[0]!.split(" ");
    registry = validateRegistry({ group, generation: Number(generation), activation: activation === "-" ? undefined : activation, members: hosts });
    if (source !== encode(registry)) throw new Error("Local hosts.yaml differs from the synced revision. Preserve your edits and restore the original before syncing.");
  }
  return { registry, revision: digest(source), hosts, source };
}
export function saveRegistry(expected: string, registry: Registry): void {
  const source = encode(registry), path = registryPath(), dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = readRegistry();
  if (expected !== current.revision) throw new Error("Hosts changed. Reopen Hosts before editing.");
  if (source === current.source) return;
  if (!current.registry && current.source) writeFileSync(`${path}.before-sync-${randomUUID()}`, current.source, { flag: "wx", mode: 0o600 });
  const temporary = `${path}.${randomUUID()}`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, source);
    fsyncSync(fd);
    renameSync(temporary, path);
  } catch (error) { unlinkSync(temporary); throw error; }
  finally { closeSync(fd); }
  const directory = openSync(dir, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}
