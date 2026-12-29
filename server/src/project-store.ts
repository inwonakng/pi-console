import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseYaml, updateYaml } from "../../pi/extensions/shared/project-yaml.mjs";
import { replacePrivateFile, syncDirectory } from "./catalog-storage.js";
import { INSTRUCTIONS_BYTES, projectDefinition, validMemoryName, validProjectId, type ProjectDefinition, type ProjectEdit, type ProjectRepo } from "./project-definition.js";
import { object } from "./pi-records.js";
import { CommandError } from "./thread-commands.js";
import { ProjectRepositories } from "./project-repositories.js";
import type { ProjectMirror } from "./project-thread-requests.js";

const DEFINITION_BYTES = 64 * 1024;
const MEMORY_BYTES = 64 * 1024;
const SUMMARY_BYTES = 512;
const INDEX_LINES = 200;
const INDEX_BYTES = 25 * 1024;
/** JSON-encoded, so that a mirror request always fits MAX_REQUEST. */
const MEMORY_TOTAL_BYTES = 1024 * 1024;
const MEMORY_ERRORS = 20;
const SCAN_MS = 2000;
/** On a mirror: the hub's contentRevision, present only while the copy is complete. */
const MIRROR_FILE = ".mirror";

type Memory = { name: string; summary: string; digest: string; bytes: number };
type Content = {
  definition: ProjectDefinition;
  source: string;
  instructions: string;
  memories: Memory[];
  /** Files left out of the index. They never block the project. */
  memoryErrors: string[];
  /** project.yaml and INSTRUCTIONS.md: what a user's edit is based on. */
  revision: string;
  /** Everything a mirror holds, including memory. */
  contentRevision: string;
};
export type Project = ProjectDefinition & {
  projectId: string;
  revision: string;
  contentRevision: string;
  instructions: string;
  memories: { name: string; summary: string }[];
  memoryErrors?: string[];
};
export type ProjectSummary = { id: string; name: string; color: string; repos: ProjectRepo[]; archived?: true; memoryErrors?: string[] }
  | { id: string; error: string };

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missing = (error: unknown): boolean => object(error) && error.code === "ENOENT";
const unavailable = (message: string) => new CommandError("resource_unavailable", message);
const encodedBytes = (content: string): number => Buffer.byteLength(JSON.stringify(content));
const indexText = (memories: { name: string; summary: string }[]): string => memories.map(({ name, summary }) => `- [${name}](${name}.md): ${summary}\n`).join("");

// Catppuccin Frappé accents without red, which already means error.
const PROJECT_PALETTE = ["#f2d5cf", "#eebebe", "#f4b8e4", "#ca9ee6", "#ea999c", "#ef9f76", "#e5c890",
  "#a6d189", "#81c8be", "#99d1db", "#85c1dc", "#8caaee", "#babbf1"];

/** A random palette color among the least used. */
function leastUsedColor(used: string[]): string {
  const counts = new Map(PROJECT_PALETTE.map((color) => [color, 0]));
  for (const color of used) {
    if (counts.has(color)) counts.set(color, counts.get(color)! + 1);
  }
  const fewest = Math.min(...counts.values());
  const choices = PROJECT_PALETTE.filter((color) => counts.get(color) === fewest);
  return choices[Math.floor(Math.random() * choices.length)]!;
}

function memorySummary(content: string): string | undefined {
  const summary = content.split("\n", 1)[0]!.replace(/^#+\s+/, "").trim();
  return summary && Buffer.byteLength(summary) <= SUMMARY_BYTES && !/\p{Cc}/u.test(summary) ? summary : undefined;
}

/** Read a hand-editable file. Missing is undefined; links and special files are refused. */
async function readText(path: string, label: string, limit: number): Promise<string | undefined> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (missing(error)) return;
    throw object(error) && error.code === "ELOOP" ? unavailable(`${label} must not be a symbolic link`) : error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw unavailable(`${label} must be a regular file owned by this user`);
    if (stat.size > limit) throw unavailable(`${label} exceeds ${limit / 1024} KiB`);
    const bytes = await file.readFile();
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw unavailable(`${label} is not valid UTF-8`); }
  } finally { await file.close(); }
}

/** Hand-made directories may have any mode: the service root already keeps others out. */
async function ownDirectory(path: string, label: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw unavailable(`${label} must be a directory owned by this user, not a link`);
}

