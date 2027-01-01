import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { HOOKS_OFF } from "../../pi/extensions/shared/git-sandbox.mjs";
import { hasBranchTrailer, isNamedThreadBranch } from "../../pi/extensions/shared/thread-branch-name.mjs";
import { object } from "./pi-records.js";
import { validThreadBranch } from "./project-thread-requests.js";
import { CommandError } from "./thread-commands.js";

const exec = promisify(execFile);
const TIMEOUT_MS = 120_000;
const OUTPUT_BYTES = 64 * 1024 * 1024;
/** Of the diff shown to the user. */
export const DIFF_BYTES = 256 * 1024;
const CONFLICT_BYTES = 8 * 1024;
const PUSH = ["--no-verify", "--no-follow-tags", "--recurse-submodules=no"];
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export type Source = { threadId: string; name: string; ref: string; commit: string };
/** The remote's default branch and the branches asked for, as they are now. */
export type RemoteState = { target: string; base: string; heads: Map<string, string> };
export type Candidate = { commit: string; stat: string; diff: string; diffBytes: number };
export type Conflict = { ref: string; commit: string; threadId: string; files: string[]; details: string };

const refused = (message: string) => new CommandError("resource_unavailable", message);
/** Diffs and Git messages are shown to the user, so control characters are made visible. */
const visible = (text: string): string => text.replace(/[^\P{Cc}\n\t]/gu, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
export function cut(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  return bytes.length <= limit ? text : new TextDecoder().decode(bytes.subarray(0, limit), { stream: true });
}

/** An empty, private bare repository for one operation. It is made in `parent`, which agents cannot write: Git runs here with the
 * user's credentials, and settings that someone adds to a repository can name commands. Nothing of the project is ever checked out or run in it: no hooks,
 * filters, merge drivers or repository settings. Only the network commands and the final commit use the user's Git settings. */
export class DeliveryRepository {
  /** The default branch, once the remote was read. It is never created or deleted here. */
  private target?: string;
  private constructor(private readonly root: string, private readonly signal: AbortSignal | undefined) {}

  static async use<T>(parent: string, repo: string, signal: AbortSignal | undefined, run: (repository: DeliveryRepository) => Promise<T>): Promise<T> {
    const root = await mkdtemp(join(await realpath(parent), "delivery-"));
    try {
      const repository = new DeliveryRepository(root, signal);
      const { stdout } = await repository.network(["ls-remote", "--", repo, "HEAD"]);
      await repository.git(["init", "--quiet", "--bare", "--template=", `--object-format=${stdout.indexOf("\t") === 64 ? "sha256" : "sha1"}`]);
      await repository.git(["config", "remote.origin.url", repo]);
      const url = (await repository.network(["remote", "get-url", "--all", "origin"])).stdout;
      if (url.trimEnd().includes("\n") || url !== (await repository.network(["remote", "get-url", "--push", "--all", "origin"])).stdout) {
        throw refused("Git on the hub fetches from and pushes to different addresses for this repository, so nothing can be landed safely.");
      }
      return await run(repository);
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => console.error(JSON.stringify({ type: "project_delivery_cleanup_failed", path: root })));
    }
  }

  private run(args: string[], env: NodeJS.ProcessEnv, signal = this.signal) {
    return exec("git", ["--no-replace-objects", ...HOOKS_OFF, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args],
      // Until this is a repository, Git would look for one in the directories above, which an agent may be able to write.
      { cwd: this.root, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(this.root) }, signal, timeout: TIMEOUT_MS, maxBuffer: OUTPUT_BYTES });
  }

  private git(args: string[]) {
    return this.run(args, { PATH: process.env.PATH, HOME: this.root, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "ubipi", GIT_AUTHOR_EMAIL: "ubipi@localhost", GIT_COMMITTER_NAME: "ubipi", GIT_COMMITTER_EMAIL: "ubipi@localhost" });
  }

  private networkEnv(): NodeJS.ProcessEnv { return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "ssh:https:http:git" }; }

  /** Fixed Git commands with the user's credentials. */
  private async network(args: string[], signal = this.signal) {
    try { return await this.run(args, this.networkEnv(), signal); }
    catch {
      signal?.throwIfAborted();
      // Remote diagnostics can contain credentials from URLs.
      throw refused(`git ${args[0]} failed on the hub. Check its connection, Git access and the remote's rules.`);
    }
  }

  async remote(refs: string[], signal = this.signal): Promise<RemoteState> {
    const { stdout } = await this.network(["ls-remote", "--symref", "--", "origin", "HEAD", ...refs], signal);
    const heads = new Map<string, string>();
    let target: string | undefined;
    for (const line of stdout.split("\n")) {
      const [value = "", ref] = line.split("\t");
      if (ref === "HEAD" && value.startsWith("ref: ")) target = value.slice("ref: ".length);
      else if (ref && OID.test(value)) heads.set(ref, value);
    }
    const base = heads.get("HEAD");
    if (!base || !target?.startsWith("refs/heads/") || target.startsWith("refs/heads/ubipi/")) throw refused("The remote does not name a default branch with commits.");
    this.target = target;
    return { target, base, heads };
  }

  /** Get exactly these commits. A branch that moved since it was looked up is refused. */
  async fetch(wanted: Map<string, string>, signal = this.signal): Promise<void> {
    const refs = [...wanted];
    await this.network(["fetch", "--quiet", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "--", "origin",
      ...refs.map(([ref], index) => `+${ref}:refs/fetched/${index}`)], signal);
    for (const [index, [ref, commit]] of refs.entries()) {
      if ((await this.git(["rev-parse", "--verify", `refs/fetched/${index}^{commit}`])).stdout.trim() !== commit) throw new CommandError("resource_conflict", `${ref} moved while it was fetched. Try again.`);
    }
  }

  async contains(commit: string, ancestor: string): Promise<boolean> {
    try { await this.git(["merge-base", "--is-ancestor", ancestor, commit]); return true; }
    catch (error) {
      // 128: this repository never got the commit, so nothing fetched contains it.
      if (object(error) && (error.code === 1 || error.code === 128)) return false;
      throw error;
    }
  }

  /** One merge commit of `base` and every source that it does not contain yet, or the first conflict. */
  async combine(base: string, sources: Source[], message: string): Promise<Candidate | Conflict> {
    const tree = async (commit: string) => (await this.git(["rev-parse", "--verify", `${commit}^{tree}`])).stdout.trim();
    let tip = base, merged = await tree(base);
    const parents = [base];
    for (const { threadId, ref, commit } of sources) {
      if (await this.contains(tip, commit)) continue;
      let result: string;
      try { result = (await this.git(["merge-tree", "--write-tree", tip, commit])).stdout.trim(); }
      catch (error) {
        if (!object(error) || error.code !== 1 || typeof error.stdout !== "string") throw refused(`Git could not merge ${ref}.`);
        const [head = "", ...details] = (await this.conflict(tip, commit)).split("\n\n");
        return { ref, commit, threadId, files: visible(head).split("\n").slice(1), details: cut(visible(details.join("\n\n")).trim(), CONFLICT_BYTES) };
      }
      if (!OID.test(result)) throw refused("Git returned an invalid merge.");
      if (result === merged) throw new CommandError("invalid_command", `${ref} at ${commit} changes nothing here. The published commit may be empty, or its changes were already landed by other means, such as a squash. That is not enough to mark the branch as merged, so it is kept.`);
      merged = result;
      parents.push(commit);
      // Only the base for the next merge. It is never pushed.
      tip = (await this.git(["commit-tree", merged, "-p", tip, "-p", commit, "-m", "ubipi"])).stdout.trim();
    }
    const commit = await this.commit(merged, parents, message);
    for (const parent of parents) if (!await this.contains(commit, parent)) throw refused("Git returned an invalid merge commit.");
    const show = async (...args: string[]) => (await this.git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...args, base, commit, "--"])).stdout;
    const diff = visible(await show().catch(() => { throw refused("The combined diff is too large to prepare."); }));
    return { commit, stat: visible(await show("--stat=120")).trimEnd(), diff: cut(diff, DIFF_BYTES), diffBytes: Buffer.byteLength(diff) };
  }

  private async conflict(ours: string, theirs: string): Promise<string> {
    return this.git(["merge-tree", "--write-tree", "--name-only", "--messages", ours, theirs]).then(({ stdout }) => stdout, (error: { stdout: string }) => error.stdout);
  }

  /** Part of the user's history, so it needs their identity and signature. */
  private async commit(tree: string, parents: string[], message: string): Promise<string> {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    try {
      const signing = (await this.run(["config", "--bool", "--default", "false", "--get", "commit.gpgsign"], env)).stdout.trim() === "true" ? ["-S"] : [];
      return (await this.run(["-c", "user.useConfigOnly=true", "commit-tree", ...signing, tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message], env)).stdout.trim();
    } catch {
      this.signal?.throwIfAborted();
      throw refused("Git on the hub could not create the merge commit. It needs user.name and user.email, and a usable key if commits are signed.");
    }
  }

  /** GitHub adds a merge commit above the verified candidate. Its tree must be identical. */
  async confirmedMerge(merge: string, base: string, candidate: string): Promise<boolean> {
    const show = async (oid: string, format: string) => (await this.git(["show", "--no-patch", "--no-show-signature", `--format=${format}`, oid])).stdout.trim();
    return await show(merge, "%P %T") === `${base} ${candidate} ${await show(candidate, "%T")}`;
  }

  /** Whether this fetched commit was made for this thread branch. The form of a name without `ubipi/` proves nothing. */
  async madeFor(commit: string, ref: string): Promise<boolean> {
    return !isNamedThreadBranch(ref) || hasBranchTrailer((await this.git(["show", "--no-patch", "--no-show-signature", "--format=%(trailers:only,unfold)", commit])).stdout, ref);
  }

  /** Create a thread or delivery branch. */
  publish(ref: string, commit: string): Promise<void> { return this.changeBranch(ref, commit, ""); }

  /** Delete a thread or delivery branch, if it is still at `expected`. */
  delete(ref: string, expected: string): Promise<void> { return this.changeBranch(ref, "", expected); }

  private async changeBranch(ref: string, commit: string, expected: string): Promise<void> {
    if (!validThreadBranch(ref) || !this.target || ref === this.target) throw refused("Only thread and delivery branches are created or deleted here, never the default branch.");
    await this.network(["push", "--quiet", ...PUSH, `--force-with-lease=${ref}:${expected}`, "--", "origin", `${commit}:${ref}`]);
  }
}
