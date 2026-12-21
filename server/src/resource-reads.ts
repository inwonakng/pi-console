import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Dirent } from "node:fs";
import { lstat, open, opendir, realpath, stat, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { setImmediate as yieldTurn } from "node:timers/promises";
import ignore, { type Ignore } from "ignore";
import { object } from "./pi-records.js";
import { CommandError } from "./session-commands.js";

export type ResourceContext = {
  sessionFile: string;
  /** Catalog-bound identity, required for durable job resources. */
  sessionId?: string;
  cwd: string;
  workspaceRoot: string;
  workspaceId?: string;
  workspacesRoot: string;
  tempRoot: string;
  skillPaths: readonly string[];
  liveOutputPaths: readonly string[];
  check: () => void;
};

type Artifact = "brief" | "result" | "transcript" | "status" | "agent_prompt" | "patch";
type ReadInput = {
  kind: "team" | "history" | "file" | "skill" | "output" | "spawn" | "bash-job";
  jobId?: string;
  stream?: "stdout" | "stderr";
  path?: string;
  runId?: string;
  artifact?: Artifact;
  offset?: number;
  version?: string;
  view?: "transcript";
  end?: number;
};
type TextChunk = { text: string; path: string; offset: number; nextOffset: number | null; version: string; size: number; end?: number };
type FileEntry = { path: string; kind: "file" | "directory" };
type Target = { root: string; path: string; owned?: boolean; private?: boolean; followSymlinks?: boolean; deferUtf8Tail?: boolean };
type Opened = Target & { file: FileHandle; stamp: BigIntStats; canonical: string };

const CHUNK_BYTES = 64 * 1024;
const RECORD_BYTES = 16 * 1024 * 1024;
const VIEW_BYTES = 4 * 1024 * 1024;
const SCAN_BYTES = 256 * 1024 * 1024;
const DIRECTORY_ENTRIES = 10_000;
const RUNS = 256;
const SCAN_FILES = 128;
const ANCESTORS = 16;
const PAGE_SIZE = 128;
const ARTIFACTS: Record<Exclude<Artifact, "patch">, string> = {
  brief: "brief.md", result: "result.md", transcript: "transcript.jsonl", status: "status.json", agent_prompt: "subagent-prompt.md",
};
let active = 0;

function refuse(reason: string, message: string): never {
  const code = reason === "resource_payload" || reason === "resource_offset" ? "invalid_command"
    : reason === "resource_oversize" ? "resource_limit"
    : ["resource_missing", "resource_binary", "resource_type"].includes(reason) ? "resource_unavailable" : "resource_denied";
  throw new CommandError(code, `${reason}: ${message}`);
}
function changed(): never { throw new CommandError("resource_conflict", "Resource changed; restart the read at offset 0"); }
function identifier(value: unknown): value is string { return typeof value === "string" && /^[\w-]{1,128}$/.test(value); }
function pathString(value: unknown, empty = false): value is string {
  return typeof value === "string" && (empty || value.length > 0) && Buffer.byteLength(value) <= 4096
    && !/[\u0000-\u001f\u007f]/.test(value) && !value.split(/[\\/]/).includes("..");
}
function offset(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).every((key) => keys.includes(key));
}
function readInput(value: unknown): ReadInput {
  if (!exact(value, ["kind", "path", "runId", "artifact", "offset", "version", "view", "end", "jobId", "stream"])
    || typeof value.kind !== "string" || !["team", "history", "file", "skill", "output", "spawn", "bash-job"].includes(value.kind)
    || (value.path !== undefined && !pathString(value.path)) || !offset(value.offset)
    || (value.version !== undefined && (typeof value.version !== "string" || !/^[a-f0-9]{64}$/.test(value.version)))
    || (value.view !== undefined && (value.view !== "transcript" || value.kind !== "team" && (value.kind !== "spawn" || value.artifact !== "transcript")))
    || !offset(value.end) || (value.end !== undefined && value.view !== "transcript")
    || ((value.offset as number | undefined) ?? 0) > 0 && value.version === undefined) {
    refuse("resource_payload", "Invalid read payload or missing continuation version");
  }
  if (value.kind !== "bash-job" && (value.jobId !== undefined || value.stream !== undefined)) refuse("resource_payload", "Job fields require a Bash job resource");
  if (value.kind === "bash-job") {
    if (value.path !== undefined || value.runId !== undefined || value.artifact !== undefined || value.view !== undefined
      || typeof value.jobId !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(value.jobId)
      || !["stdout", "stderr"].includes(String(value.stream))) refuse("resource_payload", "Bash reads need jobId and stream only");
  } else if (value.kind === "team") {
    if (value.path !== undefined || value.runId !== undefined || value.artifact !== undefined) refuse("resource_payload", "Team board is scoped to the session");
  } else if (value.kind === "spawn") {
    if (value.path !== undefined || !identifier(value.runId)
      || typeof value.artifact !== "string" || ![...Object.keys(ARTIFACTS), "patch"].includes(value.artifact)) refuse("resource_payload", "Spawn reads need runId and artifact only");
  } else if (value.runId !== undefined || value.artifact !== undefined || (value.kind !== "history" && value.path === undefined)) {
    refuse("resource_payload", "Invalid fields for resource kind");
  }
  return value as ReadInput;
}
async function limited<T>(check: () => void, work: () => Promise<T>): Promise<T> {
  check();
  if (active >= 4) throw new CommandError("session_busy", "Resource read concurrency limit reached");
  active++;
  try {
    const result = await work();
    check();
    return result;
  } catch (error) {
    if (error instanceof CommandError) throw error;
    if (error instanceof Error && "code" in error) {
      const code = String(error.code);
      if (["ENOENT", "ENOTDIR"].includes(code)) refuse("resource_missing", "Resource does not exist");
      if (["ELOOP", "EACCES", "EPERM"].includes(code)) refuse("resource_denied", "Resource is inaccessible or a symbolic link");
      if (code === "EISDIR") refuse("resource_type", "Only regular files can be read");
    }
    throw error;
  } finally { active--; }
}
function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

