import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { backgroundGit, git, remoteGit, text as gitText, trustedEnvironment, upstream } from "./workspace-commits";

/** Pushes ignore replacement refs, so nothing here may see history through them. */
const text = (root: string, args: string[]) => gitText(root, ["--no-replace-objects", ...args]);

/** The calling thread, as its service knows it. `path` is the repository's checkout on this host. */
export type ProjectThread = { threadId: string; name: string; projectId: string; repos: { remote: string; path?: string }[] };

type Published = { commit: string; tree: string };
/** A thread's branch in one repository, kept on the record of the workspace that published last. */
export type ThreadBranch = {
  /** Name of the Git remote, and the full ref. Both are fixed at the first push. */
  remote: string; ref: string;
  /** The repository as its project lists it. */
  repo: string;
  /** Host and path that the Git remote pointed to at the last publish, without any user name or password. */
  at: string;
  /** The last push known to have arrived. */
  published?: Published;
  /** Saved before each push. More than one if earlier outcomes stayed unknown: a slow push can still arrive later. */
  attempts?: Published[];
  updatedAt: string;
  /** Whether this workspace's work was merged when last checked, for the service, which shows it. */
  merged?: boolean;
  /** The user agreed to delete this work with its workspace, so it need not be merged. */
  abandoned?: boolean;
  /** Set when nothing is left to delete: the branch is gone, or someone else moved it. */
  closed?: "deleted" | "moved";
  /** The branch could not be deleted at this time. The next workspace action tries again. */
  deletionFailedAt?: string;
};
export type UnpushedCommit = { oid: string; subject: string };

/** `refs/heads/pi/<project>/<thread-name>-<short-id>`. Thread names can contain anything, so only ASCII letters and digits are kept. */
export function threadBranchRef({ projectId, name, threadId }: Pick<ProjectThread, "projectId" | "name" | "threadId">): string {
  const slug = name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "") || "thread";
  // The end of an ID is random in every UUID version; the start can be a timestamp.
  const ref = `refs/heads/pi/${projectId}/${slug}-${threadId.replace(/[^A-Za-z0-9]/g, "").toLowerCase().slice(-8)}`;
  if (spawnSync("git", ["check-ref-format", ref]).status !== 0) throw new Error(`Not a valid branch name: ${ref}`);
  return ref;
}

/** Whether a ref has the form that threadBranchRef gives it. Nothing else is ever deleted or checked out. The project in it can
 * be an earlier one of its thread. */
export function isThreadBranchRef(ref: string): boolean {
  return /^refs\/heads\/pi\/[a-z0-9]+(?:-[a-z0-9]+)*\/(?:[a-z0-9]+-)+[a-z0-9]{8}$/.test(ref);
}

/** Host and path of a remote, however it is written, so that SSH and HTTPS forms of one repository match. Only a URL with a
 * scheme has a port or a query. A password can contain "@", so everything up to the last one before the path is left out. */
