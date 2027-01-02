import { lstat, readFile, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bootIdentity, epochCleanupProven, interruptEpoch, inspectEpoch, ownerLease, registry, sealEpoch, unreconciledEpochs, type BootIdentity } from "../../pi/scripts/managed-process.mjs";
import { catalogOwnerEpochs, openStorage, privateDirectory, privateJson, syncDirectory, type CatalogThread } from "./catalog-storage.js";
import { object } from "./pi-records.js";
import { serverCommand, serviceInstallation } from "./service-paths.js";
import { managementLock } from "./service-supervisor.js";

export type RecoveryOptions = { root: string; appRoot: string; force?: boolean };
const terminal = new Set(["done", "cancelled", "interrupted"]);

/** Recovery cannot establish that old processes ended; only a forced reconcile proceeds. */
export class LiveProcessesBlockRecovery extends Error {
  constructor(readonly reason: string, root: string) {
    super(`The last server didn't shut down cleanly. ${reason}\nTo recover without stopping them, run: ${serverCommand(root, "reconcile --force")}`);
  }
}
/** Records are checked before recovery changes anything. */
function unusableRecords(details: string): Error {
  return new Error(`Can't recover automatically because the saved server records are damaged or don't match. Nothing was changed.\nDetails: ${details}`);
}