/** The requested path must belong to the trusted root. Project reads and
 * completion may follow links outside it; managed resources reject links below it. */
export async function canonical(target: Target, check: () => void): Promise<string> {
  check();
  if (!pathString(target.root) || !isAbsolute(target.root) || !pathString(target.path) || !isAbsolute(target.path)) {
    refuse("resource_denied", "Resource paths must be absolute and traversal-free");
  }
  const lexicalRoot = resolve(target.root);
  const root = await realpath(lexicalRoot);
  const requested = resolve(target.path);
  // Accept either the configured trusted root or its canonical spelling.
  const base = inside(lexicalRoot, requested) ? lexicalRoot : root;
  if (!inside(base, requested)) refuse("resource_denied", "Path is outside its allowed root");
  const parts = relative(base, requested).split(sep).filter(Boolean);
  if (parts.length > 128) refuse("resource_oversize", "Path exceeds component limit");
  if (target.followSymlinks) {
    const result = await realpath(join(root, ...parts));
    check();
    return result;
  }
  let current = root;
  for (const part of parts) {
    check();
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink()) refuse("resource_denied", "Symbolic link components are not allowed");
  }
  const result = await realpath(current);
  if (result !== current || !inside(root, result)) refuse("resource_denied", "Canonical path escaped its allowed root");
  check();
  return result;
}
export function fingerprint(stamp: BigIntStats): string {
  return createHash("sha256").update([stamp.dev, stamp.ino, stamp.mode, stamp.uid, stamp.size, stamp.mtimeNs, stamp.ctimeNs].join(":")).digest("hex");
}
async function openTarget(target: Target, check: () => void, appendOnly = false): Promise<Opened> {
  const path = await canonical(target, check);
  // NONBLOCK also prevents a raced FIFO from waiting for a writer before fstat.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stamp = await file.stat({ bigint: true });
    if (!stamp.isFile()) refuse("resource_type", "Only regular files can be read");
    if (stamp.size > BigInt(Number.MAX_SAFE_INTEGER)) refuse("resource_oversize", "File is too large for byte offsets");
    if (target.owned && (process.getuid === undefined || stamp.uid !== BigInt(process.getuid()) || stamp.nlink !== 1n)) {
      refuse("resource_denied", "Resource must be single-linked and owned by the service user");
    }
    if (target.private && (stamp.mode & 0o077n)) refuse("resource_denied", "Bash job files must be private");
    const opened = { ...target, file, stamp, canonical: path };
    if (appendOnly) await appended(opened, check);
    else await unchanged(opened, check);
    return opened;
  } catch (error) { await file.close(); throw error; }
}
async function unchanged(opened: Opened, check: () => void): Promise<void> {
  check();
  if (await canonical(opened, check) !== opened.canonical
    || fingerprint(await opened.file.stat({ bigint: true })) !== fingerprint(opened.stamp)
    || fingerprint(await lstat(opened.canonical, { bigint: true })) !== fingerprint(opened.stamp)) changed();
  check();
}
/** Only transcript snapshots permit growth. Recheck the named file and descriptor,
 * including ownership/link count, while the caller verifies the captured bytes. */
