import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { registryPath } from "../../pi/extensions/shared/read-host-registry.mjs";
import { renderHosts } from "./hosts-edit.js";
import { digest, requireNetwork, saveRendered, type Registry } from "./network.js";
import { CommandError } from "./thread-commands.js";

const RETRY_MS = 12_000;

/** `invalid`: the text cannot be applied. `conflict`: it is based on an older version. `waiting`: the hub was not reached, tried
 * again by itself. `io`: the file cannot be read or written. `digest` names the text that a discard gives up. */
export type HostsFileProblem = { code: "invalid" | "conflict" | "waiting" | "io"; message: string; digest?: string; text?: string };

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
/** A machine alone in its network needs no file. */
const projection = (registry: Registry): string | undefined => registry.members.length > 1 || registry.pending.length ? renderHosts(registry) : undefined;

/** hosts.yaml: written from network.json, and read back when the user edits it. Text that was not applied is never overwritten. */
export class HostsFile {
  readonly path = registryPath();
  problem?: HostsFileProblem;
  /** What the last poll read. An edit counts once two polls saw the same text, because a save can be half written. */
  private seen?: { text: string | undefined };
  /** The text and version that were refused. */
  private refused?: string;
  private retryAt = 0;
  private running?: Promise<void>;

  /** `submit` applies the text through the hub and brings this machine up to date. */
  constructor(private readonly root: string, private readonly submit: (text: string) => Promise<void>) {}

  /** Never rejects. `now`: the user asked, so do not wait for a second look or the next retry. */
  poll(now = false): Promise<void> {
    return this.running ??= this.reconcile(now).catch((error) => { this.problem = { code: "io", message: message(error) }; })
      .finally(() => { this.running = undefined; });
  }

  async retry(): Promise<void> { await this.running; await this.poll(true); }

  async discard(expected: unknown): Promise<void> {
    await this.running;
    const text = this.read();
    if (text !== undefined && digest(text) !== expected) throw new CommandError("resource_conflict", "hosts.yaml changed again. Review it before discarding it");
    this.replace(text);
  }

  private async reconcile(now: boolean): Promise<void> {
    const { registry, rendered } = requireNetwork(this.root), text = this.read(), seen = this.seen;
    this.seen = { text };
    if (text === projection(registry)) {
      this.settled();
      if (text !== undefined && digest(text) !== rendered) saveRendered(this.root, digest(text));
      return;
    }
    // Our own earlier text: the server stopped before writing the new one, or the registry just changed.
    if (text !== undefined && digest(text) === rendered) { this.replace(text); return; }
    if (!now && !(seen && seen.text === text)) return;
    if (text === undefined) { this.replace(text); return; }
    const attempt = `${digest(text)} ${registry.group} ${registry.generation}`;
    if (!now && (attempt === this.refused || Date.now() < this.retryAt)) return;
    try { await this.submit(text); }
    catch (error) {
      const code = error instanceof CommandError ? error.code : "resource_unavailable";
      if (code === "thread_busy") return; // Another change is running; the next poll tries again.
      const waiting = code === "resource_unavailable";
      if (waiting) this.retryAt = Date.now() + RETRY_MS; else this.refused = attempt;
      this.problem = { code: waiting ? "waiting" : code === "hosts_conflict" ? "conflict" : "invalid", message: message(error), digest: digest(text), text };
      return;
    }
    this.replace(text);
  }

  /** The same text saved again later is a new edit. */
  private settled(): void {
    this.problem = this.refused = undefined;
    this.retryAt = 0;
  }

  private read(): string | undefined {
    if (!lstatSync(this.path, { throwIfNoEntry: false })) return;
    const stat = statSync(this.path, { throwIfNoEntry: false }); // A link is followed.
    if (!stat) throw new Error(`hosts.yaml is a broken link to ${readlinkSync(this.path)}. Remove the link or restore its target`);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 1024 * 1024) throw new Error("hosts.yaml must be a file of this user of at most 1 MiB");
    return readFileSync(this.path, "utf8");
  }

  /** Write the current state unless the file no longer holds `seen`; then the next poll looks at it again. */
  private replace(seen: string | undefined): void {
    const text = projection(requireNetwork(this.root).registry);
    // The target of a link is replaced, so that the link itself stays.
    const path = seen === undefined ? this.path : realpathSync(this.path);
    if (text === undefined) {
      if (this.read() !== seen) return;
      rmSync(path, { force: true });
    } else {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        const file = openSync(temporary, "wx", 0o600);
        try { writeFileSync(file, text); fsyncSync(file); } finally { closeSync(file); }
        if (this.read() !== seen) return;
        renameSync(temporary, path);
      } finally { rmSync(temporary, { force: true }); }
    }
    this.settled();
    this.seen = { text };
    saveRendered(this.root, text === undefined ? undefined : digest(text));
  }
}
