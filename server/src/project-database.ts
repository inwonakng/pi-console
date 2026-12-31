import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { object } from "./pi-records.js";
import { CommandError } from "./thread-commands.js";

const VERSION = 6;

export const fingerprint = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const changed = (result: { changes: number | bigint }): boolean => Number(result.changes) > 0;

/** projects.sqlite. Separate from the thread catalog, whose storage errors stop every thread:
 * a failure here only refuses the project operation. */
export class ProjectDatabase {
  private constructor(private readonly db: DatabaseSync | undefined, private readonly problem?: string) {}

  static async open(serviceRoot: string): Promise<ProjectDatabase> {
    let db: DatabaseSync | undefined;
    try {
      const directory = join(serviceRoot, "projects"), path = join(directory, "projects.sqlite");
      // As in ProjectStore, a hand-made directory may have any mode: the service root keeps others out.
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const parent = await lstat(directory);
      if (!parent.isDirectory() || parent.uid !== process.getuid?.()) throw new Error("projects/ must be a directory owned by this user, not a link");
      try {
        const file = await open(path, "wx", 0o600);
        await file.close();
      } catch (error) { if (!object(error) || error.code !== "EEXIST") throw error; }
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("projects.sqlite must be a regular file owned by this user");
      await chmod(path, 0o600);
      db = new DatabaseSync(path);
      db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;");
      const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
      if (version > VERSION) throw new Error("projects.sqlite was written by a newer version");
      if (version < VERSION) {
        db.exec(`BEGIN IMMEDIATE;
          ${version < 1 ? `CREATE TABLE deliveries(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, thread_id TEXT NOT NULL,
            fingerprint TEXT NOT NULL, state TEXT NOT NULL, request TEXT, error TEXT);
          CREATE INDEX deliveries_state ON deliveries(state, thread_id);
          CREATE TABLE reports(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, report TEXT NOT NULL);` : ""}
          ${version < 2 ? `CREATE TABLE hub_requests(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, thread_id TEXT NOT NULL,
            project_id TEXT NOT NULL, host_id TEXT NOT NULL, host_alias TEXT NOT NULL, name TEXT, fingerprint TEXT NOT NULL,
            state TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, request TEXT, error TEXT);
          CREATE INDEX hub_requests_state ON hub_requests(state, host_id);
          CREATE INDEX hub_requests_thread ON hub_requests(thread_id);
          CREATE TABLE hub_reports(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, host_id TEXT NOT NULL, host_alias TEXT NOT NULL,
            project_id TEXT NOT NULL, thread_id TEXT NOT NULL, state TEXT NOT NULL, acknowledged INTEGER NOT NULL, report TEXT NOT NULL);
          CREATE INDEX hub_reports_state ON hub_reports(state);
          CREATE INDEX hub_reports_thread ON hub_reports(thread_id);
          CREATE TABLE hub_threads(host_id TEXT PRIMARY KEY, threads TEXT NOT NULL);` : ""}
          ${version < 3 ? `CREATE TABLE report_positions(thread_id TEXT PRIMARY KEY, entry_id TEXT, entry_time TEXT, bytes INTEGER NOT NULL);
          CREATE TABLE report_start(time TEXT NOT NULL);
          INSERT INTO report_start VALUES(strftime('%Y-%m-%dT%H:%M:%fZ','now'));` : ""}
          ${version < 4 ? `ALTER TABLE hub_requests ADD COLUMN requester TEXT;` : ""}
          ${version < 5 ? `CREATE TABLE hub_boards(project_id TEXT PRIMARY KEY, topics TEXT NOT NULL DEFAULT '[]', posts TEXT NOT NULL DEFAULT '[]');` : ""}
          CREATE TABLE hub_deliveries(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, state TEXT NOT NULL, delivery TEXT NOT NULL);
          PRAGMA user_version=${VERSION}; COMMIT;`);
      }
      // Independent outbox; older services ignore it without changing the report schema.
      db.exec(`CREATE TABLE IF NOT EXISTS hub_pending_requests (id TEXT PRIMARY KEY, host_id TEXT NOT NULL,
        project_id TEXT NOT NULL, request TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS hub_pending_requests_host ON hub_pending_requests(host_id);`);
      if (db.prepare("PRAGMA quick_check(1)").get()!.quick_check !== "ok") throw new Error("projects.sqlite is damaged");
      return new ProjectDatabase(db);
    } catch (error) {
      try { db?.close(); } catch { /* The original problem is reported. */ }
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ type: "project_storage_error", message }));
      return new ProjectDatabase(undefined, message);
    }
  }

  close(): void {
    try { this.db?.close(); }
    catch (error) { console.error(JSON.stringify({ type: "project_storage_error", message: String(error) })); }
  }

  transaction<T>(update: (db: DatabaseSync) => T): T {
    return this.use((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = update(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  use<T>(run: (db: DatabaseSync) => T): T {
    if (!this.db) throw new CommandError("storage_pressure", `Project storage is unavailable: ${this.problem}`);
    try { return run(this.db); }
    catch (error) {
      if (error instanceof CommandError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ type: "project_storage_error", message }));
      throw new CommandError("storage_pressure", `Project storage failed: ${message}`);
    }
  }
}