function repository(url: string): { host: string; path: string } | undefined {
  const [, host, path] = (url.includes("://") ? /^[a-z+]+:\/\/(?:[^/]*@)?([^/:@]+)(?::\d+)?\/+([^?#]+)/i : /^(?:[^/]*@)?([^/:@]+):\/*(.+)$/).exec(url) ?? [];
  return host && path ? { host: host.toLowerCase(), path: path.replace(/\/+$/, "").replace(/\.git$/, "") } : undefined;
}

/** The Git remote of one of the project's repositories, and that repository as the project lists it. A branch goes nowhere
 * else, so the remote of an existing branch is checked again. */
export function threadRemote(root: string, repos: ProjectThread["repos"], current?: string): { remote: string; repo: string; at: string } {
  const remotes = text(root, ["remote"]).split("\n").filter(Boolean)
    .map((name) => ({ name, at: repository(text(root, ["config", "--default", "", "--get", `remote.${name}.url`])) }));
  const declared = repos.find(({ path }) => path && existsSync(path) && realpathSync.native(path) === root);
  const candidates = declared ? [declared] : repos;
  const wanted = candidates.map(({ remote }) => repository(remote));
  const matching = (sameHost: boolean) => remotes.filter(({ at }) => at && wanted.some((repo) => repo?.path === at.path && (!sameHost || repo.host === at.host))).map(({ name }) => name);
  let accepted = matching(true);
  // The project names this checkout, so its only remote may differ in the host: an SSH alias.
  if (!accepted.length && declared && remotes.length === 1) accepted = matching(false);
  if (current && !accepted.includes(current)) {
    throw new Error(`This thread's branch is on the Git remote ${current}, which no longer belongs to one of the project's repositories in this checkout. Nothing was pushed.`);
  }
  const remote = current ?? [upstream(root)?.remote, "origin", accepted[0]].find((name) => name && accepted.includes(name));
  if (!remote) throw new Error("This checkout has no Git remote that belongs to one of the project's repositories.");
  const url = remoteUrl(root, remote);
  // A project can list the same path on two hosts. Only an alias has no exact match.
  return { remote, at: repositoryAt(url)!, repo: (repos.find((repo) => sameRepository(repo.remote, url)) ?? candidates.find((repo) => samePath(repo.remote, url)))!.remote };
}

const remoteUrl = (root: string, remote: string): string => text(root, ["config", "--default", "", "--get", `remote.${remote}.url`]);
/** The only form of a remote's URL that is stored or shown: the URL itself can contain a password. */
function repositoryAt(url: string): string | undefined {
  const at = repository(url);
  return at && `${at.host}/${at.path}`;
}

/** The host can differ for one repository: an SSH alias. Only the same host too proves that two remotes are the same. */
function samePath(left: string, right: string): boolean {
  const path = repository(left)?.path;
  return !!path && repository(right)?.path === path;
}
export function sameRepository(left: string, right: string): boolean {
  return samePath(left, right) && repository(left)!.host === repository(right)!.host;
}

/** Whether a commit is on a remote and still in effect, from what the last push or fetch left here. A thread branch does not
 * count as the remote, because it can start from a commit that was never pushed anywhere else. */
export function commitMerged(root: string, oid: string): boolean {
  const refs = text(root, ["for-each-ref", `--contains=${oid}`, "--format=%(refname)", "refs/remotes/"]).split("\n")
    .filter((ref) => ref && !ref.includes("/pi/"));
  // A revert can name an abbreviated commit, so its message is compared here.
  const reverted = (commit: string): boolean => text(root, ["log", "--no-show-signature", "--format=%H%n%B%x00", "--extended-regexp",
    `--grep=^(Pi-Reverts: |This reverts commit )${commit.slice(0, 7)}`, "HEAD", ...refs, `^${commit}`, "--"]).split("\0").some((entry) => {
    const [later, ...message] = entry.trim().split("\n");
    return message.some((line) => {
      const named = /^(?:Pi-Reverts: |This reverts commit )([0-9a-f]{7,64})\b/.exec(line)?.[1];
      return !!named && commit.startsWith(named);
    }) && !reverted(later!);
  });
  return refs.length > 0 && !reverted(oid);
}

/** An ordinary three-way merge that reports overlapping changes. Binary files conflict. */
const PLAIN_DRIVER = "git merge-file -q %A %O %B || exit 1";
/** Git options for a merge that conflicts wherever both sides changed the same place, whatever the user's attributes and
 * configuration say. Otherwise a union or custom driver, or a missed rename, could keep the user's uncommitted edits. */
export function plainMerge(root: string): { args: string[]; env: NodeJS.ProcessEnv } {
  const config = (args: string[], env?: NodeJS.ProcessEnv) => git(root, args, { env }).toString("utf8");
  const driverKeys = (args: string[] = [], env?: NodeJS.ProcessEnv) => config([...args, "config", "-z", "--list", "--name-only"], env)
    .split("\0").filter((key) => /^merge\.[^]*\.driver$/.test(key));
  const drivers = [...new Set(["merge.union.driver", ...driverKeys()])];
  const env = { ...process.env, PI_PLAIN_DRIVER: PLAIN_DRIVER };
  const args = ["--no-replace-objects", "-c", "merge.default=text", "-c", "merge.renames=true", "-c", "merge.renameLimit=0",
    "-c", "merge.directoryRenames=conflict", "-c", "merge.renormalize=false",
    // Unlike -c, this also takes names that contain "=".
    ...drivers.map((key) => `--config-env=${key}=PI_PLAIN_DRIVER`)];
  let overridden = false;
  try {
    const entries = config([...args, "config", "-z", "--list"], env).split("\0");
    overridden = drivers.every((key) => entries.findLast((entry) => entry === key || entry.startsWith(`${key}\n`)) === `${key}\n${PLAIN_DRIVER}`)
      && driverKeys(args, env).every((key) => drivers.includes(key));
  } catch { /* Refused below. */ }
  // Such a driver could publish the user's edits, or run a script that another host published.
  if (!overridden) throw new Error("A merge driver in this repository's Git configuration cannot be overridden, so nothing was merged or pushed.");
  return { args, env };
}

/** What the remote's branches point to now. */
export async function remoteHeads(root: string, remote: string, signal?: AbortSignal, run = remoteGit): Promise<Map<string, string>> {
  const url = text(root, ["remote", "get-url", "--", remote]);
  if (!url || text(root, ["remote", "get-url", "--push", "--all", "--", remote]) !== url
    || text(root, ["config", "--bool", "--default", "false", "--get", `remote.${remote}.mirror`]) !== "false") {
    throw new Error(`Thread branches need a single, non-mirrored URL for ${remote}.`);
  }
  const lines = (await run(root, ["ls-remote", "--heads", "--", remote], signal)).split("\n").filter(Boolean);
  return new Map(lines.map((line) => line.split("\t").reverse() as [string, string]));
}

/** Commits up to `base` that no branch of the remote contains, newest first. */
export async function unpushedCommits(root: string, remote: string, base: string, heads: Map<string, string>, signal?: AbortSignal): Promise<UnpushedCommit[]> {
  const list = () => {
    const known = git(root, ["--no-replace-objects", "cat-file", "--batch-check=%(objecttype) %(objectname)"], { input: Buffer.from([...heads.values()].join("\n") + "\n") })
      .toString("utf8").split("\n").flatMap((line) => line.startsWith("commit ") ? [`^${line.slice(7)}`] : []);
    return git(root, ["--no-replace-objects", "log", "--stdin", "--no-show-signature", "--format=%H%x09%s"], { input: Buffer.from([base, ...known].join("\n") + "\n") })
      .toString("utf8").split("\n").filter(Boolean)
      .map((line) => ({ oid: line.slice(0, line.indexOf("\t")), subject: line.slice(line.indexOf("\t") + 1).replace(/\p{Cc}/gu, " ") }));
  };
  const commits = list();
  if (!commits.length) return commits;
  // Branches that moved since the last fetch may contain them. Get their objects without changing any ref.
  const prefix = `refs/remotes/${remote}/`;
  const moved = text(root, ["for-each-ref", "--format=%(refname) %(objectname)", prefix]).split("\n").flatMap((line) => {
    const [name = "", oid] = line.split(" "), ref = `refs/heads/${name.slice(prefix.length)}`;
    return heads.has(ref) && heads.get(ref) !== oid ? [ref] : [];
  });
  if (!moved.length) return commits;
  await fetchBranches(root, remote, moved, signal);
  return list();
}

/** Get the objects of these branches without changing any ref or FETCH_HEAD. */
export async function fetchBranches(root: string, remote: string, refs: string[], signal?: AbortSignal): Promise<void> {
  await remoteGit(root, ["fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "--", remote, ...refs], signal);
}

/** Commit the thread's work with the user's Git identity, on the published commit and on `base` where that is newer.
 * An earlier attempt with the same content is used again. */
export function commitThreadBranch(root: string, { published, attempts = [] }: ThreadBranch, base: string, tree: string, message: string): Published {
  const contained = published && !text(root, ["rev-list", "--max-count=1", base, `^${published.commit}`]);
  const parents = [...(published ? [published.commit] : []), ...(contained ? [] : [base])];
  const repeated = attempts.find((attempt) => attempt.tree === tree
    && text(root, ["rev-list", "--parents", "--max-count=1", attempt.commit]) === [attempt.commit, ...parents].join(" "));
  if (repeated) return repeated;
  git(root, ["var", "GIT_AUTHOR_IDENT"]);
  git(root, ["var", "GIT_COMMITTER_IDENT"]);
  const signing = text(root, ["config", "--bool", "--default", "false", "--get", "commit.gpgsign"]) === "true" ? ["-S"] : [];
  const args = ["commit-tree", ...signing, tree, ...parents.flatMap((parent) => ["-p", parent])];
  const commit = gitText(root, args, { input: Buffer.from(message), ...(signing.length ? { env: trustedEnvironment(root, args) } : {}) });
  return { commit, tree };
}

/** The remote refuses if the branch is no longer at `expected`, or exists although nothing is expected. */
export async function pushThreadBranch(root: string, { remote, ref }: ThreadBranch, commit: string, expected: string | undefined, signal?: AbortSignal): Promise<void> {
  await remoteGit(root, ["push", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${ref}:${expected ?? ""}`, "--", remote, `${commit}:${ref}`], signal);
}

/** What became of a branch. It is still there if its Git remote points elsewhere now or is gone. */
export type BranchDeletion = NonNullable<ThreadBranch["closed"]> | "elsewhere" | "no-remote";

/** Delete a branch in the background if it is still where the thread left it. */
export async function deleteThreadBranch(root: string, branch: ThreadBranch): Promise<BranchDeletion> {
  const { remote, ref, at, published, attempts = [], updatedAt } = branch;
  // The record is only a file, and its commit would satisfy the lease of any branch.
  if (!isThreadBranchRef(ref)) throw new Error(`Not a thread branch: ${ref}`);
  const url = remoteUrl(root, remote);
  if (!url) return "no-remote";
  if (repositoryAt(url) !== at) return "elsewhere";
  const live = (await remoteHeads(root, remote, undefined, backgroundGit)).get(ref);
  if (live === undefined) {
    if (attempts.length && Date.now() - Date.parse(updatedAt) < 10 * 60_000) throw new Error("An unanswered push can still arrive.");
    return "deleted";
  }
  if (![published, ...attempts].some((push) => push?.commit === live)) return "moved";
  // No code is sent, so the user's pre-push hook has nothing to check.
  await backgroundGit(root, ["push", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${ref}:${live}`, "--", remote, `:${ref}`]);
  return "deleted";
}

const LFS_COMMANDS = new Set(["git-lfs clean -- %f", "git-lfs smudge -- %f", "git-lfs smudge --skip -- %f", "git-lfs filter-process", "git-lfs filter-process --skip"]);
/** A configured content filter that Git would run on files of this commit, apart from Git LFS. The commit can come from
 * another host, and a filter can run a script from it. `root` is a worktree for it without files. */
export function commitFilter(root: string, commit: string): string | undefined {
  const read = (args: string[], input?: Buffer) => git(root, ["--no-replace-objects", ...args], { input }).toString("utf8").split("\0");
  const commands = new Map<string, string>();
  const config = read(["config", "-z", "--list"]);
  for (const entry of config) {
    const [, key, command] = /^(filter\.[^\n]*\.(?:clean|smudge|process))\n([^]*)$/.exec(entry) ?? [];
    if (key) commands.set(key, command!); // The last one counts.
  }
  const filters = new Set([...commands].flatMap(([key, command]) => command && !LFS_COMMANDS.has(command) ? [key.slice("filter.".length, key.lastIndexOf("."))] : []));
  if (!filters.size) return;
  const paths = git(root, ["--no-replace-objects", "ls-tree", "-r", "-z", "--name-only", commit]);
  const sources = [[`--source=${commit}`]];
  // Where one of these is set, later commands such as snapshots take attributes from there instead.
  if (process.env.GIT_ATTR_SOURCE || config.some((entry) => entry.startsWith("attr.tree\n"))) sources.push([]);
  return sources.flatMap((source) => read(["check-attr", "-z", "--stdin", ...source, "filter"], paths).filter((_value, index) => index % 3 === 2))
    .find((value) => filters.has(value));
}