async function optionalJson(path: string): Promise<unknown> {
  try { return await privateJson(path, 64 * 1024); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
function claimValue(text: string, epoch?: string): { epoch: string; appRoot: string; systemdUnit?: string } {
  const value: unknown = JSON.parse(text);
  if (!object(value) || value.schemaVersion !== 3 || typeof value.epoch !== "string"
    || epoch !== undefined && value.epoch !== epoch || typeof value.appRoot !== "string" || !isAbsolute(value.appRoot)
    || value.systemdUnit !== undefined && typeof value.systemdUnit !== "string") {
    throw unusableRecords("owner.lock or its saved copy is invalid");
  }
  return { epoch: value.epoch, appRoot: value.appRoot, systemdUnit: value.systemdUnit as string | undefined };
}
function bootValue(text: string | null): BootIdentity | undefined {
  if (!text) return;
  const value: unknown = JSON.parse(text);
  if (value === null) return;
  if (!object(value) || typeof value.machineId !== "string" || !/^[a-f0-9]{32}$/i.test(value.machineId)
    || typeof value.bootId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.bootId)) throw unusableRecords("the saved boot ID is invalid");
  return { machineId: value.machineId, bootId: value.bootId };
}

/** Supervised startup already has cgroup cleanup; other recovery remains explicit. */
export async function reconcileService(options: RecoveryOptions, systemdUnit?: string): Promise<void> {
  const root = await realpath(options.root);
  await privateDirectory(root);
  const { owner, application, versions } = await serviceInstallation(options.appRoot);
  // The CLI may hold the management lock while waiting for this service to start.
  // Supervised startup uses the lifetime lease without reacquiring that lock.
  const unlock = systemdUnit ? undefined : await managementLock(root);
  try {
    const lifetime = ownerLease(root); // Must precede discovery and all recovery mutations.
    try {
      const path = join(root, "owner.lock");
      const claim = await optionalJson(path);
      const claimText = claim === undefined ? undefined : await readFile(path, "utf8");
      if (claimText && JSON.stringify(JSON.parse(claimText)) !== JSON.stringify(claim)) throw new Error("Another process changed the server lock during recovery. Nothing was changed. Try again.");
      const currentClaim = claimText === undefined ? undefined : claimValue(claimText);
      const owned = await catalogOwnerEpochs(root);
      const processes = join(root, "processes.sqlite");
      // Do not create a registry for a profile with no recovery work.
      if (!currentClaim && !owned.length) {
        try { await lstat(processes); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      }
      const evidence = registry(processes);
      try {
        const orphaned = unreconciledEpochs(processes);
        const epochs = [...new Set([...owned, ...orphaned, ...(currentClaim ? [currentClaim.epoch] : [])])];
        const currentBoot = bootIdentity();
        // Validate every identity before sealing anything, including when a failed
        // replacement left a different claim from the catalog's crashed owner.
        const targets = epochs.map((epoch) => {
          const row = evidence.prepare("SELECT claim,owner,boot,recovery FROM epochs WHERE id=?").get(epoch);
          if (!row) throw unusableRecords(`server run ${epoch} is missing from processes.sqlite`);
          const onDisk = currentClaim?.epoch === epoch ? claimText : undefined;
          const archived = evidence.prepare("SELECT claim FROM recoveries WHERE epoch=?").get(epoch)?.claim;
          if (typeof row.claim !== "string" || !row.claim || typeof row.owner !== "string") throw unusableRecords(`server run ${epoch} has no saved lock or installation`);
          const text = row.claim;
          if (onDisk !== undefined && onDisk !== text) throw unusableRecords(`owner.lock differs from the saved copy for server run ${epoch}`);
          const identity = claimValue(text, epoch);
          const sameRuntime = versions ? dirname(identity.appRoot) === versions : identity.appRoot === application;
          if (!sameRuntime || row.owner !== owner) {
            throw new Error(`This server belongs to another ubipi installation: ${row.owner}. Use that installation to manage it.`);
          }
          if (typeof archived === "string" && archived !== text) throw unusableRecords(`the saved lock copies differ for server run ${epoch}`);
          const boot = bootValue(typeof row.boot === "string" ? row.boot : null);
          if (boot && currentBoot && boot.machineId !== currentBoot.machineId) throw unusableRecords(`server run ${epoch} was on another machine`);
          return { epoch, text, boot, systemdUnit: identity.systemdUnit, recovered: row.recovery !== null };
        });
        // Archive exact durable claim bytes before changing catalog ownership or
        // retiring the file. The registry is authoritative if owner.lock is missing.
        for (const target of targets) evidence.prepare("INSERT OR IGNORE INTO recoveries VALUES(?,?)").run(target.epoch, target.text);
        for (const { epoch, boot, systemdUnit: previousUnit, recovered } of targets) {
          if (recovered) continue; // Retry the catalog cleanup without reconsidering a recorded recovery.
          sealEpoch(processes, epoch);
          const deadline = performance.now() + 10000;
          for (;;) {
            const pending = inspectEpoch(processes, epoch).filter((job) => !terminal.has(job.status));
            if (!pending.length) break;
            if (systemdUnit && previousUnit === systemdUnit) {
              interruptEpoch(processes, epoch, { basis: "systemd_cleanup", unit: systemdUnit, time: new Date().toISOString() });
              break;
            }
            if (boot && currentBoot && boot.bootId !== currentBoot.bootId) {
              interruptEpoch(processes, epoch, {
                basis: "previous_boot", recordedBoot: boot, currentBoot, time: new Date().toISOString(),
              });
              break;
            }
            if (pending.some((job) => job.status === "unresolved") || performance.now() >= deadline) {
              if (options.force) {
                interruptEpoch(processes, epoch, { basis: "forced_reconcile", time: new Date().toISOString() });
                break;
              }
              const hint = !boot || !currentBoot
                ? " If this machine has rebooted since, they have stopped." : "";
              throw new LiveProcessesBlockRecovery(`Some of its commands may still be running.${hint}`, root);
            }
            await delay(50);
          }
        }
        if (!epochs.length) return;
        const recoverable = new Set(epochs.filter(epoch => epochCleanupProven(evidence, epoch)));
        const { db } = await openStorage(root, () => {}, epochs);
        try {
          db.exec("BEGIN IMMEDIATE");
          for (const epoch of epochs) for (const row of db.prepare("SELECT id,metadata FROM threads WHERE owner_epoch=?").all(epoch)) {
            const thread = JSON.parse(String(row.metadata)) as CatalogThread;
            thread.stopReason ??= recoverable.has(epoch) ? "service_shutdown" : "error";
            if (thread.stopReason === "service_shutdown") thread.reopenOnStart = true;
            delete thread.ownerEpoch;
            db.prepare("UPDATE threads SET owner_epoch=NULL,metadata=? WHERE id=?").run(JSON.stringify(thread), row.id);
          }
          db.exec("COMMIT");
          if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) throw new Error("Couldn't finish recovery because another program is using the thread database. Try again.");
        } finally { db.close(); }
        const now = await optionalJson(path);
        if (JSON.stringify(now) !== JSON.stringify(claim)) throw new Error("Another process changed the server lock, so recovery didn't finish. Try again.");
        if (claimText !== undefined) { await unlink(path); await syncDirectory(root); }
      } finally { evidence.close(); }
    } finally { lifetime.close(); }
  } finally { await unlock?.(); }
}
