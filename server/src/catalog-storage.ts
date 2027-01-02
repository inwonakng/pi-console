import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROJECT_MESSAGE, PROJECT_PENDING } from "../../pi/extensions/shared/team.mjs";
import { assistantText } from "./pi-conversation.js";
import { object } from "./pi-records.js";
import { type CommandReceipt, type StoredCommand } from "./thread-commands.js";
import { type AcceptedQueueItem } from "./thread-queue.js";
import type { ThreadFailure } from "./thread-diagnostics.js";

/** How far a thread's own conversation counts as reported. Not a time: the clock can step back. */
export type ReportPosition = {
  /** The last covered entry of the session file; null if it had none. */
  entry: { id: string; time: string } | null;
  /** The size of the file then. Another size means that there may be something new. */
  bytes: number;
};
export type CatalogThread = {
  id: string;
  piSessionId: string;
  parentThreadId?: string;
  cwd: string;
  createdAt: string;
  lastActivityAt?: string;
  name?: string;
  pinned?: true;
  archived?: boolean;
  deleted?: boolean;
  /** Eager window allocation; cleared atomically when work is accepted. */
  provisional?: true;
  projectId?: string;
  /** Changes on each move into a project. Without it, the thread ID is the membership ID. */
  membershipId?: string;
  /** Absent for threads. One live coordinator per project, on the hub. */
  role?: "coordinator";
  /** Who started a project's thread. Moving a thread between projects makes it the user's. */
  origin?: "user" | "coordinator";
  /** Absent on older records: use origin until the first change of management. */
  managed?: boolean;
  /** Last mode announced by Pi, including for a stopped source thread. */
  reviewMode?: "off" | "auto" | "required";
  threadBoard?: { revision: number; text: string; projectId?: string };
  previousSession?: string;
  previousBytes?: number;
  continuedBy?: string;
  /** Runs one check for another thread, in its own worktree. It cannot publish, integrate or ask for checks. */
  check?: true;
  /** Everything up to this point in file order predates the current project membership. */
  projectBaseline?: ReportPosition;
  lifecycleRevision?: number;
  stopReason?: "user" | "service_shutdown" | "error";
  /** Live when the service stopped and not started since. The next service reopens it. */
  reopenOnStart?: true;
  /** Stopped by thread_stop and not started since. Results of checks wait instead of starting it again. */
  stoppedByCoordinator?: true;
  /** Last failure survives reopening so diagnostics are not lost with the process. */
  lastFailure?: ThreadFailure;
  ownerEpoch?: string;
  acceptedQueue?: AcceptedQueueItem[];
};
const CATALOG_BYTES = 64 * 1024 * 1024;
const ABORT_RESERVATION = 17 * 1024 * 1024;
export function commandBytes(command: StoredCommand): number {
  // Queue submission/edit receipts preserve accepted text even if Pi's history
  // append fails after message_end. Reserve escaped text plus outcome headroom.
  if (command.receipt.operation === "prompt.submit" || command.receipt.operation === "queue.edit") {
    return 4096 + Buffer.byteLength(JSON.stringify(command.receipt.result?.queueItemText ?? ""));
  }
  // Restoration checkpoints the original bytes before touching the worktree/index.
  // Base64 of a 1-MiB file plus compact outcome fits this fixed reservation.
  if (command.receipt.operation === "workspace.review.restore") return 2 * 1024 * 1024;
  // Compact review outcomes include bounded owner references/paths, never editor text.
  if (command.receipt.operation.startsWith("workspace.review.")) return 40 * 1024;
  if (command.receipt.result?.submittedText !== undefined) return 4096 + Buffer.byteLength(JSON.stringify(command.receipt.result.submittedText));
  // Bash wire validation caps each serialized summary at 12 KiB (20/list),
  // and each log page at 100 KiB: a 16-KiB all-control-byte page can escape
  // to 96 KiB in JSON. Include both streams, summary and envelope headroom.
  if (["bash.list", "bash.join", "bash.stop"].includes(command.receipt.operation)) return 256 * 1024;
  if (command.receipt.operation === "bash.status") return 16 * 1024;
  // Other non-abort outcomes fit a fixed slot; completing cannot grow charge.
  // Abort reserves its maximum queue response until terminal.
  const largeOutcome = command.receipt.operation === "turn.abort" || command.receipt.operation === "history.navigate" || command.receipt.operation === "history.fork";
  if (command.receipt.status === "accepted" && largeOutcome) return ABORT_RESERVATION;
  return largeOutcome ? Math.max(4096, Buffer.byteLength(JSON.stringify(command))) : 4096;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Service directory must be owned by this user with mode 0700: ${path}`);
  }
  await syncDirectory(path);
  await syncDirectory(await realpath(dirname(path)));
}

export async function privateJson(path: string, limit: number): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > limit) {
      throw new Error(`Invalid private service file or size limit exceeded: ${path}`);
    }
    const bytes = await file.readFile();
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new Error(`Invalid service JSON: ${path}`); }
  } finally { await file.close(); }
}

export async function replacePrivateJson(path: string, value: unknown, limit: number): Promise<void> {
  const json = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(json) > limit) throw new Error("Notification preferences exceed the storage limit");
  await replacePrivateFile(path, json);
}

export async function replacePrivateFile(path: string, text: string, beforeRename?: () => Promise<void>): Promise<void> {
  const temporary = join(dirname(path), `.replace-${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(text); await file.sync(); }
    finally { await file.close(); }
    if (beforeRename) await beforeRename();
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    try { await unlink(temporary); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

// catalog.json is an activation guard, not a second writable catalog.
type Activation = { schemaVersion: 2; database: "catalog.sqlite"; hostId: string; phase: "initializing" | "ready" };
// Earlier versions are not migrated.
const DATABASE_VERSION = 6;

async function optionalJson(path: string): Promise<unknown | undefined> {
  try { return await privateJson(path, CATALOG_BYTES); }
  catch (error) { if (object(error) && error.code === "ENOENT") return undefined; throw error; }
}

async function activate(root: string, value: Activation): Promise<void> {
  const temporary = join(root, `activation-` + randomUUID() + `.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value) + "\n");
    await file.sync();
  } finally { await file.close(); }
  await rename(temporary, join(root, "catalog.json"));
  await syncDirectory(root);
}

async function openManagedFile(root: string, thread: CatalogThread): Promise<{ file: FileHandle; header: { piSessionId: string; cwd: string } }> {
  const file = await open(join(root, "sessions", thread.id + ".jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("Invalid managed session file ownership");
    const buffer = Buffer.alloc(65536);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const end = buffer.subarray(0, bytesRead).indexOf(10);
    if (end < 0) throw new Error("Missing or oversized managed session header");
    const header: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end)));
    if (!object(header) || header.type !== "session" || header.version !== 3 || header.id !== thread.piSessionId
      || typeof header.cwd !== "string" || !isAbsolute(header.cwd)) throw new Error("Managed thread identity does not match its catalog");
    return { file, header: { piSessionId: thread.piSessionId, cwd: header.cwd } };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function validateManagedFile(root: string, thread: CatalogThread): Promise<{ piSessionId: string; cwd: string }> {
  const { file, header } = await openManagedFile(root, thread);
  try { return header; }
  finally { await file.close(); }
}

/** Thread-wide metadata, independent of the currently selected branch. */
export async function readManagedMetadata(root: string, thread: CatalogThread): Promise<{ name?: string; lastActivityAt: string }> {
  const { file } = await openManagedFile(root, thread);
  try {
    let name: string | undefined;
    let lastActivityAt = thread.createdAt;
    for await (const line of file.readLines({ autoClose: false })) {
      let entry: unknown;
      try { entry = JSON.parse(line); }
      catch { continue; } // Pi also tolerates malformed or interrupted history lines.
      if (!object(entry)) continue;
      // The last session_info wins, including a cleared title.
      if (entry.type === "session_info") name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
      if (entry.type !== "session" && typeof entry.timestamp === "string" && Date.parse(entry.timestamp) > Date.parse(lastActivityAt)) {
        lastActivityAt = new Date(entry.timestamp).toISOString();
      }
    }
    return { name, lastActivityAt };
  } finally { await file.close(); }
}

/** The end of a thread's file. */
export async function readReportPosition(root: string, thread: CatalogThread): Promise<ReportPosition> {
  const { file } = await openManagedFile(root, thread);
  try {
    const { size: bytes } = await file.stat();
    let entry: ReportPosition["entry"] = null;
    for await (const line of file.readLines({ autoClose: false })) {
      let value: unknown;
      try { value = JSON.parse(line); }
      catch { continue; }
      if (object(value) && value.type !== "session" && typeof value.id === "string") entry = { id: value.id, time: String(value.timestamp) };
    }
    return { entry, bytes };
  } finally { await file.close(); }
}

/** Only plain dialogue in a predecessor, bounded to the session at handoff. */
export async function searchSession(root: string, thread: CatalogThread, end: number, query: string): Promise<string[]> {
  const { file } = await openManagedFile(root, thread);
  const matches: string[] = [];
  try {
    for await (const line of file.readLines({ autoClose: false, end: end - 1 })) {
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!object(entry) || entry.type !== "message" || !object(entry.message)) continue;
      const { role, content } = entry.message;
      if (role !== "user" && role !== "assistant") continue;
      const value = typeof content === "string" ? content : assistantText(content);
      const at = value.toLowerCase().indexOf(query.toLowerCase());
      if (at < 0) continue;
      matches.push(role + ": " + value.slice(Math.max(at - 300, 0), at + 700));
      if (matches.length > 10) matches.shift();
    }
    return matches;
  } finally { await file.close(); }
}

type HistoryReply = { text: string; finished: boolean };

/** Find held IDs and the latest reply since joining. For restart recovery, also recover the reply to the last
 * specified delivery. Stop at user messages and independent wakes. Without live attribution we cannot
 * tell whether a subagent notice was part of the coordinator's work. */
export async function readProjectMessages(root: string, thread: CatalogThread, recover: readonly string[] = []): Promise<{ held: Set<string>; reply?: HistoryReply; latest?: string }> {
  const { file } = await openManagedFile(root, thread);
  try {
    const held = new Set<string>();
    const recoverIds = new Set(recover);
    const recovering = new Map<string, HistoryReply | undefined>();
    const cutoff = thread.projectBaseline?.entry;
    let pastCutoff = !cutoff, reply: HistoryReply | undefined, latest: string | undefined;
    for await (const line of file.readLines({ autoClose: false })) {
      let entry: unknown;
      try { entry = JSON.parse(line); }
      catch { continue; }
      if (!object(entry)) continue;
      const message = entry.type === "message" && object(entry.message) ? entry.message : undefined;
      if (pastCutoff && message?.role === "assistant") latest = assistantText(message.content) || latest;
      // If history was deleted and the anchor is missing, there is no safe latest reply to export.
      if (cutoff && entry.id === cutoff.id && entry.timestamp === cutoff.time) pastCutoff = true;
      if (entry.type === "custom_message" && entry.customType === PROJECT_PENDING && object(entry.details) && typeof entry.details.id === "string") {
        held.add(entry.details.id);
      }
      if (entry.type === "custom_message" && entry.customType === PROJECT_MESSAGE && object(entry.details) && typeof entry.details.id === "string") {
        held.add(entry.details.id);
        if (recoverIds.has(entry.details.id) && typeof entry.id === "string") {
          recovering.clear();
          recovering.set(entry.id, undefined);
          reply = undefined;
        }
      } else if (typeof entry.id === "string" && typeof entry.parentId === "string" && recovering.has(entry.parentId) && message?.role !== "user"
        && !(entry.type === "custom_message" && (entry.customType === "spawn_event" || entry.customType === "schedule_wake"))) {
        // Follow descendants of a known delivery only; a sibling branch or another project message may have its own reply.
        const previous = recovering.get(entry.parentId);
        const next = message?.role === "assistant" ? { text: assistantText(message.content) || previous?.text || "", finished: message.stopReason === "stop" }
          : message && previous ? { ...previous, finished: false } : previous;
        recovering.set(entry.id, next);
        if (message) reply = next;
      }
    }
    return { held, reply, latest };
  } finally { await file.close(); }
}

export function insertThread(db: DatabaseSync, thread: CatalogThread): void {
  const { acceptedQueue: _, ...metadata } = thread;
  db.prepare("INSERT INTO threads(id, pi_id, owner_epoch, metadata) VALUES(?,?,?,?)")
    .run(thread.id, thread.piSessionId, thread.ownerEpoch ?? null, JSON.stringify(metadata));
  insertQueue(db, thread.id, thread.acceptedQueue ?? []);
}

export function insertQueue(db: DatabaseSync, threadId: string, items: AcceptedQueueItem[]): void {
  const statement = db.prepare("INSERT INTO queue(thread_id, id, position, charge, item) VALUES(?,?,?,?,?)");
  items.forEach((item, position) => statement.run(threadId, item.id, position,
    Buffer.byteLength(JSON.stringify(item.text)) + 4096, JSON.stringify(item)));
}

export function insertCommand(db: DatabaseSync, command: StoredCommand): void {
  const { receipt } = command;
  const { metadata, recovery } = splitReceipt(receipt);
  const result = db.prepare("INSERT INTO commands(epoch, id, thread_id, fingerprint, status, operation, reserved_bytes, receipt) VALUES(?,?,?,?,?,?,?,?)")
    .run(receipt.serviceEpoch, receipt.id, receipt.threadId, command.fingerprint, receipt.status, receipt.operation, commandBytes(command), JSON.stringify(metadata));
  if (recovery) db.prepare("INSERT INTO recovery(command_seq, payload) VALUES(?,?)").run(result.lastInsertRowid, JSON.stringify(recovery));
}

export function splitReceipt(receipt: CommandReceipt): { metadata: CommandReceipt; recovery?: Pick<NonNullable<CommandReceipt["result"]>, "queueItemText" | "submittedText" | "editorText" | "cleared" | "reviewRecovery"> } {
  const metadata = structuredClone(receipt);
  if (!metadata.result) return { metadata };
  const { queueItemText, submittedText, editorText, cleared, reviewRecovery, ...compact } = metadata.result;
  metadata.result = compact;
  return { metadata, recovery: queueItemText !== undefined || submittedText !== undefined || editorText !== undefined || cleared !== undefined || reviewRecovery !== undefined ? { queueItemText, submittedText, editorText, cleared, reviewRecovery } : undefined };
}

function validActivation(value: unknown): value is Activation {
  return object(value) && value.schemaVersion === 2 && value.database === "catalog.sqlite"
    && typeof value.hostId === "string" && uuid.test(value.hostId) && ["initializing", "ready"].includes(String(value.phase));
}

async function inspectDatabase(path: string): Promise<DatabaseSync> {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      const stat = await lstat(path + suffix);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("Invalid private SQLite file: " + path + suffix);
    } catch (error) { if (!object(error) || error.code !== "ENOENT") throw error; }
  }
  return new DatabaseSync(path, { readOnly: true });
}

/** Read-only discovery, including when owner.lock was removed. Never adopts or migrates data. */
export async function catalogOwnerEpochs(root: string): Promise<string[]> {
  const path = join(root, "catalog.sqlite");
  const value = await optionalJson(join(root, "catalog.json"));
  if (value === undefined) {
    try { await lstat(path); throw new Error("SQLite exists without an activation guard; offline inspection required"); }
    catch (error) { if (!object(error) || error.code !== "ENOENT") throw error; }
    return [];
  }
  if (!validActivation(value)) throw new Error("Unsupported service catalog activation schema or identity; leaving data unchanged");
  try { await lstat(path); }
  catch (error) {
    if (!object(error) || error.code !== "ENOENT") throw error;
    if (value.phase === "initializing") return []; // openStorage can finish interrupted initialization.
    throw new Error("Authoritative SQLite database missing; refusing to replace it");
  }
  const inspection = await inspectDatabase(path);
  try {
    const version = Number(inspection.prepare("PRAGMA user_version").get()!.user_version);
    if (version === 0 && value.phase === "initializing" && Number(inspection.prepare("SELECT count(*) AS n FROM sqlite_master").get()!.n) === 0) return [];
    if (version !== DATABASE_VERSION) throw new Error("Unsupported SQLite catalog schema; leaving data unchanged");
    const profile = inspection.prepare("SELECT host_id FROM profile WHERE singleton=1").get();
    if (profile?.host_id !== value.hostId) throw new Error("SQLite profile identity mismatch");
    return inspection.prepare("SELECT DISTINCT owner_epoch FROM threads WHERE owner_epoch IS NOT NULL").all().map((row) => String(row.owner_epoch));
  } finally { inspection.close(); }
}

/** Exclusive initialization only. Callers retain the claim on any mutation failure. */
export async function openStorage(root: string, mutating: () => void, recoveryEpochs?: readonly string[]): Promise<{ db: DatabaseSync; hostId: string }> {
  const path = join(root, "catalog.sqlite");
  const value = await optionalJson(join(root, "catalog.json"));
  let activation: Activation;
  let databaseExists = false;
  try { await lstat(path); databaseExists = true; }
  catch (error) { if (!object(error) || error.code !== "ENOENT") throw error; }
  if (value === undefined) {
    if (databaseExists) throw new Error("SQLite exists without an activation guard; offline inspection required");
    activation = { schemaVersion: 2, database: "catalog.sqlite", hostId: randomUUID(), phase: "initializing" };
    mutating();
    await activate(root, activation);
  } else {
    if (!validActivation(value)) {
      throw new Error("Unsupported service catalog activation schema or identity; leaving data unchanged");
    }
    activation = value as Activation;
    if (activation.phase === "ready" && !databaseExists) throw new Error("Authoritative SQLite database missing; refusing to replace it");
  }
  if (!databaseExists) {
    mutating();
    const file = await open(path, "wx", 0o600);
    try { await file.sync(); } finally { await file.close(); }
    await syncDirectory(root);
  }
  // Refuse links/foreign or public files before SQLite can follow them. Sidecars
  // inherit the database's 0600 mode; the containing profile is also 0700.
  // Inspect the version before writable opening / journal PRAGMAs. Empty v0 is
  // permitted only while initializing; a newer schema is never downgraded.
  const inspection = await inspectDatabase(path);
  let version: number;
  try {
    version = Number(inspection.prepare("PRAGMA user_version").get()!.user_version);
    if (version !== DATABASE_VERSION && !(version === 0 && activation.phase === "initializing"
      && Number(inspection.prepare("SELECT count(*) AS n FROM sqlite_master").get()!.n) === 0)) throw new Error("Unsupported SQLite catalog schema; leaving data unchanged");
    if (version !== 0) {
      const meta = inspection.prepare("SELECT host_id FROM profile WHERE singleton=1").get();
      if (meta?.host_id !== activation.hostId) throw new Error("SQLite profile identity mismatch");
      const owned = inspection.prepare("SELECT owner_epoch FROM threads WHERE owner_epoch IS NOT NULL").all();
      if (owned.some((row) => !recoveryEpochs?.includes(String(row.owner_epoch)))) throw new Error("The last server didn't shut down cleanly and needs recovery");
    }
  } finally { inspection.close(); }
  mutating();
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON; PRAGMA wal_autocheckpoint=0; PRAGMA journal_size_limit=0; PRAGMA cache_size=-4096;");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal"
      || db.prepare("PRAGMA synchronous").get()?.synchronous !== 2
      || db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1
      || db.prepare("PRAGMA fullfsync").get()?.fullfsync !== 1
      || db.prepare("PRAGMA checkpoint_fullfsync").get()?.checkpoint_fullfsync !== 1
      || db.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint !== 0) throw new Error("Required SQLite durability settings unavailable");
    if (version === 0) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE profile(singleton INTEGER PRIMARY KEY CHECK(singleton=1), host_id TEXT NOT NULL);
        CREATE TABLE threads(id TEXT PRIMARY KEY, pi_id TEXT NOT NULL UNIQUE, owner_epoch TEXT, metadata TEXT NOT NULL);
        CREATE TABLE queue(thread_id TEXT NOT NULL REFERENCES threads(id), id TEXT NOT NULL, position INTEGER NOT NULL, charge INTEGER NOT NULL, item TEXT NOT NULL, PRIMARY KEY(thread_id,id), UNIQUE(thread_id,position));
        CREATE TABLE commands(seq INTEGER PRIMARY KEY, epoch TEXT NOT NULL, id TEXT NOT NULL, thread_id TEXT REFERENCES threads(id), fingerprint TEXT NOT NULL, status TEXT NOT NULL, operation TEXT NOT NULL, reserved_bytes INTEGER NOT NULL, receipt TEXT NOT NULL, UNIQUE(epoch,id));
        CREATE INDEX commands_recent ON commands(thread_id,seq DESC);
        CREATE INDEX commands_pending ON commands(status) WHERE status='accepted';
        CREATE TABLE recovery(command_seq INTEGER PRIMARY KEY REFERENCES commands(seq), payload TEXT NOT NULL);
        PRAGMA user_version=${DATABASE_VERSION};`);
      db.prepare("INSERT INTO profile VALUES(1,?)").run(activation.hostId);
      db.exec("COMMIT");
    }
    if (activation.phase !== "ready") await activate(root, { ...activation, phase: "ready" });
    await syncDirectory(root);
    return { db, hostId: activation.hostId };
  } catch (error) { db.close(); throw error; }
}