async function appended(opened: Opened, check: () => void): Promise<void> {
  check();
  if (await canonical(opened, check) !== opened.canonical) changed();
  for (const stamp of [await opened.file.stat({ bigint: true }), await lstat(opened.canonical, { bigint: true })]) {
    if (!stamp.isFile() || stamp.dev !== opened.stamp.dev || stamp.ino !== opened.stamp.ino
      || stamp.mode !== opened.stamp.mode || stamp.uid !== opened.stamp.uid || stamp.nlink !== opened.stamp.nlink
      || stamp.size < opened.stamp.size) changed();
  }
  check();
}
function decode(bytes: Buffer): string {
  if (bytes.includes(0)) refuse("resource_binary", "NUL bytes are not supported");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { refuse("resource_binary", "Resource is not valid UTF-8 text"); }
}
async function readBytes(opened: Opened, start: number, length: number, check: () => void): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    check();
    const result = await opened.file.read(bytes, read, length - read, start + read);
    if (!result.bytesRead) changed();
    read += result.bytesRead;
  }
  check();
  return bytes;
}
async function chunk(target: Target, input: ReadInput, check: () => void): Promise<TextChunk> {
  const growing = input.kind === "bash-job";
  const opened = await openTarget(target, check, growing);
  try {
    const size = Number(opened.stamp.size);
    // Job logs are append-only. Identity, permissions and links are stable across
    // growth; refreshing/paging a running command must not use stale mtime/size.
    const version = growing ? createHash("sha256").update([opened.stamp.dev, opened.stamp.ino, opened.stamp.mode, opened.stamp.uid, opened.stamp.nlink].join(":")).digest("hex") : fingerprint(opened.stamp);
    if (input.version !== undefined && input.version !== version) changed();
    const start = input.offset ?? 0;
    if (start > size) refuse("resource_offset", "Offset is beyond end of file");
    const bytes = await readBytes(opened, start, Math.min(CHUNK_BYTES, size - start), check);
    let length = bytes.length;
    const atEnd = start + length === size;
    let pendingTail = false;
    if (length && (!atEnd || growing && target.deferUtf8Tail)) {
      // A running log can end between writes of one codepoint. Defer only a
      // valid incomplete suffix; malformed prefixes must still fail decoding.
      let lead = length - 1;
      while (lead >= length - 3 && lead >= 0 && (bytes[lead] & 0xc0) === 0x80) lead--;
      if (lead >= 0) {
        const first = bytes[lead];
        const expected = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 1;
        if (expected > length - lead) {
          try { new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(lead), { stream: true }); }
          catch { refuse("resource_binary", "Resource is not valid UTF-8 text"); }
          length = lead;
          pendingTail = atEnd;
        }
      }
    }
    const text = decode(bytes.subarray(0, length));
    if (growing) await appended(opened, check); else await unchanged(opened, check);
    return { text, path: growing ? `bash-job/${input.jobId}/${input.stream}` : target.followSymlinks ? resolve(target.path) : opened.canonical,
      // No continuation into an all-partial tail: automatic document readers
      // would otherwise repeat the same offset. Refresh retries those bytes.
      offset: start, nextOffset: !pendingTail && start + length < size ? start + length : null, version, size };
  } finally { await opened.file.close(); }
}
// Match spawn-transcript.read_messages: streaming message snapshots and protocol
// chatter are never rendered. Keep permission entries and all inspectable tools.
function transcriptRecord(record: unknown): boolean {
  if (!object(record)) return false;
  if (["message", "compaction", "branch_summary"].includes(String(record.type))) return true;
  if (record.type === "custom" && record.customType === "pi-permission-history") return true;
  const event = object(record.event) ? record.event : undefined;
  return !!event && ["entry_appended", "message_end", "tool_execution_start", "tool_execution_update",
    "tool_execution_end", "agent_end", "agent_settled", "child_exit"].includes(String(event.type));
}
async function transcriptView(target: Target, input: ReadInput, check: () => void): Promise<TextChunk> {
  const opened = await openTarget(target, check, true);
  try {
    // Transcripts are append-only. The version pins file identity, not size, so a
    // snapshot can be paged while the worker keeps appending; `end` bounds it.
    const size = Number(opened.stamp.size);
    const version = createHash("sha256").update([opened.stamp.dev, opened.stamp.ino, opened.stamp.mode, opened.stamp.uid, opened.stamp.nlink].join(":")).digest("hex");
    if (input.version !== undefined && input.version !== version) changed();
    if (input.end !== undefined && input.end > size) changed();
    const limit = input.end ?? size;
    const offset = input.offset ?? 0;
    if (offset > limit) refuse("resource_offset", "Offset is beyond end of transcript");
    if (offset > 0 && (await readBytes(opened, offset - 1, 1, check))[0] !== 10) {
      refuse("resource_offset", "Transcript pages must start at a JSONL record boundary");
    }
    const parts: string[] = [];
    let fragments: Buffer[] = [], recordSize = 0, viewSize = 0;
    let recordStart = offset, capturedEnd = offset, nextOffset: number | null = null;
    const captured = createHash("sha256");
    // Bound each scan, not the transcript's total size. Never split a record;
    // one record may exceed the 4 MiB page target, up to the 16 MiB record cap.
    const scanEnd = Math.min(limit, offset + SCAN_BYTES);
    scan: for (let position = offset; position < scanEnd; position += CHUNK_BYTES) {
      const block = await readBytes(opened, position, Math.min(CHUNK_BYTES, limit - position), check);
      captured.update(block);
      capturedEnd = position + block.length;
      let start = 0;
      for (;;) {
        const end = block.indexOf(10, start);
        const fragment = block.subarray(start, end === -1 ? block.length : end);
        recordSize += fragment.length;
        if (recordSize > RECORD_BYTES) refuse("resource_oversize", "JSONL record exceeds 16 MiB");
        fragments.push(fragment);
        if (end === -1) break;
        const bytes = Buffer.concat(fragments, recordSize);
        fragments = []; recordSize = 0;
        if (bytes.length) {
          const text = decode(bytes);
          let record: unknown;
          try { record = JSON.parse(text); }
          catch { refuse("resource_metadata", "Invalid JSONL record in transcript"); }
          if (input.kind === "team" || transcriptRecord(record)) {
            if (parts.length && viewSize + bytes.length + 1 > VIEW_BYTES) {
              nextOffset = recordStart;
              break scan;
            }
            viewSize += bytes.length + 1;
            parts.push(text + "\n");
          }
        }
        start = end + 1;
        recordStart = position + start;
        if (viewSize >= VIEW_BYTES) {
          nextOffset = recordStart < limit ? recordStart : null;
          break scan;
        }
      }
      await yieldTurn(); check();
    }
    if (nextOffset === null && capturedEnd < limit) nextOffset = recordStart;
    // An unfinished EOF tail (including split UTF-8) is not yet a record; `end`
    // reports the record boundary where this page stopped.
    // Verify the captured page extent was not rewritten during this read.
    const verified = createHash("sha256");
    for (let position = offset; position < capturedEnd; position += CHUNK_BYTES) {
      verified.update(await readBytes(opened, position, Math.min(CHUNK_BYTES, capturedEnd - position), check));
      await yieldTurn(); check();
    }
    if (captured.digest("hex") !== verified.digest("hex")) changed();
    await appended(opened, check);
    return { text: parts.join(""), path: opened.canonical, offset, nextOffset, version, size, end: recordStart };
  } finally { await opened.file.close(); }
}
export async function metadata(target: Target, check: () => void, budget: { bytes: number }): Promise<Record<string, unknown>> {
  const opened = await openTarget({ ...target, owned: true }, check);
  try {
    if (opened.stamp.size > BigInt(RECORD_BYTES) || budget.bytes + Number(opened.stamp.size) > RECORD_BYTES) {
      refuse("resource_oversize", "Resource metadata exceeds the aggregate 16 MiB read budget");
    }
    budget.bytes += Number(opened.stamp.size);
    const bytes = await readBytes(opened, 0, Number(opened.stamp.size), check);
    await yieldTurn(); check();
    let value: unknown;
    try { value = JSON.parse(decode(bytes)); }
    catch (error) { if (error instanceof CommandError) throw error; refuse("resource_metadata", "Invalid resource metadata JSON"); }
    if (!object(value)) refuse("resource_metadata", "Resource metadata must be an object");
    await unchanged(opened, check);
    return value;
  } finally { await opened.file.close(); }
}

