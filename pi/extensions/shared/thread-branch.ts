import { githubRepository, remoteRepository as repository } from "./github.mjs";
import { hasBranchTrailer, isLegacyThreadBranch, isNamedThreadBranch, isThreadBranchRef, threadBranchName } from "./thread-branch-name.mjs";
import { backgroundGit, git, listRemoteHeads, primaryRemote, remoteGit, text as gitText, trustedEnvironment, upstream } from "./workspace-commits";

/** Pushes ignore replacement refs, so nothing here may see history through them. */
const text = (root: string, args: string[]) => gitText(root, ["--no-replace-objects", ...args]);

/** The calling thread, and the current name and remotes of its project. */
export type ProjectThread = { threadId: string; name: string; projectName?: string; repos?: string[]; managed?: boolean };

type Published = { commit: string; tree: string };
/** A thread's branch in one repository, kept on the record of the workspace that published last. */
export type ThreadBranch = {
  /** Name of the Git remote, and the full ref. Both are fixed at the first push. */
  remote: string; ref: string;
  /** The listed URL or the credential-free GitHub URL of an external checkout. */
  repo: string;
  /** Host and path that the Git remote pointed to at the last publish, without any user name or password. */
  at: string;
  /** The last push known to have arrived. */
  published?: Published;
  pr?: { number: number; url: string; target: string; base: string; sourceTree: string; mergeCommit?: string };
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

/** `refs/heads/<thread-name>-<short-id>`, for a first push. The thread can be renamed afterwards, the ref does not change. */
export function threadBranchRef({ name, threadId }: Pick<ProjectThread, "name" | "threadId">): string {
  return `refs/heads/${threadBranchName(name, threadId)}`;
}

/** Managed checkouts stay bound to their project. An external checkout can publish to its own
 * GitHub destination. Never infer a destination from a secondary GitHub mirror. */
export async function publicationRemote(root: string, repos: ProjectThread["repos"], managedCheckout: boolean, current?: string, signal?: AbortSignal) {
  if (managedCheckout) return threadRemote(root, repos, current);
  const remote = current ?? primaryRemote(root, text(root, ["remote"]).split("\n").filter(Boolean));
  if (!remote) throw new Error("Select an upstream or origin before publishing.");
  const url = remoteUrl(root, remote);
  const destination = threadRemote(root, undefined, remote);
  const listed = repos?.find(repo => sameRepository(url, repo));
  if (listed) return { ...destination, repo: listed };
  const canonical = await githubRepository(url, signal);
  // Keep the transport pinned, but report the same project URL for both GitHub SSH endpoints.
  const repo = repos?.find(entry => repositoryAt(entry)?.replace(/^ssh\.github\.com\//, "github.com/") === canonical);
  return { ...destination, repo: repo ?? `https://${canonical}` };
}

/** The Git remote of one of the project's repositories, and that repository as the project lists it. A branch goes nowhere
 * else, so the remote of an existing branch is checked again. */
export function threadRemote(root: string, repos: ProjectThread["repos"], current?: string): { remote: string; repo: string; at: string } {
  if (!repos) {
    const remote = current ?? upstream(root)?.remote ?? "origin";
    const at = repositoryAt(remoteUrl(root, remote));
    if (!at) throw new Error("A GitHub upstream or origin remote is required.");
    return { remote, at, repo: `https://${at}` };
  }
  const accepted = new Map<string, { remote: string; repo: string; at: string }>();
  for (const remote of text(root, ["remote"]).split("\n").filter(Boolean)) {
    const at = repositoryAt(remoteUrl(root, remote));
    if (!at) continue;
    const repo = repos.find(repo => repositoryAt(repo) === at);
    if (repo) accepted.set(remote, { remote, repo, at });
  }
  if (current) {
    const existing = accepted.get(current);
    if (!existing) throw new Error(`This thread's branch is on the Git remote ${current}, which no longer belongs to one of the project's repositories in this checkout. Nothing was pushed.`);
    return existing;
  }
  const selected = accepted.get(upstream(root)?.remote ?? "") ?? accepted.get("origin") ?? accepted.values().next().value;
  if (!selected) throw new Error("This checkout has no Git remote that belongs to one of the project's repositories.");
  return selected;
}

const remoteUrl = (root: string, remote: string): string => text(root, ["config", "--default", "", "--get", `remote.${remote}.url`]);
/** The only form of a remote's URL that is stored or shown: the URL itself can contain a password. */
function repositoryAt(url: string): string | undefined {
  const at = repository(url);
  return at && `${at.host}/${at.path}`;
}

export function sameRepository(left: string, right: string): boolean {
  const at = repositoryAt(left);
  return !!at && at === repositoryAt(right);
}

/** Whether a commit landed on a remote and is still in effect, from what the last push or fetch left here. Only the remote's default
 * branch and the upstream of `branch`, where the work was integrated, count: a thread's own tracking ref always contains its work. */
export function commitMerged(root: string, oid: string, remote: string | undefined, branch: string | undefined, threadRefs: ReadonlySet<string>): boolean {
  const target = branch ? upstream(root, branch) : undefined;
  const landing = [...(remote ? [text(root, ["for-each-ref", "--format=%(symref)", `refs/remotes/${remote}/HEAD`])] : []),
    ...(target && !isLegacyThreadBranch(target.ref) && !threadRefs.has(target.ref) ? [target.tracking] : [])].filter(Boolean);
  const refs = landing.length ? text(root, ["for-each-ref", `--contains=${oid}`, "--format=%(refname)", ...landing]).split("\n").filter((ref) => landing.includes(ref)) : [];
  // A revert can name an abbreviated commit, so its message is compared here.
  const reverted = (commit: string): boolean => text(root, ["log", "--no-show-signature", "--format=%H%n%B%x00", "--extended-regexp",
    `--grep=^(Ubipi-Reverts: |This reverts commit )${commit.slice(0, 7)}`, "HEAD", ...refs, `^${commit}`, "--"]).split("\0").some((entry) => {
    const [later, ...message] = entry.trim().split("\n");
    return message.some((line) => {
      const named = /^(?:Ubipi-Reverts: |This reverts commit )([0-9a-f]{7,64})\b/.exec(line)?.[1];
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
  const env = { ...process.env, UBIPI_PLAIN_DRIVER: PLAIN_DRIVER };
  const args = ["--no-replace-objects", "-c", "merge.default=text", "-c", "merge.renames=true", "-c", "merge.renameLimit=0",
    "-c", "merge.directoryRenames=conflict", "-c", "merge.renormalize=false",
    // Unlike -c, this also takes names that contain "=".
    ...drivers.map((key) => `--config-env=${key}=UBIPI_PLAIN_DRIVER`)];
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

/** What the remote's branches point to now, and the full ref of its default branch if the remote says. */
export async function remoteHeads(root: string, remote: string, signal?: AbortSignal, run = remoteGit): Promise<{ heads: Map<string, string>; target?: string }> {
  const url = text(root, ["remote", "get-url", "--", remote]);
  if (!url || text(root, ["remote", "get-url", "--push", "--all", "--", remote]) !== url
    || text(root, ["config", "--bool", "--default", "false", "--get", `remote.${remote}.mirror`]) !== "false") {
    throw new Error(`Thread branches need a single, non-mirrored URL for ${remote}.`);
  }
  return listRemoteHeads(root, remote, "refs/heads/*", signal, run);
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

export function threadCommitHasMessage(root: string, commit: string, message: string): boolean {
  return text(root, ["show", "--no-patch", "--no-show-signature", "--encoding=none", "--format=%B", commit]) === message.trimEnd();
}

/** Whether ubipi made this commit for this branch. */
export function madeForBranch(root: string, commit: string, ref: string): boolean {
  return hasBranchTrailer(text(root, ["show", "--no-patch", "--no-show-signature", "--format=%(trailers:only,unfold)", commit]), ref);
}

/** The parents of a commit that is made beside the user's branch: the published commit, and `base` where that is newer. */
export function separateParents(root: string, published: Published | undefined, base: string): string[] {
  const contained = published && !text(root, ["rev-list", "--max-count=1", base, `^${published.commit}`]);
  return [...(published ? [published.commit] : []), ...(contained ? [] : [base])];
}

/** Commit the thread's work with the user's Git identity. An earlier attempt with the same content and message is used again. */
export function commitThreadBranch(root: string, { attempts = [] }: ThreadBranch, parents: string[], tree: string, message: string): Published {
  const repeated = attempts.find((attempt) => attempt.tree === tree
    && text(root, ["rev-list", "--parents", "--max-count=1", attempt.commit]) === [attempt.commit, ...parents].join(" ")
    && threadCommitHasMessage(root, attempt.commit, message));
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
  // The record is only a file, and its commit would satisfy the lease of any branch. Other branches can have this form too.
  if (!isThreadBranchRef(ref)) throw new Error(`Not a thread branch: ${ref}`);
  const url = remoteUrl(root, remote);
  if (!url) return "no-remote";
  if (repositoryAt(url) !== at) return "elsewhere";
  const { heads, target } = await remoteHeads(root, remote, undefined, backgroundGit), live = heads.get(ref);
  if (live === undefined) {
    if (attempts.length && Date.now() - Date.parse(updatedAt) < 10 * 60_000) throw new Error("An unanswered push can still arrive.");
    return "deleted";
  }
  if (![published, ...attempts].some((push) => push?.commit === live)) return "moved";
  if (!target || ref === target) throw new Error(`Not deleting ${ref}: it is, or could be, the default branch.`);
  if (branch.pr?.mergeCommit && (target !== branch.pr.target || text(root, ["merge-base", live, heads.get(target)!]) !== live)) {
    throw new Error("The default branch no longer confirms this PR. Keeping the branch.");
  }
  if (isNamedThreadBranch(ref) && !madeForBranch(root, live, ref)) throw new Error(`Not deleting ${ref}: its commit was not made for this branch.`);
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
