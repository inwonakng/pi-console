import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { HostOrganization, HostReceipt } from "./host-commands.js";
import { lstat, open, readFile, realpath, rm, statfs, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, basename, dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import { type DatabaseSync, type SQLInputValue } from "node:sqlite";
import { object } from "./pi-records.js";
import { beginEpoch, ownerLease, sealEpoch, inspectEpoch, unreconciledEpochs } from "../../pi/scripts/managed-process.mjs";
import { forcedRestart, recoverySteps, serviceInstallation } from "./service-paths.js";
import { CommandError, serverRestarted, type CommandReceipt, type StoredCommand } from "./thread-commands.js";
import { validQueueItem, type AcceptedQueueItem } from "./thread-queue.js";
import { validEffectiveTitle } from "./thread-rename.js";
import { catalogOwnerEpochs, commandBytes, insertCommand, insertQueue, insertThread, openStorage, privateDirectory, privateJson,
  readManagedMetadata, searchSession, readProjectMessages, readReportPosition, replacePrivateFile, splitReceipt, syncDirectory, validateManagedFile, type CatalogThread } from "./catalog-storage.js";
import { Schedules, type ScheduleRow } from "./schedules.js";
export type { CatalogThread } from "./catalog-storage.js";

export type CatalogSummary = Pick<CatalogThread, "id" | "parentThreadId" | "cwd" | "name" | "stopReason" | "lastFailure" | "createdAt" | "pinned" | "archived" | "projectId" | "membershipId" | "role" | "origin" | "managed" | "check" | "reviewMode" | "previousSession" | "continuedBy">;

const MiB = 1024 * 1024;
// Free-space admission policy, not a guarantee against other writers or disk loss.
const ORDINARY_HEADROOM = 64 * MiB;
const CONTROL_HEADROOM = 16 * MiB;
const essential = new Set<CommandReceipt["operation"]>(["control.acquire", "control.takeover", "control.release",
  "interaction.respond", "interaction.cancel", "turn.abort", "side.abort", "spawn.stop", "bash.stop", "bash.cancel-wait", "thread.kill", "queue.remove", "queue.release"]);

/** One private profile owner. History stays indexed on disk, never in a ledger cache. */
export class ThreadCatalog {
  private writing: Promise<void> = Promise.resolve();
  private closing?: Promise<void>;
  private released = false;
  private failure?: Error;
  private resolveFailure!: (error: Error) => void;
  /** Resolves once, after the synchronous fence; observers run outside transactions. */
  readonly whenFailed = new Promise<Error>((resolve) => { this.resolveFailure = resolve; });
  private commits = 0;
  private checkpointBytes = 0;
  private transactionBytes = 0;

  private constructor(readonly root: string, readonly hostId: string,
    readonly epoch: string, private readonly db: DatabaseSync, private readonly lock: FileHandle,
    private readonly lifetime: { close(): void }) { this.schedules = new Schedules(db); }

  readonly schedules: Schedules;

  get processRegistry(): string { return join(this.root, "processes.sqlite"); }

  static async open(options: { root: string; appRoot: string; systemdUnit?: string }): Promise<ThreadCatalog> {
    if (!isAbsolute(options.root) || !isAbsolute(options.appRoot)) throw new Error("Service roots must be absolute host paths");
    await privateDirectory(options.root);
    const root = await realpath(options.root);
    const lockPath = join(root, "owner.lock");
    const lifetime = ownerLease(root);
    let lock: FileHandle;
    try {
      const owned = [...new Set([...await catalogOwnerEpochs(root), ...unreconciledEpochs(join(root, "processes.sqlite"))])];
      if (owned.length) throw new Error(`The last server didn't shut down cleanly.\n${recoverySteps(root)}`);
      lock = await open(lockPath, "wx", 0o600);
    }
    catch (error) {
      lifetime.close();
      if (object(error) && error.code === "EEXIST") {
        throw new Error(`The last server didn't shut down cleanly.\n${recoverySteps(root)}`);
      }
      throw error;
    }
    const epoch = randomUUID();
    let retainClaim = false;
    let catalog: ThreadCatalog | undefined;
    try {
      const claim = JSON.stringify({ schemaVersion: 3, epoch, appRoot: await realpath(options.appRoot), systemdUnit: options.systemdUnit }) + "\n";
      await lock.writeFile(claim);
      await lock.sync();
      await syncDirectory(root);
      beginEpoch(join(root, "processes.sqlite"), epoch, { claim, owner: (await serviceInstallation(options.appRoot)).owner });
      await privateDirectory(join(root, "sessions"));
      await privateDirectory(join(root, "workspaces"));
      const { db, hostId } = await openStorage(root, () => { retainClaim = true; });
      catalog = new ThreadCatalog(root, hostId, epoch, db, lock, lifetime);
      await catalog.recover();
      await catalog.backfillMetadata();
      return catalog;
    } catch (error) {
      catalog?.db.close();
      lifetime.close();
      if (retainClaim) {
        await lock.close();
        throw new Error(`Couldn't finish opening the thread database.\n${recoverySteps(root)}`, { cause: error });
      }
      let cleanupError: unknown;
      try {
        const owned = await lock.stat();
        const current = await lstat(lockPath);
        const claim = await privateJson(lockPath, 16384);
        if (owned.dev !== current.dev || owned.ino !== current.ino || !object(claim) || claim.epoch !== epoch) throw new Error("Service lock changed during initialization");
        await unlink(lockPath);
        await syncDirectory(root);
      } catch (failure) { cleanupError = failure; }
      finally { await lock.close(); }
      if (cleanupError) throw new AggregateError([error, cleanupError], `Couldn't open the thread database or release the server lock.\n${recoverySteps(root)}`, { cause: error });
      throw error;
    }
  }

  /** Execution authority, not a diagnostic-read gate. Never clears after an I/O recovery. */
  assertExecutionAllowed(): void {
    if (this.failure) throw this.failure;
    if (this.closing || this.released) throw new Error("Service catalog is closing or closed");
  }

  list(): CatalogThread[] { return this.listThreads(true); }

  listSummaries(): CatalogSummary[] {
    return this.listThreads(false).map(({ id, parentThreadId, cwd, name, stopReason, lastFailure, createdAt, pinned, archived, projectId, membershipId, role, origin, managed, check, reviewMode, previousSession, continuedBy }) =>
      ({ id, parentThreadId, cwd, name, stopReason, lastFailure, createdAt, pinned, archived, projectId, membershipId, role, origin, check, reviewMode,
        managed: managed ?? origin === "coordinator", previousSession, continuedBy }));
  }

  private listThreads(loadQueue: boolean): CatalogThread[] {
    return this.read(() => this.db.prepare("SELECT metadata FROM threads ORDER BY rowid DESC").all()
      .map((row) => {
        const thread = JSON.parse(String(row.metadata)) as CatalogThread;
        return loadQueue ? this.withQueue(thread) : thread;
      }).filter(thread => !thread.deleted && !this.handoffs.has(thread.id))
      .sort((left, right) => Date.parse(right.lastActivityAt ?? right.createdAt) - Date.parse(left.lastActivityAt ?? left.createdAt)));
  }

  get(id: string): CatalogThread {
    return this.withQueue(this.getMetadata(id));
  }

  getMetadata(id: string): Omit<CatalogThread, "acceptedQueue"> {
    if (this.handoffs.has(id)) throw new CommandError("thread_busy", "Workspace handoff in progress");
    const thread = this.findMetadata(id);
    if (!thread) throw new Error("Unknown service thread");
    return thread;
  }

  private findMetadata(id: string): Omit<CatalogThread, "acceptedQueue"> | undefined {
    return this.read(() => {
      const row = this.db.prepare("SELECT metadata FROM threads WHERE id=?").get(id);
      return row ? JSON.parse(String(row.metadata)) as Omit<CatalogThread, "acceptedQueue"> : undefined;
    });
  }

  /** Undefined for an ID this host never registered. */
  find(id: string): CatalogThread | undefined { return this.findMetadata(id); }

  projectMessages(id: string, recover?: readonly string[]): ReturnType<typeof readProjectMessages> { return readProjectMessages(this.root, this.getMetadata(id), recover); }

  reportPosition(thread: CatalogThread): ReturnType<typeof readReportPosition> { return readReportPosition(this.root, thread); }

  private withQueue(thread: CatalogThread): CatalogThread {
    thread.acceptedQueue = this.queue(thread.id);
    return thread;
  }

  sessionFile(id: string): string {
    return this.read(() => {
      if (!this.db.prepare("SELECT 1 FROM threads WHERE id=?").get(id)) throw new Error("Unknown service thread");
      return join(this.root, "sessions", `${id}.jsonl`);
    });
  }

  hostRecord(epoch: string, id: string): { fingerprint: string; receipt: HostReceipt } | undefined {
    return this.read(() => {
      const row = this.db.prepare("SELECT fingerprint, receipt FROM commands WHERE epoch=? AND id=?").get(epoch, id);
      return row ? { fingerprint: String(row.fingerprint), receipt: JSON.parse(String(row.receipt)) as HostReceipt } : undefined;
    });
  }

  /** Host receipts use the existing nullable thread FK. Allocation and receipt
   * publication commit together; a lost create ack cannot allocate twice. */
  private insertHost(fingerprint: string, receipt: HostReceipt): void {
    this.db.prepare("INSERT INTO commands(epoch,id,thread_id,fingerprint,status,operation,reserved_bytes,receipt) VALUES(?,?,NULL,?,?,?,?,?)")
      .run(receipt.serviceEpoch, receipt.id, fingerprint, receipt.status, receipt.operation, 4096, JSON.stringify(receipt));
    this.transactionBytes += 4096;
  }

  async reserveHost(fingerprint: string, receipt: HostReceipt, admission?: () => void): Promise<void> {
    await this.serial(async () => {
      await this.storageCapacity(4096, false);
      this.transaction(() => { admission?.(); this.insertHost(fingerprint, receipt); });
    });
  }

  async finishHost(receipt: HostReceipt, saved?: { threadId: string; archived?: boolean; deleted?: true }): Promise<void> {
    await this.change(() => {
      if (saved) {
        const thread = this.get(saved.threadId);
        if (thread.ownerEpoch) throw new Error("Saved thread became owned before completion");
        if (saved.archived !== undefined) thread.archived = saved.archived;
        if (saved.deleted) thread.deleted = true;
        if (saved.archived || saved.deleted) this.schedules.pauseThread(thread.id, saved.deleted);
        thread.lifecycleRevision = (thread.lifecycleRevision ?? 0) + 1;
        this.updateThread(thread);
      }
      const changed = this.db.prepare("UPDATE commands SET status=?, receipt=? WHERE epoch=? AND id=? AND status='accepted'")
        .run(receipt.status, JSON.stringify(receipt), receipt.serviceEpoch, receipt.id);
      if (changed.changes !== 1) throw new Error("Host receipt is not pending");
      this.transactionBytes += 4096;
    });
  }

  async searchPrevious(id: string, query: unknown, depth: unknown): Promise<string[]> {
    if (typeof query !== "string" || !query || query.length > 256 || typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 1 || depth > 100) {
      throw new CommandError("invalid_command", "Provide search terms and a previous session number (1-100)");
    }
    const current = this.getMetadata(id);
    let cursor = current;
    for (let i = 1; i <= depth; i++) {
      const previous = cursor.previousSession && this.find(cursor.previousSession);
      if (!previous || previous.deleted || previous.projectId !== current.projectId || previous.continuedBy !== cursor.id || !cursor.previousBytes) {
        throw new CommandError("thread_unavailable", "No accessible earlier session at this depth");
      }
      if (i === depth) return searchSession(this.root, previous, cursor.previousBytes, query);
      cursor = previous;
    }
    return [];
  }

  /** One editable Markdown document per thread. Browser, editor and model all compare revisions. */
  async threadBoard(id: string, input: Record<string, unknown>, admission: () => void): Promise<{ revision: number; text: string }> {
    const current = () => {
      admission();
      const thread = this.find(id);
      if (!thread || thread.deleted || thread.parentThreadId || thread.role || thread.check) {
        throw new CommandError("thread_unavailable", "Only ordinary threads have a thread board");
      }
      return thread;
    };
    const { text, revision } = input;
    if (text === undefined) {
      const board = current().threadBoard;
      return { revision: board?.revision ?? 0, text: board?.text ?? "" };
    }
    if (typeof text !== "string" || text.includes("\0") || Buffer.byteLength(text) > 32 * 1024 || typeof revision !== "number") {
      throw new CommandError("invalid_command", "Expected Markdown up to 32 KiB and the current revision");
    }
    await this.change(() => {
      const thread = current();
      if ((thread.threadBoard?.revision ?? 0) !== revision || thread.continuedBy) {
        throw new CommandError("resource_conflict", "The board changed. Keep your edits and reopen the latest board before saving.");
      }
      thread.threadBoard = { revision: revision + 1, text, projectId: thread.projectId };
      delete thread.provisional;
      this.updateThread(thread);
    });
    return { revision: revision + 1, text };
  }

  async organize(command: HostOrganization, admission: () => void, assertIdle: () => void): Promise<void> {
    await this.serial(async () => {
      await this.storageCapacity(4096, false);
      const thread = this.findMetadata(command.threadId);
      if (!thread || thread.deleted) throw new CommandError("thread_unavailable", "Unknown or deleted service thread");
      if (thread.parentThreadId) throw new CommandError("invalid_command", "Subagents belong to their parent thread");
      const projectId = command.action === "project" ? command.projectId ?? undefined : thread.projectId;
      const moving = thread.projectId !== projectId;
      if (moving) {
        if (thread.role) throw new CommandError("invalid_command", "A coordinator belongs to its project");
        if (thread.check) throw new CommandError("invalid_command", "A check belongs to the project of the thread that asked for it");
        assertIdle();
      }
      const joining = moving && projectId !== undefined;
      const history = joining ? this.sessionFile(thread.id) : undefined;
      const fileStats = () => statSync(history!, { bigint: true, throwIfNoEntry: false });
      const before = history ? fileStats() : undefined;
      if (history && !before) throw new CommandError("thread_unavailable", "The thread's history file is missing");
      const baseline = history ? await this.reportPosition(thread) : undefined;
      this.transaction(() => {
        admission();
        if (moving) {
          assertIdle();
          this.schedules.pauseThread(thread.id, false, "Project changed");
          if (before) {
            const now = fileStats();
            if (!now || now.ino !== before.ino || now.dev !== before.dev || now.size !== before.size || now.mtimeNs !== before.mtimeNs) {
              throw new CommandError("thread_busy", "Thread history changed while preparing the move; retry when idle");
            }
          }
          delete thread.managed;
          delete thread.previousBytes;
          if (thread.threadBoard) delete thread.threadBoard.projectId;
          if (!projectId) { delete thread.projectId; delete thread.membershipId; delete thread.origin; delete thread.projectBaseline; }
          else Object.assign(thread, { projectId, membershipId: randomUUID(), origin: "user", projectBaseline: baseline });
        } else if (command.action === "manage") {
          if (thread.check || thread.role || thread.archived || thread.continuedBy || thread.projectId !== command.projectId
            || (thread.membershipId ?? thread.id) !== command.membershipId || (thread.managed ?? thread.origin === "coordinator") === command.managed) {
            throw new CommandError("resource_conflict", "Thread or management changed. Refresh the thread and try again.");
          }
          if (command.managed) assertIdle();
          thread.managed = command.managed;
          // Never deliver an earlier assignment after take-over, even if the user reassigns it later.
          thread.membershipId = randomUUID();
          delete thread.stoppedByCoordinator;
        } else if (command.action === "pin") {
          if ((thread.pinned === true) === command.pinned) return;
          if (command.pinned) thread.pinned = true;
          else delete thread.pinned;
        } else return;
        this.updateThread(thread);
      });
    });
  }

  /** The threads of all projects on this host, without archived ones. */
  projectThreads(): CatalogThread[] {
    return this.listThreads(false).filter(({ projectId, role, parentThreadId, archived }) => projectId && !role && !parentThreadId && !archived);
  }

  /** The projects belong to a network this machine left. Coordinators stay with their inactive copies. */
  async leaveProjects(left: (projectId: string) => boolean = () => true): Promise<void> {
    await this.change(() => {
      for (const { id, projectId, role } of this.listThreads(false)) {
        if (!projectId || role || !left(projectId)) continue;
        const thread = this.get(id);
        delete thread.managed;
        delete thread.previousBytes;
        if (thread.threadBoard) delete thread.threadBoard.projectId;
        delete thread.projectId; delete thread.membershipId; delete thread.origin; delete thread.projectBaseline;
        this.updateThread(thread);
      }
    });
  }

  /** A project's coordinator, including a stopped or archived one. */
  coordinator(projectId: string): CatalogThread | undefined {
    return this.listThreads(false).find((thread) => thread.role === "coordinator" && thread.projectId === projectId);
  }

  /** Its result is stored and its worktree is gone, so nobody has to confirm this. */
  async archiveCheck(id: string): Promise<void> {
    await this.change(() => {
      const thread = this.get(id);
      if (!thread.check || thread.ownerEpoch) throw new Error("Only a stopped check is archived without a request");
      thread.archived = true;
      thread.lifecycleRevision = (thread.lifecycleRevision ?? 0) + 1;
      this.updateThread(thread);
    });
  }

  /** Opening a project is an explicit request for its coordinator, so it needs no archive receipt. */
  async unarchiveCoordinator(id: string, admission: () => void): Promise<void> {
    await this.change(() => {
      admission();
      const thread = this.get(id);
      if (thread.role !== "coordinator") throw new Error("Only a coordinator is unarchived on open");
      thread.archived = false;
      thread.lifecycleRevision = (thread.lifecycleRevision ?? 0) + 1;
      this.updateThread(thread);
    });
  }

  async create(cwd: string, host?: { fingerprint: string; receipt: HostReceipt; provisional?: true }, admission?: () => void,
    fields?: Pick<CatalogThread, "parentThreadId" | "name" | "projectId" | "role" | "origin" | "check"> & { id?: string }): Promise<CatalogThread> {
    if (!isAbsolute(cwd)) throw new Error("Thread cwd must be an absolute host directory");
    return this.serial(async () => {
      await this.storageCapacity(4096, false);
      const directory = await realpath(cwd);
      if (!(await lstat(directory)).isDirectory()) throw new Error("Thread cwd must be a host directory");
      const id = fields?.id ?? randomUUID();
      if (fields?.id && this.findMetadata(id)) throw new Error("Subagent thread already registered");
      const thread: CatalogThread = { ...fields, id, piSessionId: id, cwd: directory, createdAt: new Date().toISOString(),
        ...(host?.provisional ? { provisional: true } : {}) };
      const path = join(this.root, "sessions", `${id}.jsonl`);
      // A thread start is retried with its ID, and an interrupted attempt can leave its header behind.
      if (fields?.origin === "coordinator") await rm(path, { force: true });
      // So is the first thread of a user's checkout. Only a header is replaced, never a history.
      else if (fields?.origin === "user" && fields.id) {
        const left = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
        if (left !== undefined && /^[^\n]*\n?$/.test(left)) await rm(path);
      }
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ type: "session", version: 3, id, timestamp: thread.createdAt, cwd: directory }) + "\n");
        // Pi reads a thread's name from its history. Subagents are named by their parent thread instead.
        if (thread.name && !thread.parentThreadId) {
          await file.writeFile(JSON.stringify({ type: "session_info", id: randomUUID().slice(0, 8), parentId: null, timestamp: thread.createdAt, name: thread.name }) + "\n");
        }
        await file.sync();
      } finally { await file.close(); }
      await syncDirectory(join(this.root, "sessions"));
      // Failed registration can leave an unregistered empty file; only a retry with the same ID replaces it.
      return this.transaction(() => {
        admission?.();
        insertThread(this.db, thread);
        if (host) this.insertHost(host.fingerprint, { ...host.receipt, status: "completed", result: { threadId: id } });
        return thread;
      });
    });
  }

  async checkRestoreCoordinator(projectId: string, id: string, history: string): Promise<void> {
    const old = this.findMetadata(id), end = history.indexOf("\n");
    if (old && (old.role !== "coordinator" || old.projectId !== projectId || old.deleted || old.ownerEpoch || this.queue(id).length)) throw new Error("Conflicting coordinator on destination");
    const header = JSON.parse(history.slice(0, end));
    if (end < 0 || header.type !== "session" || header.version !== 3 || header.id !== id || !history.endsWith("\n") || !Number.isFinite(Date.parse(header.timestamp))) throw new Error("Invalid coordinator session");
    await this.storageCapacity(Buffer.byteLength(history), false);
    if (!old && await lstat(join(this.root, "sessions", `${id}.jsonl`)).then(() => true, e => { if (e.code !== "ENOENT") throw e; return false; })) {
      await validateManagedFile(this.root, { id, piSessionId: id, cwd: "", createdAt: header.timestamp });
    }
  }

  async restoreCoordinator(projectId: string, id: string, cwd: string, history: string, schedules: ScheduleRow[]): Promise<void> {
    await this.serial(async () => {
      const old = this.findMetadata(id);
      if (old && (old.role !== "coordinator" || old.projectId !== projectId || old.deleted || old.ownerEpoch || this.queue(id).length)) {
        throw new Error("Conflicting coordinator on destination");
      }
      const end = history.indexOf("\n"), header = JSON.parse(history.slice(0, end));
      if (end < 0 || header.type !== "session" || header.version !== 3 || header.id !== id || !history.endsWith("\n")) throw new Error("Invalid coordinator session");
      const text = JSON.stringify({ ...header, cwd }) + history.slice(end);
      await this.storageCapacity(Buffer.byteLength(text), false);
      const path = join(this.root, "sessions", id + ".jsonl");
      // An interrupted attempt leaves the file without its row.
      if (!old && await lstat(path).then(() => true, error => { if (error.code !== "ENOENT") throw error; return false; })) {
        await validateManagedFile(this.root, { id, piSessionId: id, cwd, createdAt: header.timestamp });
      }
      await replacePrivateFile(path, text);
      this.transaction(() => {
        if (!old) insertThread(this.db, { id, piSessionId: id, projectId, role: "coordinator", name: "Coordinator", cwd, createdAt: header.timestamp });
        else {
          // How it once ended here says nothing about it now, and would pause its schedules.
          const thread = this.get(id);
          delete thread.stopReason; delete thread.lastFailure; delete thread.archived;
          this.updateThread(thread);
        }
        this.schedules.replace(id, schedules);
      });
    });
  }

  /** Called only after the unused process and all its managed work have stopped. */
  async discardUnused(id: string): Promise<void> {
    await this.change(() => {
      const thread = this.get(id);
      if (!thread.provisional || thread.ownerEpoch || this.queue(id).length) throw new Error("Unused-thread cleanup lost its fence");
      thread.deleted = true;
      this.updateThread(thread);
    });
    // Current side state has the same lifetime as its parent thread.
    try { await unlink(`${this.sessionFile(id)}.side.json`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await unlink(this.sessionFile(id));
    await syncDirectory(join(this.root, "sessions"));
  }

  async validateSessionFile(id: string): Promise<{ piSessionId: string; cwd: string }> {
    return validateManagedFile(this.root, this.get(id));
  }

  async claimOwnership(id: string, admission?: () => void): Promise<void> {
    await this.change(() => {
      admission?.();
      const thread = this.get(id);
      if (thread.ownerEpoch !== undefined || thread.archived || thread.deleted) throw new Error("Thread is owned, archived, or deleted");
      thread.lifecycleRevision = (thread.lifecycleRevision ?? 0) + 1;
      delete thread.stopReason; delete thread.stoppedByCoordinator; delete thread.reopenOnStart;
      thread.ownerEpoch = this.epoch;
      this.updateThread(thread);
    });
  }

  async recordFailure(id: string, failure: NonNullable<CatalogThread["lastFailure"]>): Promise<void> {
    await this.change(() => {
      const thread = this.get(id);
      if (thread.ownerEpoch !== undefined && thread.ownerEpoch !== this.epoch) throw new Error("Thread ownership changed before recording its failure");
      thread.lastFailure = structuredClone(failure);
      // Unlike lastFailure, the stop reason is cleared on the next ownership claim.
      if (thread.stopReason !== "user") thread.stopReason = "error";
      this.updateThread(thread);
    });
  }

  async releaseOwnership(id: string, reason?: CatalogThread["stopReason"], failure?: CatalogThread["lastFailure"]): Promise<void> {
    await this.change(() => {
      const thread = this.get(id);
      if (thread.ownerEpoch !== this.epoch) throw new Error("Thread ownership changed before recording its exit");
      if (thread.stopReason !== "user") thread.stopReason = reason;
      if (thread.stopReason === "service_shutdown") thread.reopenOnStart = true;
      if (failure) thread.lastFailure = structuredClone(failure);
      delete thread.ownerEpoch;
      this.updateThread(thread);
    });
  }

  async updateTitle(id: string, name: string | undefined): Promise<void> {
    name = name?.trim() || undefined;
    await this.serial(() => {
      const thread = this.get(id);
      if (thread.parentThreadId || thread.name === name || thread.deleted) return;
      this.transaction(() => {
        thread.name = name;
        this.updateThread(thread);
      });
    });
  }

  async updateReviewMode(id: string, mode: NonNullable<CatalogThread["reviewMode"]>): Promise<void> {
    await this.serial(() => {
      const thread = this.getMetadata(id);
      if (thread.deleted || thread.reviewMode === mode) return;
      this.transaction(() => {
        thread.reviewMode = mode;
        this.updateThread(thread);
      });
    });
  }

  async updateActivity(id: string, timestamp = new Date().toISOString()): Promise<void> {
    await this.serial(() => {
      const thread = this.get(id);
      if (thread.deleted || Date.parse(timestamp) <= Date.parse(thread.lastActivityAt ?? thread.createdAt)) return;
      this.transaction(() => {
        thread.lastActivityAt = timestamp;
        this.updateThread(thread);
      });
    });
  }

  private async backfillMetadata(): Promise<void> {
    for (const thread of this.listThreads(false)) {
      // Never read a file still claimed by an unresolved process.
      if (thread.ownerEpoch !== undefined) continue;
      let metadata: Awaited<ReturnType<typeof readManagedMetadata>>;
      try { metadata = await readManagedMetadata(this.root, thread); }
      catch (error) {
        console.warn(`Could not refresh metadata for thread ${thread.id}:`, error);
        continue; // An unreadable history must not hide other saved threads.
      }
      await this.serial(() => {
        const current = this.getMetadata(thread.id);
        if (current.deleted || current.ownerEpoch !== undefined) return;
        const titleChanged = !current.parentThreadId && current.name !== metadata.name;
        const activityChanged = !(Date.parse(metadata.lastActivityAt) <= Date.parse(current.lastActivityAt ?? current.createdAt));
        if (!titleChanged && !activityChanged) return;
        this.transaction(() => {
          if (titleChanged) current.name = metadata.name;
          if (activityChanged) current.lastActivityAt = metadata.lastActivityAt;
          this.updateThread(current);
        });
      });
    }
  }

  private updateThread(thread: CatalogThread): void {
    const { acceptedQueue: _, ...metadata } = thread;
    this.db.prepare("UPDATE threads SET owner_epoch=?, metadata=? WHERE id=?")
      .run(thread.ownerEpoch ?? null, JSON.stringify(metadata), thread.id);
  }

  private receipts(where: string, parameters: SQLInputValue[]): StoredCommand[] {
    // The subquery limits compact records before fetching recovery blobs.
    return this.read(() => this.db.prepare(`SELECT c.fingerprint, c.receipt, r.payload FROM (${where}) c
      LEFT JOIN recovery r ON r.command_seq=c.seq`).all(...parameters).map((row) => {
      const receipt = JSON.parse(String(row.receipt)) as CommandReceipt;
      if (row.payload !== null) receipt.result = { ...receipt.result, ...JSON.parse(String(row.payload)) };
      return { fingerprint: String(row.fingerprint), receipt };
    }));
  }

  recentCommands(threadId: string): CommandReceipt[] {
    return this.read(() => {
      let remaining = 2 * MiB;
      // Size the blobs on disk before hydrating; a count limit alone permits
      // 128 large abort outcomes to overwhelm every snapshot and its viewers.
      const rows = this.db.prepare(`SELECT c.seq, c.receipt, length(CAST(r.payload AS BLOB)) AS bytes
        FROM (SELECT seq, receipt FROM commands WHERE thread_id=? ORDER BY seq DESC LIMIT 128) c
        LEFT JOIN recovery r ON r.command_seq=c.seq ORDER BY c.seq DESC`).all(threadId);
      return rows.map((row) => {
        const receipt = JSON.parse(String(row.receipt)) as CommandReceipt;
        if (row.bytes !== null) {
          const bytes = Number(row.bytes);
          if (bytes <= remaining) {
            const recovery = this.db.prepare("SELECT payload FROM recovery WHERE command_seq=?").get(row.seq)!;
            receipt.result = { ...receipt.result, ...JSON.parse(String(recovery.payload)) };
            remaining -= bytes;
          } else receipt.recoveryAvailable = true;
        }
        return receipt;
      }).reverse();
    });
  }

  commandStatus(epoch: string, id: string): CommandReceipt | undefined { return this.commandRecord(epoch, id)?.receipt; }

  commandRecord(epoch: string, id: string): StoredCommand | undefined {
    return this.receipts("SELECT seq, fingerprint, receipt FROM commands WHERE epoch=? AND id=?", [epoch, id])[0];
  }

  queue(threadId: string): AcceptedQueueItem[] {
    return this.read(() => this.db.prepare("SELECT item FROM queue WHERE thread_id=? ORDER BY position").all(threadId)
      .map((row) => JSON.parse(String(row.item)) as AcceptedQueueItem));
  }

  private setQueue(threadId: string, items: AcceptedQueueItem[]): void {
    this.get(threadId);
    if (!items.every(validQueueItem) || new Set(items.map((item) => item.id)).size !== items.length) throw new Error("Invalid accepted queue update");
    this.db.prepare("DELETE FROM queue WHERE thread_id=?").run(threadId);
    insertQueue(this.db, threadId, items);
    const total = this.db.prepare("SELECT count(*) AS n, coalesce(sum(charge),0) AS bytes FROM queue").get()!;
    if (Number(total.n) > 128 || Number(total.bytes) > 8 * MiB) throw new CommandError("queue_limit", "Accepted queue capacity reached (128 items / 8 MiB per profile)");
    this.transactionBytes += Number(total.bytes);
  }

  async replaceQueue(threadId: string, items: AcceptedQueueItem[]): Promise<void> {
    const copy = structuredClone(items);
    await this.change(() => this.setQueue(threadId, copy));
  }

  async reserveCommand(command: StoredCommand, queue?: AcceptedQueueItem[], admission?: () => void): Promise<CommandReceipt> {
    const copy = structuredClone(command);
    const items = queue && structuredClone(queue);
    return this.serial(async () => {
      if (copy.receipt.serviceEpoch !== this.epoch) throw serverRestarted();
      if (this.commandRecord(copy.receipt.serviceEpoch, copy.receipt.id)) throw new CommandError("command_conflict", "Command ID is already reserved");
      if (Buffer.byteLength(JSON.stringify(copy)) > commandBytes(copy)) throw new Error("Command receipt exceeds its reserved slot");
      await this.storageCapacity(commandBytes(copy), essential.has(copy.receipt.operation));
      return this.transaction(() => {
        admission?.();
        if (items) this.setQueue(copy.receipt.threadId, items);
        // Configuration, startup dialogs and process lifecycle actions are not thread work.
        // Once any work is accepted, even removed/failed queue items must never
        // make a thread eligible for automatic deletion again.
        if (!copy.receipt.operation.startsWith("control.") && !["access.set", "integration.set", "review.set", "notifications.set",
          "model.set", "thinking.set", "interaction.respond", "interaction.cancel", "thread.kill", "thread.restart", "turn.abort"].includes(copy.receipt.operation)) {
          const thread = this.get(copy.receipt.threadId);
          if (thread.provisional) { delete thread.provisional; this.updateThread(thread); }
        }
        if (copy.receipt.operation === "thread.kill") {
          const thread = this.get(copy.receipt.threadId);
          if (thread.ownerEpoch !== this.epoch || thread.stopReason === "user") throw new CommandError("thread_unavailable", "Thread is no longer live");
          this.markStopped(thread);
        }
        insertCommand(this.db, copy);
        this.transactionBytes += commandBytes(copy);
        return copy.receipt;
      });
    });
  }

  /** A coordinator stop can also reach a thread that is starting or already stopped. */
  async stopProjectThread(id: string, live: boolean, admission: () => void): Promise<void> {
    await this.change(() => {
      admission();
      const thread = this.get(id);
      if (thread.ownerEpoch !== undefined && (!live || thread.ownerEpoch !== this.epoch)) {
        throw new CommandError("thread_unavailable", `This thread didn't shut down cleanly. To recover it, ${forcedRestart(this.root)}`);
      }
      thread.stoppedByCoordinator = true;
      this.markStopped(thread);
      if (!live) {
        const queue = this.queue(id);
        const failed = queue.map((item): AcceptedQueueItem => item.status === "failed" ? item : { ...item, status: "failed", revision: item.revision + 1,
          error: { code: item.status === "sending" ? "delivery_uncertain" : "thread_stopped", message: "Thread stopped; review accepted work before explicitly editing/resubmitting" } });
        if (queue.some((item) => item.status !== "failed")) this.setQueue(id, failed);
      }
    });
  }

  /** Persist the stop without releasing ownership before managed cleanup. */
  private markStopped(thread: CatalogThread): void {
    thread.stopReason = "user";
    this.schedules.pauseThread(thread.id);
    thread.lifecycleRevision = (thread.lifecycleRevision ?? 0) + 1;
    this.updateThread(thread);
  }

  /** Register a detached thread with its command receipt, leaving the source handle untouched. */
  async detachedThreadRecord(file: string, cwd: string): Promise<CatalogThread> {
    const directory = join(this.root, "sessions");
    const id = basename(file, ".jsonl");
    if (dirname(file) !== directory || file !== join(directory, `${id}.jsonl`) || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Detached thread is not a service-managed file");
    const record: CatalogThread = { id, piSessionId: id, cwd, createdAt: new Date().toISOString() };
    const header = await validateManagedFile(this.root, record);
    if (header.cwd !== cwd) throw new Error("Detached thread cwd does not match its header");
    Object.assign(record, await readManagedMetadata(this.root, record));
    const handle = await open(file, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    await syncDirectory(directory);
    return record;
  }

  // Do not expose an open/delete race between durable registration and the
  // workspace's owner change. On interruption the registered file remains
  // discoverable, irrespective of which thread still owns the worktree.
  private readonly handoffs = new Set<string>();
  async withHandoffDestination(record: CatalogThread, finish: () => Promise<void>): Promise<void> {
    this.handoffs.add(record.id);
    try {
      await this.change(() => insertThread(this.db, record));
      await finish();
    } finally { this.handoffs.delete(record.id); }
  }

  async updateCommand(receipt: CommandReceipt, detached?: CatalogThread): Promise<void> {
    const next = structuredClone(receipt);
    await this.change(() => {
      const command = this.commandRecord(next.serviceEpoch, next.id);
      if (!command || command.receipt.status !== "accepted") throw new Error("Command receipt is not pending");
      const updated = { fingerprint: command.fingerprint, receipt: next };
      if (next.threadId !== command.receipt.threadId || next.operation !== command.receipt.operation
        || next.runtimeRevision !== command.receipt.runtimeRevision || next.authority !== command.receipt.authority) throw new Error("Command outcome identity changed");
      if (commandBytes(updated) > commandBytes(command) || Buffer.byteLength(JSON.stringify(updated)) > commandBytes(command)) {
        throw new Error("Command outcome exceeds its reserved storage budget");
      }
      if ((next.operation === "thread.rename" || next.operation === "title.generate") && next.status === "completed") {
        const thread = this.get(next.threadId);
        if (!validEffectiveTitle(next.result?.title)) throw new Error("Invalid completed rename");
        thread.name = next.result.title;
        this.updateThread(thread);
      }
      if (detached) {
        if (!["thread.handoff", "history.clone", "history.fork"].includes(next.operation) || next.status !== "completed" || next.result?.threadId !== detached.id) throw new Error("Invalid detached thread registration outcome");
        insertThread(this.db, detached);
      }
      if (next.operation === "thread.handoff" && next.status === "completed" && next.result?.threadId) {
        // Both ordinary and workspace handoffs reach this point only after the transfer succeeded.
        const source = this.getMetadata(next.threadId), successor = this.getMetadata(next.result.threadId);
        successor.previousSession = source.id;
        successor.previousBytes = statSync(join(this.root, "sessions", source.id + ".jsonl"), { throwIfNoEntry: false })?.size;
        successor.threadBoard = source.threadBoard;
        successor.reviewMode = source.reviewMode;
        successor.pinned = source.pinned;
        if (source.projectId && source.projectId === successor.projectId) {
          successor.origin = source.origin;
          successor.managed = source.managed ?? source.origin === "coordinator";
          source.managed = false;
          source.membershipId = randomUUID();
        }
        source.continuedBy = successor.id;
        delete source.pinned;
        this.updateThread(source);
        this.updateThread(successor);
      }
      this.transactionBytes += commandBytes(updated);
      const { metadata, recovery } = splitReceipt(next);
      const row = this.db.prepare("UPDATE commands SET status=?, reserved_bytes=?, receipt=? WHERE epoch=? AND id=? RETURNING seq")
        .get(next.status, commandBytes(updated), JSON.stringify(metadata), next.serviceEpoch, next.id)!;
      this.db.prepare("DELETE FROM recovery WHERE command_seq=?").run(row.seq);
      if (recovery) this.db.prepare("INSERT INTO recovery VALUES(?,?)").run(row.seq, JSON.stringify(recovery));
    });
  }

  private async storageCapacity(bytes: number, control: boolean): Promise<void> {
    let free: number;
    try { const stat = await statfs(this.root); free = stat.bavail * stat.bsize; }
    catch (error) { throw this.fence(error); }
    const pending = this.db.prepare("SELECT coalesce(sum(reserved_bytes),0) AS bytes FROM commands WHERE status='accepted'").get()!;
    // WAL plus main-file growth/checkpoint scratch and outstanding outcome budgets.
    if (free < 2 * (Number(pending.bytes) + bytes) + (control ? CONTROL_HEADROOM : ORDINARY_HEADROOM)) {
      throw new CommandError("storage_pressure", "Not enough free disk space on the server. Nothing was sent.");
    }
  }

  private async recover(): Promise<void> {
    await this.change(() => {
      // Indexed bulk transition, no historical receipt hydration. Recovery blobs
      // are separate and unchanged. Old envelopes never regain admission authority.
      this.db.prepare(`UPDATE commands SET status='uncertain', receipt=json_set(receipt, '$.status','uncertain',
        '$.error',json_object('code','owner_interrupted','message','Service stopped before the command outcome was recorded; outcome unknown')) WHERE status='accepted'`).run();
      const threads = this.db.prepare("SELECT DISTINCT thread_id FROM queue").all();
      for (const row of threads) {
        const items = this.queue(String(row.thread_id));
        // Merge modes used to be ask, allowed and allowed-push. One old value would fail validation and keep the service from starting.
        for (const { startup } of items) {
          const merge = startup?.["integration.set"] as { mode: string } | undefined;
          if (merge?.mode === "allowed") merge.mode = "ask";
          if (merge?.mode === "allowed-push") merge.mode = "auto";
        }
        for (const item of items) if (item.status !== "failed") {
          item.status = "failed";
          item.revision++;
          item.error = { code: "owner_interrupted", message: "Service stopped before queue delivery completed; review before explicitly editing/resubmitting" };
        }
        this.setQueue(String(row.thread_id), items);
      }
    });
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      await this.writing;
      if (this.failure) {
        this.db.close();
        await this.lock.close();
        this.lifetime.close();
        throw this.failure;
      }
      if (this.db.prepare("SELECT 1 FROM threads WHERE owner_epoch IS NOT NULL LIMIT 1").get()) throw new Error("Stop owned threads before releasing the service catalog");
      const jobs = inspectEpoch(this.processRegistry, this.epoch);
      if (jobs.some((job) => !["done", "cancelled", "interrupted"].includes(job.status))) throw new Error("Some commands may still be running");
      sealEpoch(this.processRegistry, this.epoch);
      try { this.checkpoint(true); this.db.close(); }
      catch (error) { throw this.fence(error); }
      const path = join(this.root, "owner.lock");
      const owner = await privateJson(path, 16384);
      const original = await this.lock.stat();
      const current = await lstat(path);
      if (!object(owner) || owner.epoch !== this.epoch || original.dev !== current.dev || original.ino !== current.ino) throw new Error("The server lock changed while the server was running, so it wasn't removed");
      await unlink(path);
      this.released = true;
      try { await syncDirectory(this.root); }
      finally { await this.lock.close(); this.lifetime.close(); }
    })();
    try { await this.closing; }
    catch (error) { if (!this.released) this.closing = undefined; throw error; }
  }

  private async serial<T>(update: () => T | Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Service catalog is closing");
    if (this.failure) throw this.failure;
    const task = this.writing.then(async () => {
      if (this.failure) throw this.failure;
      // Yield between bounded transactions, including under sustained admissions.
      await setImmediate();
      if (this.failure) throw this.failure;
      try { return await update(); }
      catch (error) {
        if (object(error) && ["ERR_SQLITE_ERROR", "ENOSPC", "EIO", "EDQUOT", "EROFS"].includes(String(error.code))) throw this.fence(error);
        throw error;
      }
    });
    this.writing = task.then(() => undefined, () => undefined);
    return task;
  }

  private change<T>(update: () => T): Promise<T> { return this.serial(() => this.transaction(update)); }

  private transaction<T>(update: () => T): T {
    if (this.failure) throw this.failure;
    this.transactionBytes = 0;
    let began = false;
    let committing = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      began = true;
      const result = update();
      committing = true;
      this.db.exec("COMMIT");
      began = false;
      this.checkpointBytes += this.transactionBytes + 4096;
      if (++this.commits % 128 === 0 || this.checkpointBytes >= 8 * MiB) {
        this.checkpoint(false);
        this.checkpointBytes = 0;
      }
      return result;
    } catch (error) {
      if (began) {
        try { this.db.exec("ROLLBACK"); }
        catch (rollback) { throw this.fence(new AggregateError([error, rollback], "Transaction/rollback failed")); }
      }
      if (committing || object(error) && error.code === "ERR_SQLITE_ERROR") throw this.fence(error);
      throw error;
    }
  }

  private checkpoint(final: boolean): void {
    const row = this.db.prepare(`PRAGMA wal_checkpoint(${final ? "TRUNCATE" : "PASSIVE"})`).get()!;
    if (final && Number(row.busy) !== 0) throw new Error("Couldn't finish writing the thread database because another program is using it");
    // PASSIVE busy is a valid partial checkpoint; WAL remains authoritative.
  }

  private read<T>(query: () => T): T {
    try { return query(); }
    catch (error) {
      if (object(error) && error.code === "ERR_SQLITE_ERROR") throw this.fence(error);
      throw error;
    }
  }

  private fence(error: unknown): Error {
    if (!this.failure) {
      this.failure = new Error(`Couldn't save to the thread database, so the server stopped accepting changes. Check free disk space, then ${forcedRestart(this.root)}`, { cause: error });
      this.resolveFailure(this.failure);
    }
    return this.failure;
  }
}