class Provenance {
  private readonly runs = new Map<string, Promise<Record<string, unknown> | undefined>>();
  private readonly metadataBudget = { bytes: 0 };
  constructor(private readonly context: ResourceContext) {}

  async run(id: string, ancestors: readonly string[] = []): Promise<Record<string, unknown> | undefined> {
    this.context.check();
    if (!identifier(id)) refuse("resource_denied", "Invalid run identifier");
    if (ancestors.includes(id) || ancestors.length >= ANCESTORS) refuse("resource_provenance", "Run ancestry is cyclic or too deep");
    let pending = this.runs.get(id);
    if (!pending) {
      pending = this.validateRun(id, [...ancestors, id]);
      this.runs.set(id, pending);
    }
    return pending;
  }

  private async validateRun(id: string, ancestors: readonly string[]): Promise<Record<string, unknown> | undefined> {
    const { context } = this;
    let status: Record<string, unknown>;
    const target = { root: context.workspacesRoot, path: join(context.workspacesRoot, "runs", id, "status.json") };
    try {
      try { status = await metadata(target, context.check, this.metadataBudget); }
      catch (error) {
        // Status is atomically replaced as the worker progresses. Retry that
        // small provenance read once, never the growing transcript or all files.
        if (!(error instanceof CommandError) || error.code !== "resource_conflict") throw error;
        status = await metadata(target, context.check, this.metadataBudget);
      }
    } catch (error) { if (missing(error)) return; throw error; }
    if (status.runId !== id || !pathString(status.parentSessionFile) || !isAbsolute(status.parentSessionFile)) return;
    if (await this.sameSession(status.parentSessionFile, context.sessionFile)) return status;
    const runsRoot = join(context.workspacesRoot, "runs");
    const canonicalRuns = await realpath(runsRoot);
    const parent = resolve(status.parentSessionFile);
    const root = inside(resolve(runsRoot), parent) ? resolve(runsRoot) : canonicalRuns;
    if (!inside(root, parent)) return;
    const parts = relative(root, parent).split(sep);
    if (parts.length < 3 || !identifier(parts[0]) || parts[1] !== "sessions" || !parent.endsWith(".jsonl")) return;
    if (!await this.run(parts[0], ancestors)) return;
    // A nested run's session parent must be an actual regular, user-owned file
    // below that validated ancestor's sessions directory, not a frontend path.
    const opened = await openTarget({ root: context.workspacesRoot, path: parent, owned: true }, context.check);
    await opened.file.close();
    return status;
  }

  async sameSession(left: string, right: string): Promise<boolean> {
    if (!pathString(left) || !isAbsolute(left) || !pathString(right) || !isAbsolute(right)) return false;
    // Only compare against the trusted session's spellings; never canonicalize
    // an unrelated supplied parent and accidentally grant it session authority.
    const managed = await canonical({ root: dirname(right), path: right }, this.context.check);
    return resolve(left) === resolve(right) || resolve(left) === managed;
  }

  async patch(id: string, status: Record<string, unknown>): Promise<Target> {
    const { context } = this;
    const worktree = object(status.worktree) ? status.worktree : undefined;
    const workspaceId = status.workspaceId ?? worktree?.workspaceId;
    if (!identifier(workspaceId) || (worktree && worktree.workspaceId !== workspaceId)) {
      refuse("resource_provenance", "Run has no validated patch workspace");
    }
    const expected = join(context.workspacesRoot, "artifacts", workspaceId, "result.patch");
    let record: Record<string, unknown> | undefined;
    try { record = await metadata({ root: context.workspacesRoot, path: join(context.workspacesRoot, "records", `${workspaceId}.json`) }, context.check, this.metadataBudget); }
    catch (error) { if (!missing(error)) throw error; }
    if (record) {
      if (record.version !== 1 || record.id !== workspaceId || record.kind !== "child" || record.runId !== id
        || typeof record.sourceSessionFile !== "string" || !await this.sameSession(record.sourceSessionFile, String(status.parentSessionFile))
        || record.resultPatchPath !== expected) refuse("resource_provenance", "Patch workspace relation does not match this run");
    } else {
      // Deleted workspace records can leave generated recovery metadata in the
      // same validated run. Require both published forms and the fixed filename.
      if (!worktree || worktree.retained !== true || status.workspaceId !== workspaceId
        || status.patchPath !== expected || worktree.patchPath !== expected || !workspaceId.startsWith("child-")
        || !["completed", "failed", "aborted"].includes(String(status.status))) {
        refuse("resource_provenance", "Retained patch provenance is uncertain");
      }
    }
    return { root: context.workspacesRoot, path: expected, owned: true };
  }
}
function missing(error: unknown): boolean { return error instanceof Error && "code" in error && error.code === "ENOENT"; }

