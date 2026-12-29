import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { HostOrganization, HostReceipt } from "./host-commands.js";
import { lstat, open, realpath, rm, statfs, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, basename, dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import { type DatabaseSync, type SQLInputValue } from "node:sqlite";
import { object } from "./pi-records.js";
import { assertManagedLaunchAllowed, beginEpoch, ownerLease, sealEpoch, inspectEpoch, unreconciledEpochs } from "../../pi/scripts/managed-process.mjs";
import { reconcileCommand, serviceInstallation } from "./service-paths.js";
import { CommandError, type CommandReceipt, type StoredCommand } from "./session-commands.js";
import { validQueueItem, type AcceptedQueueItem } from "./session-queue.js";
import { validEffectiveTitle } from "./session-rename.js";
import { catalogOwnerEpochs, commandBytes, insertCommand, insertQueue, insertSession, openStorage, privateDirectory, privateJson,
  readManagedMetadata, readProjectMessages, readReportPosition, splitReceipt, syncDirectory, validateManagedFile, type CatalogSession, type Channel } from "./catalog-storage.js";
import { Schedules } from "./schedules.js";
export type { CatalogSession, Channel } from "./catalog-storage.js";

export type CatalogSummary = Pick<CatalogSession, "id" | "parentSessionId" | "cwd" | "name" | "lastFailure" | "createdAt" | "pinned" | "archived" | "projectId" | "membershipId" | "role" | "origin" | "check">;

const MiB = 1024 * 1024;
// Free-space admission policy, not a guarantee against other writers or disk loss.
const ORDINARY_HEADROOM = 64 * MiB;
const CONTROL_HEADROOM = 16 * MiB;
const essential = new Set<CommandReceipt["operation"]>(["control.acquire", "control.takeover", "control.release",
  "interaction.respond", "interaction.cancel", "turn.abort", "side.abort", "spawn.stop", "bash.stop", "bash.cancel-wait", "session.kill", "queue.remove", "queue.release"]);

/** One private profile owner. History stays indexed on disk, never in a ledger cache. */
export class SessionCatalog {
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

  private constructor(readonly root: string, readonly channel: Channel, readonly hostId: string,
    readonly epoch: string, private readonly db: DatabaseSync, private readonly lock: FileHandle,
    private readonly lifetime: { close(): void }) { this.schedules = new Schedules(db); }

  readonly schedules: Schedules;

  get processRegistry(): string { return join(this.root, "processes.sqlite"); }

  static async open(options: { root: string; channel: Channel; appRoot: string; systemdUnit?: string }): Promise<SessionCatalog> {
    if (options.channel !== "stable" && options.channel !== "dev") throw new Error("Unknown service channel");
    if (!isAbsolute(options.root) || !isAbsolute(options.appRoot)) throw new Error("Service roots must be absolute host paths");
    await privateDirectory(options.root);
    const root = await realpath(options.root);
    const lockPath = join(root, "owner.lock");
    const lifetime = ownerLease(root);
    let lock: FileHandle;
    try {
      const owned = [...new Set([...await catalogOwnerEpochs(root, options.channel), ...unreconciledEpochs(join(root, "processes.sqlite"))])];
      if (owned.length) throw new Error(`Ownership remains from interrupted service epoch(s): ${owned.join(", ")}. \nRun explicit recovery: ${reconcileCommand(options.channel, root)}\nDo not delete ${lockPath}.`);
      lock = await open(lockPath, "wx", 0o600);
    }
    catch (error) {
      lifetime.close();
      if (object(error) && error.code === "EEXIST") {
        let owner = "unknown checkout";
        try { const value = await privateJson(lockPath, 16384); if (object(value) && typeof value.appRoot === "string") owner = value.appRoot; }
        catch { /* Unreadable claims still block replacement. */ }
        throw new Error(`Service owner lock remains: ${lockPath} (${owner}).\nRun explicit recovery: ${reconcileCommand(options.channel, root)}\nDo not delete the lock. No replacement started.`);
      }
      throw error;
    }
    const epoch = randomUUID();
    let retainClaim = false;
    let catalog: SessionCatalog | undefined;
    try {
      const claim = JSON.stringify({ schemaVersion: 3, epoch, appRoot: await realpath(options.appRoot), systemdUnit: options.systemdUnit }) + "\n";
      await lock.writeFile(claim);
      await lock.sync();
      await syncDirectory(root);
      beginEpoch(join(root, "processes.sqlite"), epoch, { claim, owner: (await serviceInstallation(options.appRoot, options.channel)).owner });
      await privateDirectory(join(root, "sessions"));
      await privateDirectory(join(root, "workspaces"));
      const { db, hostId } = await openStorage(root, options.channel, () => { retainClaim = true; });
      catalog = new SessionCatalog(root, options.channel, hostId, epoch, db, lock, lifetime);
      await catalog.recover();
      await catalog.backfillMetadata();
      return catalog;
    } catch (error) {
      catalog?.db.close();
      lifetime.close();
      if (retainClaim) {
        await lock.close();
        throw new Error("Catalog initialization did not finish; retain the service lock for inspection/recovery", { cause: error });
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
      if (cleanupError) throw new AggregateError([error, cleanupError], "Catalog initialization failed; claim cleanup needs inspection", { cause: error });
      throw error;
    }
  }

  /** Execution authority, not a diagnostic-read gate. Never clears after an I/O recovery. */
  assertExecutionAllowed(): void {
    if (this.failure) throw this.failure;
    if (this.closing || this.released) throw new Error("Service catalog is closing or closed");
  }

  /** Resource refusal fences new workers/helpers, never RPCs to existing workers. */
  assertLaunchAllowed(): void {
    this.assertExecutionAllowed();
    assertManagedLaunchAllowed(this.processRegistry, this.epoch);
  }

  list(): CatalogSession[] { return this.listSessions(true); }

  listSummaries(): CatalogSummary[] {
    return this.listSessions(false).map(({ id, parentSessionId, cwd, name, lastFailure, createdAt, pinned, archived, projectId, membershipId, role, origin, check }) =>
      ({ id, parentSessionId, cwd, name, lastFailure, createdAt, pinned, archived, projectId, membershipId, role, origin, check }));
  }

  private listSessions(loadQueue: boolean): CatalogSession[] {
    return this.read(() => this.db.prepare("SELECT metadata FROM sessions ORDER BY rowid DESC").all()
      .map((row) => {
        const session = JSON.parse(String(row.metadata)) as CatalogSession;
        return loadQueue ? this.withQueue(session) : session;
      }).filter(session => !session.deleted && !this.handoffs.has(session.id))
      .sort((left, right) => Date.parse(right.lastActivityAt ?? right.createdAt) - Date.parse(left.lastActivityAt ?? left.createdAt)));
  }

  get(id: string): CatalogSession {
    return this.withQueue(this.getMetadata(id));
  }

  getMetadata(id: string): Omit<CatalogSession, "acceptedQueue"> {
    if (this.handoffs.has(id)) throw new CommandError("session_busy", "Workspace handoff in progress");
    const session = this.findMetadata(id);
    if (!session) throw new Error("Unknown service session");
    return session;
  }

  private findMetadata(id: string): Omit<CatalogSession, "acceptedQueue"> | undefined {
    return this.read(() => {
      const row = this.db.prepare("SELECT metadata FROM sessions WHERE id=?").get(id);
      return row ? JSON.parse(String(row.metadata)) as Omit<CatalogSession, "acceptedQueue"> : undefined;
    });
  }

  /** Undefined for an ID this host never registered. */
  find(id: string): CatalogSession | undefined { return this.findMetadata(id); }

  projectMessages(id: string, recover?: readonly string[]): ReturnType<typeof readProjectMessages> { return readProjectMessages(this.root, this.getMetadata(id), recover); }

  reportPosition(session: CatalogSession): ReturnType<typeof readReportPosition> { return readReportPosition(this.root, session); }

  private withQueue(session: CatalogSession): CatalogSession {
    session.acceptedQueue = this.queue(session.id);
    return session;
  }

  sessionFile(id: string): string {
    return this.read(() => {
      if (!this.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(id)) throw new Error("Unknown service session");
      return join(this.root, "sessions", `${id}.jsonl`);
    });
  }

  hostRecord(epoch: string, id: string): { fingerprint: string; receipt: HostReceipt } | undefined {
    return this.read(() => {
      const row = this.db.prepare("SELECT fingerprint, receipt FROM commands WHERE epoch=? AND id=?").get(epoch, id);
      return row ? { fingerprint: String(row.fingerprint), receipt: JSON.parse(String(row.receipt)) as HostReceipt } : undefined;
    });
  }

  /** Host receipts use the existing nullable session FK. Allocation and receipt
   * publication commit together; a lost create ack cannot allocate twice. */
  private insertHost(fingerprint: string, receipt: HostReceipt): void {
    this.db.prepare("INSERT INTO commands(epoch,id,session_id,fingerprint,status,operation,reserved_bytes,receipt) VALUES(?,?,NULL,?,?,?,?,?)")
      .run(receipt.serviceEpoch, receipt.id, fingerprint, receipt.status, receipt.operation, 4096, JSON.stringify(receipt));
    this.transactionBytes += 4096;
  }

  async reserveHost(fingerprint: string, receipt: HostReceipt, admission?: () => void): Promise<void> {
    await this.serial(async () => {
      await this.storageCapacity(4096, false);
      this.transaction(() => { admission?.(); this.insertHost(fingerprint, receipt); });
    });
  }

  async finishHost(receipt: HostReceipt, saved?: { sessionId: string; archived?: boolean; deleted?: true }): Promise<void> {
    await this.change(() => {
      if (saved) {
        const session = this.get(saved.sessionId);
        if (session.ownerEpoch) throw new Error("Saved session became owned before completion");
        if (saved.archived !== undefined) session.archived = saved.archived;
        if (saved.deleted) session.deleted = true;
        if (saved.archived || saved.deleted) this.schedules.pauseSession(session.id, saved.deleted);
        session.lifecycleRevision = (session.lifecycleRevision ?? 0) + 1;
        this.updateSession(session);
      }
      const changed = this.db.prepare("UPDATE commands SET status=?, receipt=? WHERE epoch=? AND id=? AND status='accepted'")
        .run(receipt.status, JSON.stringify(receipt), receipt.serviceEpoch, receipt.id);
      if (changed.changes !== 1) throw new Error("Host receipt is not pending");
      this.transactionBytes += 4096;
    });
  }

  async organize(command: HostOrganization, admission: () => void, assertIdle: () => void): Promise<void> {
    await this.serial(async () => {
      await this.storageCapacity(4096, false);
      const session = this.findMetadata(command.sessionId);
      if (!session || session.deleted) throw new CommandError("session_unavailable", "Unknown or deleted service session");
      if (session.parentSessionId) throw new CommandError("invalid_command", "Workers belong to their orchestrator");
      const projectId = command.action === "project" ? command.projectId ?? undefined : session.projectId;
      const moving = session.projectId !== projectId;
      if (moving) {
        if (session.role) throw new CommandError("invalid_command", "A coordinator belongs to its project");
        if (session.check) throw new CommandError("invalid_command", "A check belongs to the project of the thread that asked for it");
        assertIdle();
      }
      const joining = moving && projectId !== undefined;
      const history = joining ? this.sessionFile(session.id) : undefined;
      const fileStats = () => statSync(history!, { bigint: true, throwIfNoEntry: false });
      const before = history ? fileStats() : undefined;
      if (history && !before) throw new CommandError("session_unavailable", "The session's history file is missing");
      const baseline = history ? await this.reportPosition(session) : undefined;
      this.transaction(() => {
        admission();
        if (moving) {
          assertIdle();
          this.schedules.pauseSession(session.id, false, "Project changed");
          if (before) {
            const now = fileStats();
            if (!now || now.ino !== before.ino || now.dev !== before.dev || now.size !== before.size || now.mtimeNs !== before.mtimeNs) {
              throw new CommandError("session_busy", "Session history changed while preparing the move; retry when idle");
            }
          }
          if (!projectId) { delete session.projectId; delete session.membershipId; delete session.origin; delete session.projectBaseline; }
          else Object.assign(session, { projectId, membershipId: randomUUID(), origin: "user", projectBaseline: baseline });
        } else if (command.action === "pin") {
          if ((session.pinned === true) === command.pinned) return;
          if (command.pinned) session.pinned = true;
          else delete session.pinned;
        } else return;
        this.updateSession(session);
      });
    });
  }

  /** The threads of all projects on this host, without archived ones. */
  projectThreads(): CatalogSession[] {
    return this.listSessions(false).filter(({ projectId, role, parentSessionId, archived }) => projectId && !role && !parentSessionId && !archived);
  }

  /** A project's coordinator, including a stopped or archived one. */
  coordinator(projectId: string): CatalogSession | undefined {
    return this.listSessions(false).find((session) => session.role === "coordinator" && session.projectId === projectId);
  }

  /** Its result is stored and its worktree is gone, so nobody has to confirm this. */
  async archiveCheck(id: string): Promise<void> {
    await this.change(() => {
      const session = this.get(id);
      if (!session.check || session.ownerEpoch) throw new Error("Only a stopped check is archived without a request");
      session.archived = true;
      session.lifecycleRevision = (session.lifecycleRevision ?? 0) + 1;
      this.updateSession(session);
    });
  }

  /** Opening a project is an explicit request for its coordinator, so it needs no archive receipt. */
  async unarchiveCoordinator(id: string, admission: () => void): Promise<void> {
    await this.change(() => {
      admission();
      const session = this.get(id);
      if (session.role !== "coordinator") throw new Error("Only a coordinator is unarchived on open");
      session.archived = false;
      session.lifecycleRevision = (session.lifecycleRevision ?? 0) + 1;
      this.updateSession(session);
    });
  }

  async create(cwd: string, host?: { fingerprint: string; receipt: HostReceipt; provisional?: true }, admission?: () => void,
    fields?: Pick<CatalogSession, "parentSessionId" | "name" | "projectId" | "role" | "origin" | "check"> & { id?: string }): Promise<CatalogSession> {
    if (!isAbsolute(cwd)) throw new Error("Session cwd must be an absolute host directory");
    return this.serial(async () => {
      await this.storageCapacity(4096, false);
      const directory = await realpath(cwd);
      if (!(await lstat(directory)).isDirectory()) throw new Error("Session cwd must be a host directory");
      const id = fields?.id ?? randomUUID();
      if (fields?.id && this.findMetadata(id)) throw new Error("Worker session already registered");
      const session: CatalogSession = { ...fields, id, piSessionId: id, cwd: directory, createdAt: new Date().toISOString(),
        ...(host?.provisional ? { provisional: true } : {}) };
      const path = join(this.root, "sessions", `${id}.jsonl`);
      // A thread start is retried with its ID, and an interrupted attempt can leave its header behind.
      if (fields?.origin === "coordinator") await rm(path, { force: true });
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ type: "session", version: 3, id, timestamp: session.createdAt, cwd: directory }) + "\n");
        // Pi reads a session's name from its history. Workers are named by their orchestrator instead.
        if (session.name && !session.parentSessionId) {
          await file.writeFile(JSON.stringify({ type: "session_info", id: randomUUID().slice(0, 8), parentId: null, timestamp: session.createdAt, name: session.name }) + "\n");
        }
        await file.sync();
      } finally { await file.close(); }
      await syncDirectory(join(this.root, "sessions"));
      // Failed registration can leave an unregistered empty file; never adopt/delete it.
      return this.transaction(() => {
        admission?.();
        insertSession(this.db, session);
        if (host) this.insertHost(host.fingerprint, { ...host.receipt, status: "completed", result: { sessionId: id } });
        return session;
      });
    });
  }

  /** Called only after the unused worker and all its managed work have stopped. */
  async discardUnused(id: string): Promise<void> {
    await this.change(() => {
      const session = this.get(id);
      if (!session.provisional || session.ownerEpoch || this.queue(id).length) throw new Error("Unused-session cleanup lost its fence");
      session.deleted = true;
      this.updateSession(session);
    });
    // Current side state has the same lifetime as its parent session.
    try { await unlink(`${this.sessionFile(id)}.side.json`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await unlink(this.sessionFile(id));
    await syncDirectory(join(this.root, "sessions"));
  }

  async validateSessionFile(id: string): Promise<{ piSessionId: string; cwd: string }> {
    return validateManagedFile(this.root, this.get(id));
  }

  async claimOwnership(id: string): Promise<void> {
    await this.change(() => {
      const session = this.get(id);
      if (session.ownerEpoch !== undefined || session.archived || session.deleted) throw new Error("Session is owned, archived, or deleted");
      session.lifecycleRevision = (session.lifecycleRevision ?? 0) + 1;
      delete session.stopReason;
      session.ownerEpoch = this.epoch;
      this.updateSession(session);
    });
  }

  async recordFailure(id: string, failure: NonNullable<CatalogSession["lastFailure"]>): Promise<void> {
    await this.change(() => {
      const session = this.get(id);
      if (session.ownerEpoch !== undefined && session.ownerEpoch !== this.epoch) throw new Error("Session ownership changed before recording its failure");
      session.lastFailure = structuredClone(failure);
      this.updateSession(session);
    });
  }

  async releaseOwnership(id: string, reason?: CatalogSession["stopReason"], failure?: CatalogSession["lastFailure"]): Promise<void> {
    await this.change(() => {
      const session = this.get(id);
      if (session.ownerEpoch !== this.epoch) throw new Error("Session ownership changed before recording its exit");
      if (session.stopReason !== "user") session.stopReason = reason;
      if (failure) session.lastFailure = structuredClone(failure);
      delete session.ownerEpoch;
      this.updateSession(session);
    });
  }

  async updateTitle(id: string, name: string | undefined): Promise<void> {
    name = name?.trim() || undefined;
    await this.serial(() => {
      const session = this.get(id);
      if (session.parentSessionId || session.name === name || session.deleted) return;
      this.transaction(() => {
        session.name = name;
        this.updateSession(session);
      });
    });
  }

  async updateActivity(id: string, timestamp = new Date().toISOString()): Promise<void> {
    await this.serial(() => {
      const session = this.get(id);
      if (session.deleted || Date.parse(timestamp) <= Date.parse(session.lastActivityAt ?? session.createdAt)) return;
      this.transaction(() => {
        session.lastActivityAt = timestamp;
        this.updateSession(session);
      });
    });
  }

  private async backfillMetadata(): Promise<void> {
    for (const session of this.listSessions(false)) {
      // Never read a file still claimed by an unresolved worker.
      if (session.ownerEpoch !== undefined) continue;
      let metadata: Awaited<ReturnType<typeof readManagedMetadata>>;
      try { metadata = await readManagedMetadata(this.root, session); }
      catch (error) {
        console.warn(`Could not refresh metadata for session ${session.id}:`, error);
        continue; // An unreadable history must not hide other saved sessions.
      }
      await this.serial(() => {
        const current = this.getMetadata(session.id);
        if (current.deleted || current.ownerEpoch !== undefined) return;
        const titleChanged = !current.parentSessionId && current.name !== metadata.name;
        const activityChanged = !(Date.parse(metadata.lastActivityAt) <= Date.parse(current.lastActivityAt ?? current.createdAt));
        if (!titleChanged && !activityChanged) return;
        this.transaction(() => {
          if (titleChanged) current.name = metadata.name;
          if (activityChanged) current.lastActivityAt = metadata.lastActivityAt;
          this.updateSession(current);
        });
      });
    }
  }

  private updateSession(session: CatalogSession): void {
    const { acceptedQueue: _, ...metadata } = session;
    this.db.prepare("UPDATE sessions SET owner_epoch=?, metadata=? WHERE id=?")
      .run(session.ownerEpoch ?? null, JSON.stringify(metadata), session.id);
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

  recentCommands(sessionId: string): CommandReceipt[] {
    return this.read(() => {
      let remaining = 2 * MiB;
      // Size the blobs on disk before hydrating; a count limit alone permits
      // 128 large abort outcomes to overwhelm every snapshot and its viewers.
      const rows = this.db.prepare(`SELECT c.seq, c.receipt, length(CAST(r.payload AS BLOB)) AS bytes
        FROM (SELECT seq, receipt FROM commands WHERE session_id=? ORDER BY seq DESC LIMIT 128) c
        LEFT JOIN recovery r ON r.command_seq=c.seq ORDER BY c.seq DESC`).all(sessionId);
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

  queue(sessionId: string): AcceptedQueueItem[] {
    return this.read(() => this.db.prepare("SELECT item FROM queue WHERE session_id=? ORDER BY position").all(sessionId)
      .map((row) => JSON.parse(String(row.item)) as AcceptedQueueItem));
  }

  private setQueue(sessionId: string, items: AcceptedQueueItem[]): void {
    this.get(sessionId);
    if (!items.every(validQueueItem) || new Set(items.map((item) => item.id)).size !== items.length) throw new Error("Invalid accepted queue update");
    this.db.prepare("DELETE FROM queue WHERE session_id=?").run(sessionId);
    insertQueue(this.db, sessionId, items);
    const total = this.db.prepare("SELECT count(*) AS n, coalesce(sum(charge),0) AS bytes FROM queue").get()!;
    if (Number(total.n) > 128 || Number(total.bytes) > 8 * MiB) throw new CommandError("queue_limit", "Accepted queue capacity reached (128 items / 8 MiB per profile)");
    this.transactionBytes += Number(total.bytes);
  }

  async replaceQueue(sessionId: string, items: AcceptedQueueItem[]): Promise<void> {
    const copy = structuredClone(items);
    await this.change(() => this.setQueue(sessionId, copy));
  }

  async reserveCommand(command: StoredCommand, queue?: AcceptedQueueItem[], admission?: () => void): Promise<CommandReceipt> {
    const copy = structuredClone(command);
    const items = queue && structuredClone(queue);
    return this.serial(async () => {
      if (copy.receipt.serviceEpoch !== this.epoch) throw new CommandError("stale_epoch", "Command belongs to another service epoch");
      if (this.commandRecord(copy.receipt.serviceEpoch, copy.receipt.id)) throw new CommandError("command_conflict", "Command ID is already reserved");
      if (Buffer.byteLength(JSON.stringify(copy)) > commandBytes(copy)) throw new Error("Command receipt exceeds its reserved slot");
      await this.storageCapacity(commandBytes(copy), essential.has(copy.receipt.operation));
      return this.transaction(() => {
        admission?.();
        if (items) this.setQueue(copy.receipt.sessionId, items);
        // Configuration, startup dialogs and worker lifecycle actions are not conversation work.
        // Once any work is accepted, even removed/failed queue items must never
        // make a session eligible for automatic deletion again.
        if (!copy.receipt.operation.startsWith("control.") && !["access.set", "integration.set", "notifications.set",
          "model.set", "thinking.set", "interaction.respond", "interaction.cancel", "session.kill", "session.restart", "turn.abort"].includes(copy.receipt.operation)) {
          const session = this.get(copy.receipt.sessionId);
          if (session.provisional) { delete session.provisional; this.updateSession(session); }
        }
        if (copy.receipt.operation === "session.kill") {
          const session = this.get(copy.receipt.sessionId);
          if (session.ownerEpoch !== this.epoch || session.stopReason === "user") throw new CommandError("session_unavailable", "Session is no longer live");
          // Persist intent atomically with acceptance, retaining the ownership
          // fence until worker cleanup (or explicit reconciliation) completes.
          session.stopReason = "user";
          this.schedules.pauseSession(session.id);
          session.lifecycleRevision = (session.lifecycleRevision ?? 0) + 1;
          this.updateSession(session);
        }
        insertCommand(this.db, copy);
        this.transactionBytes += commandBytes(copy);
        return copy.receipt;
      });
    });
  }

  /** Register a detached session with its command receipt, leaving the source handle untouched. */
  async detachedSessionRecord(file: string, cwd: string): Promise<CatalogSession> {
    const directory = join(this.root, "sessions");
    const id = basename(file, ".jsonl");
    if (dirname(file) !== directory || file !== join(directory, `${id}.jsonl`) || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Detached session is not a service-managed file");
    const record: CatalogSession = { id, piSessionId: id, cwd, createdAt: new Date().toISOString() };
    const header = await validateManagedFile(this.root, record);
    if (header.cwd !== cwd) throw new Error("Detached session cwd does not match its header");
    Object.assign(record, await readManagedMetadata(this.root, record));
    const handle = await open(file, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    await syncDirectory(directory);
    return record;
  }

  // Do not expose an open/delete race between durable registration and the
  // workspace's owner change. On interruption the registered file remains
  // discoverable, irrespective of which session still owns the worktree.
  private readonly handoffs = new Set<string>();
  async withHandoffDestination(record: CatalogSession, finish: () => Promise<void>): Promise<void> {
    this.handoffs.add(record.id);
    try {
      await this.change(() => insertSession(this.db, record));
      await finish();
    } finally { this.handoffs.delete(record.id); }
  }

  async updateCommand(receipt: CommandReceipt, detached?: CatalogSession): Promise<void> {
    const next = structuredClone(receipt);
    await this.change(() => {
      const command = this.commandRecord(next.serviceEpoch, next.id);
      if (!command || command.receipt.status !== "accepted") throw new Error("Command receipt is not pending");
      const updated = { fingerprint: command.fingerprint, receipt: next };
      if (next.sessionId !== command.receipt.sessionId || next.operation !== command.receipt.operation
        || next.runtimeRevision !== command.receipt.runtimeRevision || next.authority !== command.receipt.authority) throw new Error("Command outcome identity changed");
      if (commandBytes(updated) > commandBytes(command) || Buffer.byteLength(JSON.stringify(updated)) > commandBytes(command)) {
        throw new Error("Command outcome exceeds its reserved storage budget");
      }
      if ((next.operation === "session.rename" || next.operation === "title.generate") && next.status === "completed") {
        const session = this.get(next.sessionId);
        if (!validEffectiveTitle(next.result?.title)) throw new Error("Invalid completed rename");
        session.name = next.result.title;
        this.updateSession(session);
      }
      if (detached) {
        if (!["session.handoff", "history.clone", "history.fork"].includes(next.operation) || next.status !== "completed" || next.result?.sessionId !== detached.id) throw new Error("Invalid detached session registration outcome");
        insertSession(this.db, detached);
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
      throw new CommandError("storage_pressure", "Insufficient free space for durable admission and recovery headroom; no command dispatched");
    }
  }

  private async recover(): Promise<void> {
    await this.change(() => {
      // Indexed bulk transition, no historical receipt hydration. Recovery blobs
      // are separate and unchanged. Old envelopes never regain admission authority.
      this.db.prepare(`UPDATE commands SET status='uncertain', receipt=json_set(receipt, '$.status','uncertain',
        '$.error',json_object('code','owner_interrupted','message','Service stopped before the command outcome was recorded; outcome unknown')) WHERE status='accepted'`).run();
      const sessions = this.db.prepare("SELECT DISTINCT session_id FROM queue").all();
      for (const row of sessions) {
        const items = this.queue(String(row.session_id));
        for (const item of items) if (item.status !== "failed") {
          item.status = "failed";
          item.revision++;
          item.error = { code: "owner_interrupted", message: "Service stopped before queue delivery completed; review before explicitly editing/resubmitting" };
        }
        this.setQueue(String(row.session_id), items);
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
      if (this.db.prepare("SELECT 1 FROM sessions WHERE owner_epoch IS NOT NULL LIMIT 1").get()) throw new Error("Stop owned sessions before releasing the service catalog");
      const jobs = inspectEpoch(this.processRegistry, this.epoch);
      if (jobs.some((job) => !["done", "cancelled", "interrupted"].includes(job.status))) throw new Error("Known managed processes remain unresolved; retain ownership");
      sealEpoch(this.processRegistry, this.epoch);
      try { this.checkpoint(true); this.db.close(); }
      catch (error) { throw this.fence(error); }
      const path = join(this.root, "owner.lock");
      const owner = await privateJson(path, 16384);
      const original = await this.lock.stat();
      const current = await lstat(path);
      if (!object(owner) || owner.epoch !== this.epoch || original.dev !== current.dev || original.ino !== current.ino) throw new Error("Service lock changed; refusing to remove it");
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
    if (final && Number(row.busy) !== 0) throw new Error("SQLite checkpoint blocked; ownership must remain claimed");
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
      this.failure = new Error("SQLite storage unavailable or commit uncertain; further mutations fenced, retain service lock for recovery", { cause: error });
      this.resolveFailure(this.failure);
    }
    return this.failure;
  }
}
