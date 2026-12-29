import { constants } from "node:fs";
import { cp, lstat, mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { privateDirectory, replacePrivateFile, syncDirectory } from "./catalog-storage.js";
import { digest } from "./hub-registry.js";
import type { HostOwner } from "./host-owner.js";
import { object } from "./pi-records.js";
import { projectMirror } from "./project-thread-requests.js";
import { validProjectId } from "./project-definition.js";

const tables = ["hub_requests", "hub_reports", "hub_threads"] as const;
const block = 512 * 1024;
const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
type Copy = { projectId: string; files: string[]; coordinator?: string; history: string[]; bytes: number };
type Manifest = { group: string; projects: Copy[]; state: string[] };
const keys = (m: Manifest) => new Set([...m.state, ...m.projects.flatMap(p => [...p.files, ...p.history])]);
function manifest(value: unknown, group: string): Manifest {
  if (!object(value) || value.group !== group || !Array.isArray(value.state) || !value.state.every(hash) || !Array.isArray(value.projects)
    || !value.projects.every(p => object(p) && validProjectId(p.projectId) && Array.isArray(p.files) && p.files.every(hash)
      && Array.isArray(p.history) && p.history.every(hash) && typeof p.bytes === "number" && (p.coordinator === undefined
        ? !p.history.length : typeof p.coordinator === "string" && /^[0-9a-f-]{36}$/.test(p.coordinator)))) throw new Error("Invalid hub snapshot");
  return value as Manifest;
}

/** Only the hub tables travel. Deliveries, worker reports and ordinary sessions belong to this host. */
export class HubReplica {
  private readonly dir: string;
  private current?: Manifest;
  private available = new Set<string>();
  private lastBuild = 0;
  private building?: Promise<Manifest>;
  private readonly histories = new Map<string, { version: string; parts: string[] }>();
  constructor(private readonly owner: HostOwner) { this.dir = join(owner.hubData.catalog.root, "hub-replica"); }
  get revision() { return this.current && digest(JSON.stringify(this.current)); }
  get group() { return this.current?.group; }
  bytes(project: unknown) { return this.current?.projects.find(p => p.projectId === project)?.bytes ?? 0; }
  async load(group: string) {
    await privateDirectory(this.dir);
    const text = await readFile(join(this.dir, "manifest.json"), "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
    if (text) this.adopt(manifest(JSON.parse(text), group));
  }
  private adopt(next: Manifest) { this.current = next; this.available = keys(next); }
  private async put(id: string, data: Buffer) {
    if (!hash(id) || data.length > block || digest(data) !== id) throw new Error("Invalid replica block");
    const file = await open(join(this.dir, id), constants.O_CREAT | constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_TRUNC, 0o600);
    try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
  }
  private async store(bytes: Buffer) {
    const ids: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += block) {
      const data = bytes.subarray(offset, offset + block), id = digest(data);
      if (!this.available.has(id)) await this.put(id, data);
      ids.push(id);
    }
    return ids;
  }
  async chunk(id: unknown) {
    if (!hash(id) || !this.available.has(id)) throw new Error("Snapshot changed; retry");
    return (await readFile(join(this.dir, id))).toString("base64");
  }
  private async text(ids: string[]) {
    const parts: Buffer[] = [];
    for (const id of ids) {
      const data = await readFile(join(this.dir, id));
      if (digest(data) !== id) throw new Error("Damaged hub replica");
      parts.push(data);
    }
    return Buffer.concat(parts).toString("utf8");
  }
  private async commit(next: Manifest) {
    if (digest(JSON.stringify(next)) === this.revision) return;
    await syncDirectory(this.dir);
    await replacePrivateFile(join(this.dir, "manifest.json"), JSON.stringify(next));
    this.adopt(next);
    for (const name of await readdir(this.dir)) if (hash(name) && !this.available.has(name)) await rm(join(this.dir, name), { force: true });
  }
  async snapshot(group: string, force = false): Promise<Manifest> {
    if (force) await this.building;
    if (!force && this.current && Date.now() - this.lastBuild < 8000) return this.current;
    return this.building ??= this.build(group).finally(() => { this.building = undefined; });
  }
  private async build(group: string) {
    const { catalog, projects, database } = this.owner.hubData;
    await privateDirectory(this.dir);
    await projects.refresh();
    const copies: Copy[] = [];
    for (const project of projects.summaries()) {
      if ("error" in project || project.memoryErrors?.length) throw new Error(`Repair project ${project.id} before replication`);
      const files = await this.store(Buffer.from(JSON.stringify(await projects.mirrorContent(project.id))));
      const coordinator = catalog.coordinator(project.id)?.id;
      let history: string[] = [], bytes = 0;
      if (coordinator) {
        await catalog.validateSessionFile(coordinator);
        const path = catalog.sessionFile(coordinator), info = await stat(path, { bigint: true });
        const version = `${info.ino}:${info.mtimeNs}:${info.size}`;
        const saved = this.histories.get(coordinator);
        bytes = Number(info.size);
        if (saved?.version === version && saved.parts.every(id => this.available.has(id))) history = saved.parts;
        else {
          const data = await readFile(path);
          if (data.length !== bytes || data.at(-1) !== 10) throw new Error("Coordinator writing; retrying");
          history = await this.store(data);
          this.histories.set(coordinator, { version, parts: history });
        }
      }
      copies.push({ projectId: project.id, files, coordinator, history, bytes });
    }
    const state = database.use(db => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    const next = { group, projects: copies, state: await this.store(Buffer.from(JSON.stringify(state))) };
    await this.commit(next);
    this.lastBuild = Date.now();
    return next;
  }
  async receive(group: string, input: unknown, fetch: (id: string) => Promise<unknown>) {
    const next = manifest(input, group);
    for (const id of keys(next)) {
      if (this.available.has(id)) continue;
      const data = await fetch(id);
      if (typeof data !== "string") throw new Error("Missing replica block");
      await this.put(id, Buffer.from(data, "base64"));
    }
    await this.commit(next);
  }
  /** A replaced hub may hold changes the new hub never received, which its mirrors would overwrite. */
  async backup(name: string) {
    const { catalog, projects } = this.owner.hubData, target = join(catalog.root, name);
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (const { id } of projects.summaries()) {
      for (const file of ["project.yaml", "INSTRUCTIONS.md", "memory"]) {
        await cp(join(catalog.root, "projects", id, file), join(target, id, file), { recursive: true })
          .catch(error => { if (error.code !== "ENOENT") throw error; });
      }
      const coordinator = catalog.coordinator(id);
      if (coordinator) await cp(catalog.sessionFile(coordinator.id), join(target, id, "coordinator.jsonl"));
    }
  }
  async restore(revision: string, install: boolean) {
    const { catalog, projects, database } = this.owner.hubData;
    if (!this.current || revision !== this.revision) throw new Error("Wait for a complete replica before promotion");
    const next = this.current;
    const ids = new Set(next.projects.map(p => p.projectId));
    for (const dir of await readdir(join(catalog.root, "projects"), { withFileTypes: true })) {
      if (!dir.isDirectory() || !validProjectId(dir.name) || ids.has(dir.name)) continue;
      // The hub pushes project files sooner than members pull snapshots. A mirrored project missing here is newer, not foreign.
      const mirrored = await lstat(join(catalog.root, "projects", dir.name, ".mirror")).then(file => file.isFile(), () => false);
      if (!mirrored) throw new Error(`Destination has another project: ${dir.name}`);
    }
    for (const item of next.projects) {
      const mirror = projectMirror(JSON.parse(await this.text(item.files)));
      if (mirror.projectId !== item.projectId || !mirror.content) throw new Error("Conflicting project in replica");
      const old = catalog.coordinator(item.projectId);
      if (old && old.id !== item.coordinator) throw new Error("Destination has another coordinator");
      if (item.coordinator) {
        const history = await this.text(item.history);
        const header = JSON.parse(history.split("\n", 1)[0]!);
        if (header.id !== item.coordinator || header.type !== "session" || header.version !== 3 || !history.endsWith("\n")) throw new Error("Invalid coordinator history");
        if (install) await catalog.restoreCoordinator(item.projectId, item.coordinator, await projects.coordinatorDirectory(item.projectId), history);
      }
      if (install) await projects.mirror(mirror, () => undefined);
    }
    const state: unknown = JSON.parse(await this.text(next.state));
    if (!Array.isArray(state) || state.length !== tables.length) throw new Error("Invalid hub state");
    database.transaction(db => {
      for (const [i, table] of tables.entries()) {
        const columns = db.prepare(`SELECT * FROM ${table} LIMIT 0`).columns().map(c => c.name);
        const insert = db.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?").join(",")})`);
        if (install) db.exec(`DELETE FROM ${table}`);
        for (const row of state[i]) {
          if (!object(row) || columns.some(key => !(key in row))) throw new Error("Incompatible hub database");
          if (install) insert.run(...columns.map(key => row[key] as string | number | null));
        }
      }
    });
  }
}