type ScanBudget = { bytes: number; files: number };
async function scanJsonl(target: Target, budget: ScanBudget, check: () => void, visit: (record: unknown) => boolean): Promise<boolean> {
  if (++budget.files > SCAN_FILES) refuse("resource_oversize", "Output discovery exceeds file scan limit");
  const opened = await openTarget({ ...target, owned: true }, check);
  try {
    const size = Number(opened.stamp.size);
    if (budget.bytes + size > SCAN_BYTES) refuse("resource_oversize", "Output discovery exceeds 256 MiB scan limit");
    budget.bytes += size;
    let fragments: Buffer[] = [];
    let recordSize = 0;
    const parse = async (): Promise<boolean> => {
      const bytes = Buffer.concat(fragments, recordSize);
      fragments = []; recordSize = 0;
      await yieldTurn(); check();
      if (!bytes.length) return false;
      let value: unknown;
      try { value = JSON.parse(decode(bytes)); }
      catch (error) { if (error instanceof CommandError) throw error; refuse("resource_metadata", "Invalid JSONL record in managed history"); }
      return visit(value);
    };
    for (let position = 0; position < size; position += CHUNK_BYTES) {
      check();
      const block = await readBytes(opened, position, Math.min(CHUNK_BYTES, size - position), check);
      let start = 0;
      for (let end = block.indexOf(10); ; end = block.indexOf(10, start)) {
        const limit = end === -1 ? block.length : end;
        const fragment = block.subarray(start, limit);
        recordSize += fragment.length;
        if (recordSize > RECORD_BYTES) refuse("resource_oversize", "JSONL record exceeds 16 MiB");
        fragments.push(fragment);
        if (end === -1) break;
        if (await parse()) { await unchanged(opened, check); return true; }
        start = end + 1;
      }
      await yieldTurn(); check();
    }
    // Pi appends complete newline-terminated records. A live partial tail grants
    // no authority until its newline arrives, but still counts toward the limit.
    await unchanged(opened, check);
    return false;
  } finally { await opened.file.close(); }
}
/** Historical review pins must come from a workspace result in this managed history,
 * never arbitrary frontend repository/revision inputs. */
export async function historicalWorkspaceReview(context: ResourceContext, workspaceId: string, before: string, after: string): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | undefined;
  await scanJsonl({ root: dirname(context.sessionFile), path: context.sessionFile }, { bytes: 0, files: 0 }, context.check, (record) => {
    if (!object(record) || record.type !== "message" || !object(record.message) || record.message.role !== "toolResult" || record.message.toolName !== "workspace" || !object(record.message.details)) return false;
    const details = record.message.details, review = details.integrationReview;
    if (details.id !== workspaceId || !object(review) || review.before !== before || review.after !== after
      || !(["applied", "none"].includes(String(details.integration)) || details.integration === "failed" && review.applied === true)) return false;
    found = details; return true;
  });
  if (!found) refuse("resource_denied", "Historical review comparison has no managed workspace result");
  return found;
}
function outputReference(record: unknown, path: string): boolean {
  if (!object(record)) return false;
  const matches = (details: unknown): boolean => object(details) && details.fullOutputPath === path;
  if (record.type === "message" && object(record.message)) {
    if (record.message.role === "toolResult" && matches(record.message.details)) return true;
    if (record.message.role === "bashExecution" && record.message.fullOutputPath === path) return true;
  }
  const event = object(record.event) ? record.event : undefined;
  if (!event) return false;
  if ((event.type === "tool_execution_end" || event.type === "tool_execution_update")) {
    const result = event.type === "tool_execution_end" ? event.result : event.partialResult;
    if (object(result) && matches(result.details)) return true;
  }
  return (event.type === "message_end" || event.type === "message_update") && object(event.message)
    && (event.message.role === "toolResult" && matches(event.message.details)
      || event.message.role === "bashExecution" && event.message.fullOutputPath === path);
}

async function directoryEntries(target: Target, check: () => void, include?: (entry: Dirent) => boolean): Promise<{ path: string; entries: Dirent[] }> {
  const path = await canonical(target, check);
  const before = await lstat(path, { bigint: true });
  if (!before.isDirectory()) refuse("resource_type", "Completion path must be a directory");
  const directory = await opendir(path, { bufferSize: 32 });
  const entries: Dirent[] = [];
  let visited = 0;
  try {
    for (;;) {
      check();
      const entry = await directory.read();
      if (!entry) break;
      if (!include || include(entry)) {
        if (entries.length >= DIRECTORY_ENTRIES) refuse("resource_oversize", "Directory exceeds 10000 entry scan limit");
        entries.push(entry);
      }
      if (++visited % 128 === 0) { await yieldTurn(); check(); }
    }
  } finally { await directory.close(); }
  if (await canonical(target, check) !== path || fingerprint(await lstat(path, { bigint: true })) !== fingerprint(before)) changed();
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { path, entries };
}
async function authorizeOutput(context: ResourceContext, path: string, provenance: Provenance): Promise<Target> {
  if (!isAbsolute(path)) refuse("resource_denied", "Output references must be absolute");
  const target = { root: context.tempRoot, path, owned: true };
  await canonical(target, context.check);
  if (context.liveOutputPaths.includes(path)) return target;
  const budget = { bytes: 0, files: 0 };
  const visit = (record: unknown): boolean => outputReference(record, path);
  if (await scanJsonl({ root: dirname(context.sessionFile), path: context.sessionFile }, budget, context.check, visit)) return target;
  let runs: Awaited<ReturnType<typeof directoryEntries>>;
  try { runs = await directoryEntries({ root: context.workspacesRoot, path: join(context.workspacesRoot, "runs") }, context.check); }
  catch (error) { if (missing(error)) refuse("resource_denied", "Output has no managed fullOutputPath reference"); throw error; }
  const candidates = runs.entries.filter((entry) => entry.isDirectory() && identifier(entry.name));
  if (candidates.length > RUNS) refuse("resource_oversize", "Output discovery exceeds 256 run limit");
  for (const entry of candidates) {
    context.check();
    if (!await provenance.run(entry.name)) continue;
    try {
      if (await scanJsonl({ root: context.workspacesRoot, path: join(context.workspacesRoot, "runs", entry.name, "transcript.jsonl") }, budget, context.check, visit)) return target;
    } catch (error) { if (!missing(error)) throw error; }
  }
  refuse("resource_denied", "Output has no managed fullOutputPath reference");
}