async function ensureDirectory(path: string, label: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); await syncDirectory(dirname(path)); }
  catch (error) { if (!object(error) || error.code !== "EEXIST") throw error; }
  await ownDirectory(path, label);
}

/** Project files under one host's service root. Only the hub changes them; other hosts hold its copy.
 * Reads go back to disk, so hand edits take effect without a restart. */
export class ProjectStore {
  private readonly cache = new Map<string, { signature: string; content: Content } | { signature: string; error: Error }>();
  private work: Promise<unknown> = Promise.resolve();
  private scanning?: Promise<void>;
  private scannedAt = -Infinity;
  private scanFailure?: string;

  readonly repositories: ProjectRepositories;
  private readonly root: string;
  private isHub = false;
  get hub(): boolean { return this.isHub; }

  constructor(serviceRoot: string) {
    this.root = join(serviceRoot, "projects");
    this.repositories = new ProjectRepositories(join(serviceRoot, "repositories"));
  }

  disableHub(): void { this.isHub = false; this.scannedAt = -Infinity; this.cache.clear(); }

  enableHub(): Promise<void> {
    this.isHub = true;
    return this.refresh();
  }

  /** From the last scan. A malformed project is listed with its error. */
  summaries(): ProjectSummary[] {
    return [...this.cache].sort(([left], [right]) => left < right ? -1 : 1).map(([id, entry]) => {
      if ("error" in entry) return { id, error: entry.error.message.slice(0, 512) };
      const { definition: { name, color, repos, archived }, memoryErrors } = entry.content;
      return { id, name, color, repos, ...(archived ? { archived } : {}), ...(memoryErrors.length ? { memoryErrors } : {}) };
    });
  }

  /** From the last scan: the readable projects and what a mirror of each should hold. */
  revisions(): Map<string, { contentRevision: string; archived: boolean }> {
    return new Map([...this.cache].flatMap(([id, entry]) => "error" in entry ? []
      : [[id, { contentRevision: entry.content.contentRevision, archived: !!entry.content.definition.archived }]]));
  }

  /** False only after a complete scan: an unreadable project still exists. */
  exists(id: string): boolean { return !!this.scanFailure || this.cache.has(id); }

  /** Whether there may be any project, including malformed and archived ones. */
  get any(): boolean { return !!this.scanFailure || this.cache.size > 0; }

  /** Everything `project.mirror` sends. */
  mirrorContent(id: string): Promise<ProjectMirror> {
    return this.serial(async () => {
      const { definition, instructions, memories, contentRevision } = await this.load(id);
      const contents = [];
      for (const { name, digest: expected } of memories) {
        const content = await this.memory(id, name);
        if (digest(content) !== expected) throw new Error("A memory changed while it was read");
        contents.push({ name, content });
      }
      return { projectId: id, contentRevision, content: { definition, instructions, memories: contents } };
    });
  }

  /** Pick up hand edits. Never rejects: summaries must keep flowing. */
  refresh(): Promise<void> {
    if (!this.hub) return Promise.resolve(); // Only the hub lists projects.
    if (performance.now() - this.scannedAt < SCAN_MS) return this.scanning ?? Promise.resolve();
    return this.scanning ??= this.serial(async () => {
      await ensureDirectory(this.root, "projects/");
      const entries = await readdir(this.root, { withFileTypes: true });
      const ids = entries.filter((entry) => validProjectId(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())).map(({ name }) => name);
      for (const id of this.cache.keys()) if (!ids.includes(id)) this.cache.delete(id);
      for (const id of ids) await this.load(id).catch(() => undefined); // Recorded for summaries.
      this.scanFailure = undefined;
    }).catch((error: unknown) => {
      const message = String(error);
      if (message !== this.scanFailure) console.error(JSON.stringify({ type: "project_scan_error", message }));
      this.scanFailure = message;
    }).finally(() => { this.scannedAt = performance.now(); this.scanning = undefined; });
  }

  read(id: string): Promise<Project> {
    return this.serial(async () => this.project(id, await this.load(id)));
  }

  /** The project must accept new threads. */
  async requireActive(id: string): Promise<Project> {
    const project = await this.read(id);
    if (project.archived) throw unavailable("Project is archived; unarchive it first");
    return project;
  }

  readMemory(id: string, name: string): Promise<{ projectId: string; name: string; content: string }> {
    return this.serial(async () => {
      await this.load(id);
      return { projectId: id, name, content: await this.memory(id, name) };
    });
  }

