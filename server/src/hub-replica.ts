import { constants } from "node:fs";
import { cp, lstat, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { privateDirectory, replacePrivateFile, syncDirectory } from "./catalog-storage.js";
import { digest, memberOf, validHostId, type Registry } from "./network.js";
import type { HostOwner } from "./host-owner.js";
import { object } from "./pi-records.js";
import { projectMirror, threadStart, threadMessage, threadReports } from "./project-thread-requests.js";
import { validProjectId } from "./project-definition.js";
import { validateBoard } from "./project-board.js";
import { validateDelivery } from "./project-delivery.js";
import { scheduleRow } from "./schedules.js";

const tables = ["hub_requests", "hub_reports", "hub_threads", "hub_boards", "hub_deliveries"] as const;
const block = 512 * 1024;
const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
type Copy = { projectId: string; files: string[]; coordinator?: string; history: string[]; bytes: number };
type Manifest = { group: string; projects: Copy[]; state: string[] };
const keys = (m: Manifest) => new Set([...m.state, ...m.projects.flatMap(p => [...p.files, ...p.history])]);
function manifest(value: unknown, group: string): Manifest {
  if (!object(value) || value.group !== group || !Array.isArray(value.state) || value.state.length > 256 || !value.state.every(hash) || !Array.isArray(value.projects) || value.projects.length > 2048
    || !value.projects.every(p => object(p) && validProjectId(p.projectId) && Array.isArray(p.files) && p.files.every(hash)
      && p.files.length <= 64 && Array.isArray(p.history) && p.history.length <= 256 && p.history.every(hash) && typeof p.bytes === "number" && Number.isSafeInteger(p.bytes) && p.bytes >= 0 && (p.coordinator === undefined
        ? !p.history.length : typeof p.coordinator === "string" && /^[0-9a-f-]{36}$/.test(p.coordinator)))) throw new Error("Invalid hub snapshot");
  const result = value as Manifest;
  const ids = result.projects.flatMap(p => p.coordinator ? [p.coordinator] : []);
  if (new Set(result.projects.map(p => p.projectId)).size !== result.projects.length || new Set(ids).size !== ids.length || keys(result).size > 2048) throw new Error("Duplicate or oversized hub snapshot");
  return result;
}

/** Only the hub tables travel. Deliveries, worker reports and ordinary sessions belong to this host. */
export class HubReplica {
  private readonly dir: string;
  private current?: Manifest;
  private available = new Set<string>();
  private lastBuild = 0;
  private building?: Promise<Manifest>;
  private readonly histories = new Map<string, { version: string; parts: string[] }>();
  constructor(private readonly owner: HostOwner, private readonly directory?: string) { this.dir = directory ?? join(owner.hubData.catalog.root, "hub-replica"); }
  get revision() { return this.current && digest(JSON.stringify(this.current)); }
  get group() { return this.current?.group; }
  bytes(project: unknown) { return this.current?.projects.find(p => p.projectId === project)?.bytes ?? 0; }
  async load(group: string) {
    this.current = undefined;
    this.available.clear();
    this.histories.clear();
    this.lastBuild = 0;
    try {
      await privateDirectory(this.dir);
      const text = await readFile(join(this.dir, "manifest.json"), "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
      if (text) this.adopt(manifest(JSON.parse(text), group));
    } catch (error) {
      if (this.directory) throw error; // A merge's directory also holds its decision.
      // Another network's copy can be the only one left of its coordinators, so it is never deleted.
      const aside = `${this.dir}.${Date.now()}`;
      console.error(JSON.stringify({ type: "hub_replica_set_aside", path: aside, message: String(error) }));
      await rename(this.dir, aside);
      await privateDirectory(this.dir);
    }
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
    while (force && this.building) await this.building;
    if (!force && this.current && Date.now() - this.lastBuild < 8000) return this.current;
    return this.building ??= this.build(group, force).finally(() => { this.building = undefined; });
  }
  private async build(group: string, force: boolean) {
    const { catalog, projects, database } = this.owner.hubData;
    await privateDirectory(this.dir);
    await (force ? projects.refreshNow() : projects.refresh());
    if (projects.scanProblem) throw new Error(projects.scanProblem);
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
    const schedules = catalog.schedules.rows(copies.flatMap(({ coordinator }) => coordinator ?? []));
    const next = { group, projects: copies, state: await this.store(Buffer.from(JSON.stringify([...state, schedules]))) };
    await this.commit(next);
    this.lastBuild = Date.now();
    return next;
  }
  async receive(group: string, input: unknown, fetch: (id: string) => Promise<unknown>) {
    const next = manifest(input, group);
    await privateDirectory(this.dir);
    for (const id of keys(next)) {
      if (this.available.has(id)) continue;
      const data = await fetch(id);
      if (typeof data !== "string" || data.length > Math.ceil(block / 3) * 4) throw new Error("Missing or oversized replica block");
      await this.put(id, Buffer.from(data, "base64"));
    }
    await this.commit(next);
  }
  async merge(registry: Registry, expected: { id: string; name?: string; archived: boolean }[], shared: Set<string>, names: Record<string, string>, install: boolean) {
    const next = this.current;
    if (!next || next.group !== registry.group || next.projects.length !== expected.length) throw new Error("Merge projects changed since preview");
    const expectedProjects = new Map(expected.map(p => [p.id, p]));
    const { catalog, projects, database } = this.owner.hubData;
    const state: unknown = JSON.parse(await this.text(next.state));
    if (!Array.isArray(state) || state.length !== tables.length + 1 || !state.every(Array.isArray)) throw new Error("Invalid hub state");
    const schedules = state[tables.length] as unknown[];
    if (!schedules.every(scheduleRow) || schedules.some(s => !next.projects.some(p => p.coordinator === s.thread))) throw new Error("Invalid coordinator schedules");
    catalog.schedules.checkMergeRows(schedules);
    for (const p of next.projects) {
      const mirror = projectMirror(JSON.parse(await this.text(p.files)));
      const checked = expectedProjects.get(p.projectId);
      if (!checked || mirror.projectId !== p.projectId || !mirror.content || mirror.content.definition.name !== checked.name
        || !!mirror.content.definition.archived !== checked.archived) throw new Error("Merge projects changed since preview");
      const history = p.coordinator ? await this.text(p.history) : undefined;
      if (shared.has(p.projectId)) continue;
      const old = catalog.coordinator(p.projectId);
      if (old && old.id !== p.coordinator) throw new Error("Conflicting coordinator on destination");
      if (p.coordinator && history !== undefined) {
        if (Buffer.byteLength(history) !== p.bytes) throw new Error("Coordinator history length changed");
        await catalog.checkRestoreCoordinator(p.projectId, p.coordinator, history);
      }
      await projects.mergeProject(mirror, names[p.projectId], install);
      if (install && p.coordinator && history !== undefined) await catalog.restoreCoordinator(p.projectId, p.coordinator,
        await projects.coordinatorDirectory(p.projectId), history, schedules.filter(s => s.thread === p.coordinator));
    }
    if (install) {
      await projects.scanMerge();
    }
    database.transaction(db => {
      for (const [i, table] of tables.entries()) {
        const columns = db.prepare(`SELECT * FROM ${table} LIMIT 0`).columns().map(c => c.name).filter(c => c !== "seq");
        const insert = db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")}) ON CONFLICT DO NOTHING`);
        for (const row of state[i]) {
          if (!object(row) || columns.some(key => !(key in row) || row[key] !== null && typeof row[key] !== "string" && !Number.isSafeInteger(row[key]))
            || table !== "hub_boards" && table !== "hub_deliveries" && !(validHostId(row.host_id) || table === "hub_requests" && row.host_id === "" && row.state === "dismissed" && row.request === null)) throw new Error("Incompatible hub database row");
          if (table === "hub_boards") {
            if (!validProjectId(row.project_id)) throw new Error("Invalid project board ID");
            validateBoard(row);
            if (shared.has(row.project_id)) continue;
          } else if (table === "hub_deliveries") {
            if (!validProjectId(row.project_id)) throw new Error("Invalid project delivery ID");
            validateDelivery(row);
            if (shared.has(row.project_id)) continue;
          } else if (table === "hub_threads") {
            if (!Array.isArray(JSON.parse(String(row.threads)))) throw new Error("Invalid hub thread rows");
          } else {
            if (!validHostId(row.id) || !validHostId(row.thread_id) || !validProjectId(row.project_id)) throw new Error("Invalid hub row identity");
            if (table === "hub_requests") {
              if (!["start", "message"].includes(String(row.kind)) || !["queued", "accepted", "started", "failed", "cancelled", "dismissed"].includes(String(row.state))) throw new Error("Invalid hub request state");
              if (row.request !== null) {
                const p = row.kind === "start" ? threadStart(JSON.parse(String(row.request))) : threadMessage(JSON.parse(String(row.request)));
                if (p.threadId !== row.thread_id || "projectId" in p && p.projectId !== row.project_id) throw new Error("Conflicting hub request identity");
              } else if (row.state === "queued") throw new Error("Missing queued request");
              if (row.requester !== null) {
                const r: unknown = JSON.parse(String(row.requester));
                if (!object(r) || !validHostId(r.hostId) || !validHostId(r.threadId) || typeof r.hostAlias !== "string") throw new Error("Invalid hub requester");
              }
            } else {
              const [r] = threadReports({ reports: [JSON.parse(String(row.report))], more: false }).reports;
              if (!r || !("outcome" in r) || r.id !== row.id || r.projectId !== row.project_id || r.threadId !== row.thread_id || !["waiting", "delivered"].includes(String(row.state))) throw new Error("Invalid hub report");
            }
          }
          // Keep existing records of removed hosts but not their stale thread listings. The registry gates delivery.
          if (install && (table !== "hub_threads" || typeof row.host_id === "string" && memberOf(registry, row.host_id))) insert.run(...columns.map(key => row[key] as string | number | null));
        }
      }
    });
  }

  /** A replaced hub may hold changes the new hub never received, which its mirrors would overwrite. */
  async backup(name: string, includeCopies = false) {
    const { catalog, projects } = this.owner.hubData, target = join(catalog.root, name);
    await mkdir(target, { recursive: true, mode: 0o700 });
    const ids = includeCopies ? (await readdir(join(catalog.root, "projects"), { withFileTypes: true })).filter(e => e.isDirectory() && validProjectId(e.name)).map(e => e.name) : projects.summaries().map(p => p.id);
    for (const id of ids) {
      for (const file of ["project.yaml", "INSTRUCTIONS.md", "memory"]) {
        await cp(join(catalog.root, "projects", id, file), join(target, id, file), { recursive: true })
          .catch(error => { if (error.code !== "ENOENT") throw error; });
      }
      const coordinator = catalog.coordinator(id);
      if (coordinator) await cp(catalog.sessionFile(coordinator.id), join(target, id, "coordinator.jsonl"));
    }
  }
  /** A machine that is not the hub can still hold rows from when it was. They must not come alive in its own network. */
  clearHub() { this.owner.hubData.database.transaction(db => { for (const table of tables) db.exec(`DELETE FROM ${table}`); }); }
  async restore(revision: string, install: boolean) {
    const { catalog, projects, database } = this.owner.hubData;
    if (!this.current || revision !== this.revision) throw new Error("Wait for a complete replica before promotion");
    const next = this.current, state: unknown = JSON.parse(await this.text(next.state));
    if (!Array.isArray(state) || state.length !== tables.length + 1 || !state.every(Array.isArray)) throw new Error("Invalid hub state");
    const schedules = state[tables.length] as unknown[];
    if (!schedules.every(scheduleRow)) throw new Error("Invalid coordinator schedules");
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
        if (install) await catalog.restoreCoordinator(item.projectId, item.coordinator, await projects.coordinatorDirectory(item.projectId), history,
          schedules.filter(({ thread }) => thread === item.coordinator));
      }
      if (install) await projects.mirror(mirror, () => undefined);
    }
    database.transaction(db => {
      for (const [i, table] of tables.entries()) {
        const columns = db.prepare(`SELECT * FROM ${table} LIMIT 0`).columns().map(c => c.name);
        const insert = db.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?").join(",")})`);
        if (install) db.exec(`DELETE FROM ${table}`);
        for (const row of state[i]) {
          if (!object(row) || columns.some(key => !(key in row))) throw new Error("Incompatible hub database");
          if (table === "hub_boards") validateBoard(row);
          if (table === "hub_deliveries") validateDelivery(row);
          if (install) insert.run(...columns.map(key => row[key] as string | number | null));
        }
      }
    });
  }
}