/** Fixed-layout durable logs, authorized from the managed session header and
 * immutable side-owner manifests. No requested filesystem path is accepted. */
async function bashJobTarget(context: ResourceContext, jobId: string, stream: "stdout" | "stderr"): Promise<Target> {
  const check = context.check;
  const session = await openTarget({ root: dirname(context.sessionFile), path: context.sessionFile, owned: true }, check, true);
  let sessionId: string;
  try {
    const bytes = await readBytes(session, 0, Math.min(64 * 1024, Number(session.stamp.size)), check);
    const newline = bytes.indexOf(10);
    if (newline < 0) refuse("resource_metadata", "Missing managed session header");
    const header: unknown = JSON.parse(decode(bytes.subarray(0, newline)));
    if (!object(header) || header.type !== "session" || typeof header.id !== "string" || !header.id) refuse("resource_metadata", "Invalid managed session identity");
    if (header.id !== context.sessionId) refuse("resource_denied", "Managed Bash session identity changed");
    sessionId = header.id;
    await appended(session, check);
  } finally { await session.file.close(); }
  const base = dirname(session.canonical);
  const budget = { bytes: 0 };
  const privateDir = async (path: string) => {
    await canonical({ root: base, path }, check);
    const stamp = await lstat(path);
    if (!stamp.isDirectory() || stamp.uid !== process.getuid?.() || (stamp.mode & 0o077)) refuse("resource_denied", "Bash job directories must be private and service-owned");
  };
  const candidates: Target[] = [];
  const candidate = async (root: string, ownerId: string) => {
    const path = join(root, `${jobId}.json`);
    try {
      let meta: Record<string, unknown>;
      try { meta = await metadata({ root: base, path, private: true }, check, budget); }
      catch (error) {
        if (!(error instanceof CommandError) || error.code !== "resource_conflict") throw error;
        meta = await metadata({ root: base, path, private: true }, check, budget);
      }
      if (meta.version !== 1 || meta.sessionId !== ownerId || meta.jobId !== jobId) refuse("resource_denied", "Bash job metadata owner mismatch");
      candidates.push({ root: base, path: join(root, `${jobId}.${stream}`), owned: true, private: true,
        deferUtf8Tail: meta.state === "starting" || meta.state === "running" });
    } catch (error) {
      if (!(error instanceof CommandError && error.code === "resource_unavailable" && error.message.startsWith("resource_missing:")) && !missing(error)) throw error;
    }
  };
  const mainContainer = join(base, ".bash-jobs");
  const main = join(mainContainer, createHash("sha256").update(sessionId).digest("hex"));
  try { await privateDir(mainContainer); await privateDir(main); await candidate(main, sessionId); }
  catch (error) { if (!missing(error)) throw error; }
  const sides = `${session.canonical}.side-jobs`;
  try {
    await privateDir(sides);
    const entries = await directoryEntries({ root: base, path: sides }, check);
    if (entries.entries.length > 256) refuse("resource_oversize", "Too many retained side owners");
    for (const entry of entries.entries) {
      if (!/^[a-f0-9]{64}$/.test(entry.name)) refuse("resource_denied", "Invalid retained side owner directory");
      const root = join(sides, entry.name);
      await privateDir(root);
      const manifest = await metadata({ root: base, path: join(root, "owner.json"), private: true }, check, budget);
      if (manifest.version !== 1 || manifest.parentSessionFile !== session.canonical || manifest.parentSessionId !== sessionId
        || typeof manifest.sessionId !== "string" || !manifest.sessionId
        || createHash("sha256").update(manifest.sessionId).digest("hex") !== entry.name) refuse("resource_denied", "Retained side owner does not belong to this parent");
      await candidate(root, manifest.sessionId);
    }
  } catch (error) { if (!missing(error)) throw error; }
  if (candidates.length !== 1) refuse("resource_denied", candidates.length ? "Ambiguous Bash job identity" : "Bash job does not belong to this session");
  return candidates[0];
}

export async function readResource(context: ResourceContext, input: unknown): Promise<TextChunk> {
  return limited(context.check, async () => {
    const request = readInput(input);
    const provenance = new Provenance(context);
    let target: Target;
    switch (request.kind) {
      case "team": {
        const key = createHash("sha256").update(context.sessionFile).digest("hex");
        target = { root: context.workspacesRoot, path: join(context.workspacesRoot, "teams", key + ".jsonl"), owned: true };
        break;
      }
      case "history":
        if (request.path !== undefined && request.path !== context.sessionFile) refuse("resource_denied", "History path must be the managed session file");
        target = { root: dirname(context.sessionFile), path: context.sessionFile, owned: true };
        break;
      case "file":
        target = { root: context.workspaceRoot, path: resolve(context.cwd, request.path!), followSymlinks: true };
        break;
      case "skill":
        if (!context.skillPaths.includes(request.path!)) refuse("resource_denied", "Skill is not in the discovered skill allowlist");
        target = { root: dirname(request.path!), path: request.path! };
        break;
      case "output": target = await authorizeOutput(context, request.path!, provenance); break;
      case "bash-job": target = await bashJobTarget(context, request.jobId!, request.stream!); break;
      case "spawn": {
        const status = await provenance.run(request.runId!);
        if (!status) refuse("resource_denied", "Run does not belong to the managed conversation");
        target = request.artifact === "patch" ? await provenance.patch(request.runId!, status)
          : { root: context.workspacesRoot, path: join(context.workspacesRoot, "runs", request.runId!, ARTIFACTS[request.artifact! as Exclude<Artifact, "patch">]), owned: true };
        break;
      }
    }
    return request.view === "transcript" ? transcriptView(target, request, context.check) : chunk(target, request, context.check);
  });
}

/** Completion follows links but preserves the requested spelling for suggestions.
 * Broken, looping or inaccessible links must not hide other directory entries. */
async function completionEntries(path: string, check: () => void, include?: (entry: Dirent) => boolean): Promise<{ path: string; canonical: string; entries: { name: string; kind: FileEntry["kind"] }[] }> {
  const listed = await directoryEntries({ root: sep, path, followSymlinks: true }, check, include);
  const entries: { name: string; kind: FileEntry["kind"] }[] = [];
  for (const entry of listed.entries) {
    check();
    try {
      const info = entry.isSymbolicLink() ? await stat(join(listed.path, entry.name)) : entry;
      if (info.isDirectory() || info.isFile()) entries.push({ name: entry.name, kind: info.isDirectory() ? "directory" : "file" });
    } catch (error) {
      if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(String(error.code))) continue;
      throw error;
    }
  }
  check();
  return { path: resolve(path), canonical: listed.path, entries };
}

/** Resolve home paths on this owner, never against the frontend's filesystem.
 * Entries are absolute child directory paths; no file names or contents escape. */
export async function completeDirectory(input: unknown, check: () => void): Promise<{ path: string; entries: string[]; nextOffset: number | null }> {
  return limited(check, async () => {
    if (!exact(input, ["path", "offset"]) || !pathString(input.path) || !offset(input.offset)) {
      refuse("resource_payload", "Directory completion requires an absolute or ~/ path and optional offset");
    }
    const expanded = input.path === "~" ? homedir()
      : input.path.startsWith("~/") ? join(homedir(), input.path.slice(2)) : input.path;
    if (!isAbsolute(expanded)) refuse("resource_payload", "Directory must be absolute or start with ~/");
    const { path, entries } = await completionEntries(expanded, check);
    const directories = entries.filter((entry) => entry.kind === "directory");
    const start = (input.offset as number | undefined) ?? 0;
    if (start > directories.length) refuse("resource_offset", "Completion offset is beyond the directory page");
    const page = directories.slice(start, start + PAGE_SIZE).map((entry) => join(path, entry.name));
    return { path, entries: page, nextOffset: start + page.length < directories.length ? start + page.length : null };
  });
}

const COMPLETION_FILES = 50_000;
const COMPLETION_BYTES = 8 * 1024 * 1024;
const COMPLETION_TTL = 5000;
const IGNORED_COMPLETION_DIRS = new Set([
  ".git", ".venv", "venv", "node_modules", "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache",
  ".tox", "dist", "build", "target", ".next", ".turbo", ".cache",
]);
type FileIndex = { path: string; entries: FileEntry[]; truncated: boolean; truncationReason?: string };
type CompletionIgnore = { base: string; rules: Ignore };

async function completionIgnore(directory: string, check: () => void): Promise<CompletionIgnore[]> {
  check();
  let file: FileHandle | undefined;
  try {
    // Like Git, do not follow a symlink used as an ignore file.
    file = await open(join(directory, ".gitignore"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) return [];
    if (info.size > COMPLETION_BYTES) refuse("resource_oversize", ".gitignore exceeds 8 MiB scan limit");
    const buffer = Buffer.alloc(info.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      check();
      const read = await file.read(buffer, bytes, buffer.length - bytes, null);
      if (!read.bytesRead) break;
      bytes += read.bytesRead;
    }
    if (bytes > info.size) changed();
    return [{ base: directory, rules: ignore({ ignorecase: false }).add(buffer.toString("utf8", 0, bytes)) }];
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(String(error.code))) return [];
    throw error;
  } finally { await file?.close(); }
}

async function ancestorCompletionIgnores(root: string, check: () => void): Promise<CompletionIgnore[]> {
  const ancestors: string[] = [];
  for (let directory = root; ; directory = dirname(directory)) {
    check();
    ancestors.push(directory);
    try { await lstat(join(directory, ".git")); break; }
    catch (error) {
      if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(String(error.code)))) throw error;
    }
    if (dirname(directory) === directory) break;
  }
  const rules: CompletionIgnore[] = [];
  // The root's own rules are loaded by the scan, along with nested rules.
  for (const directory of ancestors.reverse().slice(0, -1)) rules.push(...await completionIgnore(directory, check));
  return rules;
}

function ignoredCompletion(path: string, directory: boolean, ignores: CompletionIgnore[]): boolean {
  let ignored = false;
  for (const { base, rules } of ignores) {
    const result = rules.test(relative(base, path).split(sep).join("/") + (directory ? "/" : ""));
    if (result.ignored || result.unignored) ignored = result.ignored;
  }
  return ignored;
}

const fileIndexes = new Map<string, { time: number; result: Promise<FileIndex> }>();
type CompletionContext = Pick<ResourceContext, "cwd" | "workspaceRoot" | "check">;

async function scanCompletionFiles(context: CompletionContext): Promise<FileIndex> {
  await canonical({ root: context.workspaceRoot, path: context.cwd, followSymlinks: true }, context.check);
  const root = resolve(context.cwd);
  const entries: FileEntry[] = [];
  const directories = [{ path: root, relative: "", ancestors: new Set<string>(), ignores: await ancestorCompletionIgnores(root, context.check) }];
  let visited = 0, bytes = 0;
  let truncationReason: string | undefined;
  for (const directory of directories) {
    context.check();
    let children: Awaited<ReturnType<typeof completionEntries>>;
    let ignores: CompletionIgnore[];
    try {
      ignores = [...directory.ignores, ...await completionIgnore(directory.path, context.check)];
      children = await completionEntries(directory.path, context.check, (entry) => {
        if (entry.isDirectory() && IGNORED_COMPLETION_DIRS.has(entry.name)) return false;
        return !ignoredCompletion(join(directory.path, entry.name), entry.isDirectory(), ignores);
      });
    }
    catch (error) {
      // A missing or inaccessible subtree must not hide the rest of the project.
      if (directory.path === root) throw error;
      if (error instanceof CommandError && ["resource_unavailable", "resource_denied", "resource_conflict", "resource_limit"].includes(error.code)) {
        if (error.code === "resource_limit") truncationReason ??= `${directory.relative}: ${error.message}`;
        continue;
      }
      if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(String(error.code))) continue;
      throw error;
    }
    // Track ancestors per path: two aliases of one directory should both be
    // searchable, while a link back to a parent must not recurse forever.
    if (directory.ancestors.has(children.canonical)) continue;
    const ancestors = new Set(directory.ancestors).add(children.canonical);
    for (const child of children.entries) {
      context.check();
      const isDirectory = child.kind === "directory";
      if (isDirectory && IGNORED_COMPLETION_DIRS.has(child.name)) continue;
      const absolute = join(directory.path, child.name);
      // Symlink directories get their directory-only rules after stat resolution.
      if (ignoredCompletion(absolute, isDirectory, ignores)) continue;
      if (++visited > COMPLETION_FILES) return { path: root, entries, truncated: true, truncationReason: "Project exceeds 50,000 non-ignored entry scan limit" };
      const path = directory.relative + child.name + (isDirectory ? sep : "");
      if (!pathString(path)) continue;
      bytes += Buffer.byteLength(path);
      if (bytes > COMPLETION_BYTES) return { path: root, entries, truncated: true, truncationReason: "Project path names exceed 8 MiB scan limit" };
      entries.push({ path, kind: child.kind });
      if (isDirectory) directories.push({ path: absolute, relative: path, ancestors, ignores });
    }
  }
  return { path: root, entries, truncated: truncationReason !== undefined, truncationReason };
}

async function completionIndex(context: CompletionContext): Promise<FileIndex> {
  const key = JSON.stringify([context.workspaceRoot, context.cwd]);
  let cached = fileIndexes.get(key);
  if (!cached || Date.now() - cached.time >= COMPLETION_TTL) {
    // Bound retained indexes as well as each individual scan.
    fileIndexes.delete(key);
    if (fileIndexes.size >= 4) fileIndexes.delete(fileIndexes.keys().next().value!);
    cached = { time: Date.now(), result: scanCompletionFiles(context) };
    fileIndexes.set(key, cached);
  }
  try {
    const result = await cached.result;
    context.check();
    return result;
  } catch (error) {
    if (fileIndexes.get(key) === cached) fileIndexes.delete(key);
    throw error;
  }
}

/** Empty prefix supplies the recursive project index for frontend fuzzy matching.
 * Explicit paths list one owner directory, including outside the workspace.
 * This grants filename discovery only; project reads still require a path in
 * the workspace, which may lead through a symlink to an external target. */
export async function completeFiles(context: CompletionContext, input: unknown): Promise<{ path: string; entries: FileEntry[]; nextOffset: number | null; truncated: boolean; truncationReason?: string }> {
  return limited(context.check, async () => {
    if (!exact(input, ["prefix", "offset"]) || typeof input.prefix !== "string"
      || Buffer.byteLength(input.prefix) > 4096 || /[\u0000-\u001f\u007f]/.test(input.prefix) || !offset(input.offset)) {
      refuse("resource_payload", "File completion requires prefix and optional offset");
    }
    let result: FileIndex;
    if (input.prefix === "") result = await completionIndex(context);
    else {
      const home = input.prefix === "~" || input.prefix.startsWith(`~${sep}`);
      const expanded = home ? join(homedir(), input.prefix.slice(1)) : resolve(context.cwd, input.prefix);
      const directory = input.prefix === "~" || input.prefix.endsWith(sep) ? expanded : dirname(expanded);
      const listed = await completionEntries(directory, context.check);
      const parent = input.prefix === "~" ? `~${sep}` : input.prefix.slice(0, input.prefix.lastIndexOf(sep) + 1);
      result = { path: listed.path, truncated: false, entries: listed.entries
        .map((entry) => ({ path: parent + entry.name + (entry.kind === "directory" ? sep : ""), kind: entry.kind })) };
    }
    const start = (input.offset as number | undefined) ?? 0;
    if (start > result.entries.length) refuse("resource_offset", "Completion offset is beyond the file page");
    // The bounded project index fits one response, avoiding a round trip per directory/page on remote hosts.
    const page = result.entries.slice(start, input.prefix === "" ? undefined : start + 2048);
    return { path: result.path, entries: page, nextOffset: start + page.length < result.entries.length ? start + page.length : null, truncated: result.truncated, truncationReason: result.truncationReason };
  });
}
