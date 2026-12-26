import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { object } from "./pi-records.js";

/** A branch that a thread published, as its host last recorded it. `repo` is the project's name for the repository. */
export type ThreadBranch = { repo: string; ref: string; commit: string; merged: boolean; deleted?: true };
type Published = { sessionId: string; key: string; updatedAt: string; branch: ThreadBranch };

/** Per thread, and in what the hub accepts from a host. */
const MAX_BRANCHES = 16;
const line = (value: unknown, bytes: number): value is string => typeof value === "string" && !!value && Buffer.byteLength(value) <= bytes && !/\p{Cc}/u.test(value);

/** Branches in another host's list of threads. Anything malformed is left out. */
export function threadBranches(value: unknown): ThreadBranch[] {
  return (Array.isArray(value) ? value : []).slice(0, MAX_BRANCHES).flatMap((branch: unknown) =>
    object(branch) && line(branch.repo, 2048) && line(branch.ref, 512) && line(branch.commit, 64) && typeof branch.merged === "boolean"
      ? [{ repo: branch.repo, ref: branch.ref, commit: branch.commit, merged: branch.merged, ...(branch.deleted === true ? { deleted: true as const } : {}) }] : []);
}

/** What this host's threads published, read from the records that the workspace tool writes. They outlive the process
 * and the session. Reading costs one `stat` unless a record changed. */
export class ThreadBranches {
  private readonly directory: string;
  private readonly files = new Map<string, { version: string; published?: Published }>();
  private directoryVersion?: string;
  private sessions = new Map<string, ThreadBranch[]>();

  constructor(workspacesRoot: string) { this.directory = join(workspacesRoot, "records"); }

  /** By session, one per repository, newest first. A deleted one is listed only until the thread publishes there again. */
  read(): ReadonlyMap<string, ThreadBranch[]> {
    this.refresh();
    return this.sessions;
  }

  private refresh(): void {
    try {
      // Records are replaced by renaming, which changes the directory's time.
      const { mtimeMs, mtimeNs } = statSync(this.directory, { bigint: true });
      const version = String(mtimeNs);
      if (version === this.directoryVersion) return;
      const names = readdirSync(this.directory).filter((name) => name.endsWith(".json"));
      const present = new Set(names);
      for (const name of this.files.keys()) if (!present.has(name)) this.files.delete(name);
      for (const name of names) this.load(name);
      this.group();
      // Another change within the clock's resolution would leave the same time, so look again.
      this.directoryVersion = Date.now() - Number(mtimeMs) > 100 ? version : undefined;
    } catch { /* No workspaces yet, or a record was removed meanwhile. The next look reads again. */ }
  }

  private load(name: string): void {
    const path = join(this.directory, name);
    const { ino, mtimeNs, size } = statSync(path, { bigint: true });
    const version = `${ino}:${mtimeNs}:${size}`;
    if (this.files.get(name)?.version === version) return;
    let published: Published | undefined;
    try { published = parse(JSON.parse(readFileSync(path, "utf8"))); }
    catch { /* A damaged record is not authoritative. */ }
    this.files.set(name, { version, published });
  }

  private group(): void {
    const branches = new Map<string, Published[]>();
    for (const { published } of this.files.values()) {
      if (published) branches.set(published.key, [...branches.get(published.key) ?? [], published]);
    }
    this.sessions = new Map();
    const newest = (left: Published, right: Published) => right.updatedAt.localeCompare(left.updatedAt);
    const current = [...branches.values()].map((all): Published => {
      // Several workspaces of a thread can publish to one branch. It is merged when all of their work is.
      const open = all.filter(({ branch }) => !branch.deleted);
      const group = (open.length ? open : all).sort(newest);
      return { ...group[0]!, branch: { ...group[0]!.branch, merged: group.every(({ branch }) => branch.merged) } };
    });
    for (const { sessionId, branch } of current.sort(newest)) {
      const listed = this.sessions.get(sessionId) ?? [];
      if (listed.length < MAX_BRANCHES) this.sessions.set(sessionId, [...listed, branch]);
    }
  }
}

function parse(record: unknown): Published | undefined {
  if (!object(record) || !object(record.threadBranch) || typeof record.sourceSessionFile !== "string") return;
  const { repo, at, ref, published, attempts, updatedAt, merged, closed } = record.threadBranch;
  // Before the first answer from the remote, the branch may or may not exist there.
  const push = published ?? (Array.isArray(attempts) ? attempts.at(-1) : undefined);
  const [branch] = threadBranches([{ repo, ref, commit: object(push) ? push.commit : undefined, merged: merged === true, deleted: closed === "deleted" }]);
  if (!branch || typeof updatedAt !== "string") return;
  // Managed session files are named after their session.
  return { sessionId: basename(record.sourceSessionFile, ".jsonl"), key: [record.destinationRoot, at, branch.repo, branch.ref].join("\0"), updatedAt, branch };
}