  edit(edit: ProjectEdit, admission: () => void): Promise<Project> {
    return this.change(async () => {
      const id = edit.projectId;
      if (edit.action === "create") await this.create(edit, admission);
      else {
        const { source, revision } = await this.load(id);
        if (edit.expectedRevision !== revision) throw new CommandError("resource_conflict", "Project changed since it was read; review the current version and edit again");
        admission();
        if (edit.action === "instructions") await replacePrivateFile(join(this.root, id, "INSTRUCTIONS.md"), edit.instructions);
        else {
          const { action: _action, projectId: _projectId, expectedRevision: _expectedRevision, ...changes } = edit;
          await replacePrivateFile(join(this.root, id, "project.yaml"),
            this.encode(source, "archived" in changes ? { archived: changes.archived || undefined } : changes));
        }
      }
      return this.project(id, await this.load(id));
    });
  }

  writeMemory(id: string, name: string, text: string): Promise<Project> {
    return this.change(async () => {
      if (!validMemoryName(name)) throw new CommandError("invalid_command", "Memory name must be lowercase words joined by hyphens, at most 64 characters, and not \"memory\"");
      const content = text.endsWith("\n") ? text : text + "\n";
      if (Buffer.byteLength(content) > MEMORY_BYTES || content.includes("\0")) throw new CommandError("resource_limit", `A memory must be text of at most ${MEMORY_BYTES / 1024} KiB`);
      const summary = memorySummary(content);
      if (!summary) throw new CommandError("invalid_command", `The first line of a memory must be its summary, at most ${SUMMARY_BYTES} bytes`);
      const { memories } = await this.load(id);
      const others = memories.filter((memory) => memory.name !== name);
      const total = others.reduce((sum, memory) => sum + memory.bytes, encodedBytes(content));
      if (total > MEMORY_TOTAL_BYTES) {
        throw new CommandError("resource_limit", `The project's memories would reach ${total} bytes as JSON (limit: ${MEMORY_TOTAL_BYTES} bytes); merge or delete memories first`);
      }
      const index = indexText([...others, { name, summary }]);
      const lines = index.split("\n").length - 1, bytes = Buffer.byteLength(index);
      if (lines > INDEX_LINES || bytes > INDEX_BYTES) {
        throw new CommandError("resource_limit", `Memory index would reach ${lines} lines and ${bytes} bytes (limits: ${INDEX_LINES} lines, ${INDEX_BYTES} bytes); merge or delete memories first`);
      }
      await ensureDirectory(join(this.root, id, "memory"), "memory/");
      await replacePrivateFile(join(this.root, id, "memory", `${name}.md`), content);
      return this.project(id, await this.load(id));
    });
  }

  deleteMemory(id: string, name: string): Promise<Project> {
    return this.change(async () => {
      await this.load(id);
      if (!validMemoryName(name)) throw unavailable("Unknown memory");
      // Do not read it first: a file that cannot be read must still be removable.
      try { await unlink(join(this.root, id, "memory", `${name}.md`)); }
      catch (error) { throw missing(error) ? unavailable("Unknown memory") : error; }
      await syncDirectory(join(this.root, id, "memory"));
      return this.project(id, await this.load(id));
    });
  }

  /** Replace this host's copy unless it is current. Files outside it, such as home/, stay as they are. */
  mirror({ projectId: id, contentRevision, content }: ProjectMirror, admission: () => void): Promise<{ current: boolean }> {
    if (this.hub) return Promise.reject(new CommandError("unsupported_command", "The hub's own projects are not a mirror"));
    return this.serial(async () => {
      const directory = join(this.root, id), marker = join(directory, MIRROR_FILE), memory = join(directory, "memory");
      await ensureDirectory(this.root, "projects/");
      if (await readText(marker, MIRROR_FILE, 128).catch((error: unknown) => {
        if (error instanceof CommandError) return undefined;
        throw error;
      }) === contentRevision) return { current: true };
      if (!content) return { current: false };
      const { definition, instructions, memories } = content;
      const source = this.encode("", definition);
      const summaries = memories.map(({ name, content }) => {
        const summary = memorySummary(content);
        if (!summary) throw new CommandError("invalid_command", "A mirrored memory has no summary");
        return { name, summary };
      });
      admission();
      await ensureDirectory(directory, "Project");
      await ensureDirectory(memory, "memory/");
      await rm(marker, { force: true });
      await syncDirectory(directory);
      await replacePrivateFile(join(directory, "project.yaml"), source);
      await replacePrivateFile(join(directory, "INSTRUCTIONS.md"), instructions);
      for (const { name, content } of memories) await replacePrivateFile(join(memory, `${name}.md`), content);
      await replacePrivateFile(join(memory, "MEMORY.md"), indexText(summaries));
      const kept = new Set(["MEMORY.md", ...memories.map(({ name }) => `${name}.md`)]);
      for (const name of await readdir(memory)) if (name.endsWith(".md") && !kept.has(name)) await rm(join(memory, name), { recursive: true });
      await syncDirectory(memory);
      await replacePrivateFile(marker, contentRevision);
      return { current: true };
    });
  }

  async requireRepo(id: string, remote: string | null): Promise<void> {
    const { repos } = await this.requireActive(id);
    if (remote !== null && !repos.some(repo => repo.remote === remote)) throw unavailable("The repository is not part of this project");
  }

  async directory(id: string, remote: string | null, task?: string, check = false): Promise<string> {
    await this.requireRepo(id, remote);
    return remote === null ? this.home(id) : this.repositories.checkout(id, remote, task, check);
  }

  memoryDirectory(id: string): string { return join(this.root, id, "memory"); }

  /** Working directory for threads without a checkout. */
  home(id: string): Promise<string> { return this.workingDirectory(id, "home"); }

  /** The coordinator's working directory. Pi takes instructions and settings from there, so threads never share or write it. */
  coordinatorDirectory(id: string): Promise<string> { return this.workingDirectory(id, "coordinator"); }

  private async workingDirectory(id: string, name: string): Promise<string> {
    const path = join(this.root, id, name);
    await ensureDirectory(path, `${name}/`);
    return path;
  }

  private async create(edit: ProjectEdit & { action: "create" }, admission: () => void): Promise<void> {
    const { action: _action, projectId: id, name, instructions = "", ...settings } = edit;
    await ensureDirectory(this.root, "projects/");
    const exists = () => new CommandError("resource_conflict", "A project with this ID already exists");
    if (await lstat(join(this.root, id)).catch((error: unknown) => { if (!missing(error)) throw error; })) throw exists();
    const colors = this.summaries().flatMap((project) => "color" in project ? [project.color] : []);
    const source = this.encode("", { name, color: leastUsedColor(colors), merge: "ask", tools: [], repos: [], ...settings });
    // Publish a complete directory in one rename.
    const temporary = join(this.root, `.create-${randomUUID()}`);
    try {
      await mkdir(temporary, { mode: 0o700 });
      // coordinator/ exists from the start, so that path checks also match its other spellings on a case-insensitive disk.
      for (const name of ["memory", "home", "coordinator"]) await mkdir(join(temporary, name), { mode: 0o700 });
      await replacePrivateFile(join(temporary, "project.yaml"), source);
      await replacePrivateFile(join(temporary, "INSTRUCTIONS.md"), instructions);
      await replacePrivateFile(join(temporary, "memory", "MEMORY.md"), "");
      admission();
      try { await rename(temporary, join(this.root, id)); }
      catch (error) { throw object(error) && ["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(String(error.code)) ? exists() : error; }
      await syncDirectory(this.root);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }

  /** Validate the exact text to be stored before it replaces a readable file. */
  private encode(source: string, changes: Record<string, unknown>): string {
    const text = updateYaml(source, { ...changes, version: undefined });
    if (Buffer.byteLength(text) > DEFINITION_BYTES) throw new CommandError("resource_limit", `project.yaml would exceed ${DEFINITION_BYTES / 1024} KiB`);
    projectDefinition(parseYaml(text));
    return text;
  }

  private project(id: string, { definition, revision, contentRevision, instructions, memories, memoryErrors }: Content): Project {
    return { projectId: id, ...definition, revision, contentRevision, instructions,
      memories: memories.map(({ name, summary }) => ({ name, summary })), ...(memoryErrors.length ? { memoryErrors } : {}) };
  }

  private async memory(id: string, name: string): Promise<string> {
    const content = validMemoryName(name) ? await readText(join(this.root, id, "memory", `${name}.md`), `memory/${name}.md`, MEMORY_BYTES) : undefined;
    if (content === undefined) throw unavailable("Unknown memory");
    return content;
  }

  /** Reparse only when a file's identity changed. I/O errors can clear without that, so they are always retried. */
  private async load(id: string): Promise<Content> {
    await ensureDirectory(this.root, "projects/");
    const directory = join(this.root, id);
    let signature: string, names: string[];
    try { ({ signature, names } = await this.inspect(directory)); }
    catch (error) {
      if (missing(error)) { this.cache.delete(id); throw unavailable("Unknown project"); }
      this.cache.set(id, { signature: "", error: asError(error) });
      throw error;
    }
    const cached = this.cache.get(id);
    if (cached?.signature === signature) {
      if ("error" in cached) throw cached.error;
      return cached.content;
    }
    try {
      const { content, retry } = await this.parse(directory, names);
      this.cache.set(id, { signature: retry ? "" : signature, content });
      return content;
    } catch (error) {
      this.cache.set(id, { signature: error instanceof CommandError ? signature : "", error: asError(error) });
      throw error;
    }
  }

  private async inspect(directory: string): Promise<{ signature: string; names: string[] }> {
    await ownDirectory(directory, "Project");
    const memory = join(directory, "memory");
    let names: string[] = [];
    try {
      await ownDirectory(memory, "memory/");
      // Editors leave hidden and backup files here while saving.
      names = (await readdir(memory)).filter((name) => name.endsWith(".md") && !name.startsWith(".")).sort();
    } catch (error) { if (!missing(error)) throw error; }
    const stamps = await Promise.all([...["project.yaml", "INSTRUCTIONS.md"].map((name) => join(directory, name)), ...names.map((name) => join(memory, name))]
      .map(async (path) => {
        try { const stat = await lstat(path, { bigint: true }); return [path, String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]; }
        catch (error) { if (missing(error)) return [path]; throw error; }
      }));
    return { signature: digest(stamps), names: names.filter((name) => name !== "MEMORY.md") };
  }

  private async parse(directory: string, names: string[]): Promise<{ content: Content; retry: boolean }> {
    const source = await readText(join(directory, "project.yaml"), "project.yaml", DEFINITION_BYTES);
    if (source === undefined) throw unavailable("project.yaml is missing");
    let definition: ProjectDefinition;
    try { definition = projectDefinition(parseYaml(source)); }
    catch (error) { throw unavailable(`Invalid project.yaml: ${asError(error).message}`); }
    const instructions = await readText(join(directory, "INSTRUCTIONS.md"), "INSTRUCTIONS.md", INSTRUCTIONS_BYTES) ?? "";
    const memories: Memory[] = [], errors: string[] = [];
    let retry = false;
    const skip = (label: string, error: unknown) => {
      if (error instanceof CommandError) { errors.push(error.message); return; }
      retry = true;
      errors.push(`${label} is not accessible (${object(error) ? String(error.code) : "unknown error"})`);
    };
    for (const file of names) {
      const name = file.slice(0, -3), label = `memory/${file}`;
      try {
        if (!validMemoryName(name)) throw unavailable(`${label}: the file name must be lowercase words joined by hyphens`);
        const content = await readText(join(directory, "memory", file), label, MEMORY_BYTES);
        if (content === undefined) continue; // Deleted during the scan; the next one sees it.
        const summary = memorySummary(content);
        if (!summary) throw unavailable(`${label}: the first line must be a summary of at most ${SUMMARY_BYTES} bytes`);
        memories.push({ name, summary, digest: digest(content), bytes: encodedBytes(content) });
      } catch (error) { skip(label, error); }
    }
    if (this.hub) {
      const path = join(directory, "memory", "MEMORY.md"), label = "memory/MEMORY.md", index = indexText(memories);
      try {
        // An invalid index is replaced like an outdated one.
        const current = await readText(path, label, 1024 * 1024).catch((error: unknown) => { if (!(error instanceof CommandError)) throw error; return null; });
        if ((current === undefined ? "" : current) !== index) await replacePrivateFile(path, index);
      } catch (error) { skip(label, error); }
    }
    const memoryErrors = errors.length > MEMORY_ERRORS
      ? [...errors.slice(0, MEMORY_ERRORS), `${errors.length - MEMORY_ERRORS} more memory errors`] : errors;
    const revision = digest([source, instructions]);
    return { content: { definition, source, instructions, memories, memoryErrors, revision, contentRevision: digest([revision, memories.map(({ name, summary, digest }) => ({ name, summary, digest }))]) }, retry };
  }

  private change<T>(update: () => Promise<T>): Promise<T> {
    if (!this.hub) return Promise.reject(new CommandError("unsupported_command", "Projects are changed on the hub"));
    return this.serial(update);
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const task = this.work.then(run);
    this.work = task.catch(() => undefined);
    return task;
  }
}

function asError(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }
