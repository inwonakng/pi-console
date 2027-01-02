/** Pull requests through the gh CLI, which has the login. It runs in ubipi's own process, outside the Bash sandbox, from a
 * private directory and with fixed arguments. Node built-ins only: the service imports this file too. */
import { execFile } from "node:child_process";
import { stateDirectory } from "./git-sandbox.mjs";

/** There can be no pull request here. Anything else that goes wrong is an ordinary error and may work later. */
class GitHubUnavailable extends Error {}

/** Host and path of a remote, however it is written, so that SSH and HTTPS forms of one repository match. Only a URL with a
 * scheme has a port or a query. A password can contain "@", so everything up to the last one before the path is left out. */
export function remoteRepository(url) {
  const [, host, path] = (url.includes("://") ? /^[a-z+]+:\/\/(?:[^/]*@)?([^/:@]+)(?::\d+)?\/+([^?#]+)/i : /^(?:[^/]*@)?([^/:@]+):\/*(.+)$/).exec(url) ?? [];
  return host && path ? { host: host.toLowerCase(), path: path.replace(/\/+$/, "").replace(/\.git$/, "") } : undefined;
}

// gh can print what a server answered, so its output is matched here and never shown.
const FAILURES = [
  [/HTTP 405|merge queue/i, "GitHub refused the merge; check protections, merge method and queue requirements"],
  [/merge commits are not allowed/i, "the repository does not allow merge commits"],
  [/head branch was modified|head (?:commit|sha).*(?:match|modified)|expected head/i, "the pull request's head moved"],
  [/base branch was modified/i, "the default branch moved meanwhile; try again"],
  [/merge conflict|not mergeable: the merge commit cannot be cleanly created/i, "it conflicts with the default branch"],
  [/base branch policy|protected branch|repository rule|required status check|approving review/i, "branch protection does not allow it"],
  [/no commits between/i, "the default branch already contains these commits"],
  [/must have (?:admin|write|push)|resource not accessible|HTTP 403|permission/i, "the GitHub login has no permission for it, or a rate limit was reached"],
  [/HTTP 404|could not resolve to a/i, "GitHub does not show this repository or pull request to the current login"],
];

function gh(args, { input, signal } = {}) {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1", NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["GH_DEBUG", "DEBUG", "GH_FORCE_TTY", "CLICOLOR_FORCE", "GH_REPO"]) delete env[name];
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile("gh", args, { cwd: stateDirectory(), env, signal, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (signal?.aborted) return reject(signal.reason);
      if (error.code === "ENOENT") return reject(new GitHubUnavailable("the GitHub CLI (gh) is not installed on this host"));
      if (error.code === 4 || /HTTP 401|gh auth login/i.test(stderr)) return reject(new GitHubUnavailable("the GitHub CLI (gh) is not logged in on this host. The user can run `gh auth login`"));
      const reason = FAILURES.find(([pattern]) => pattern.test(stderr))?.[1];
      reject(new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${reason ?? (error.killed ? "GitHub did not answer in time" : "check the connection to GitHub and try again")}.`));
    });
    child.stdin.on("error", () => {}); // gh may exit before it has read everything.
    child.stdin.end(input);
  });
}

/** Recognize GitHub's own hosts without gh or a login, even if the repository path is invalid. */
async function githubHost(named, signal) {
  named = named?.replace(/\.$/, "");
  const host = named === "ssh.github.com" ? "github.com" : named;
  if (!host || !/^[a-z0-9][a-z0-9.-]*$/.test(host)) return;
  if (host === "github.com" || host.endsWith(".ghe.com") || host === process.env.GH_HOST?.toLowerCase()) return host;
  try {
    if ((await gh(["config", "get", "user", "--host", host], { signal })).trim()) return host;
  } catch {
    signal?.throwIfAborted();
  }
}

export async function isGitHubRemote(url, signal) {
  return !!await githubHost(remoteRepository(url)?.host, signal);
}

export async function githubRepository(url, signal) {
  const { host: named, path } = remoteRepository(url) ?? {};
  const [, owner, name] = /^([\w.-]+)\/([\w.-]+)$/.exec(path ?? "") ?? [];
  const host = owner && await githubHost(named, signal);
  if (!host || [owner, name].some(part => /^\.+$/.test(part))) {
    throw new GitHubUnavailable("Unsupported GitHub remote. Check the remote and gh login.");
  }
  return `${host}/${owner}/${name}`;
}

// gh pr merge can enable auto-merge or select a queue's merge method. Request only a normal, pinned merge.
async function pulls(repository, suffix, signal, method = "GET", body) {
  const [host, owner, name] = repository.split("/");
  const output = await gh(["api", "--hostname", host, "--method", method, `repos/${owner}/${name}/pulls${suffix}`,
    ...(body ? ["--input", "-"] : [])], { signal, input: JSON.stringify(body) });
  try { return JSON.parse(output); }
  catch { throw new Error("Invalid reply from GitHub. Check the pull request before retrying."); }
}

function checked(repository, pr, { number, head, base, commit }) {
  const url = `https://${repository}/pull/${pr?.number}`;
  const repo = repository.slice(repository.indexOf("/") + 1).toLowerCase();
  if (!Number.isSafeInteger(pr?.number) || pr.number < 1 || number !== undefined && pr.number !== number
    || pr.html_url?.toLowerCase() !== url.toLowerCase() || pr.base?.repo?.full_name?.toLowerCase() !== repo
    || pr.head?.repo?.full_name?.toLowerCase() !== repo || pr.head.ref !== head || pr.base.ref !== base
    || pr.head.sha !== commit || !/^[a-f0-9]{40}$/.test(pr.base.sha)) {
    throw new Error("GitHub pull request does not match the expected repository, number, branches and published commit. Check for changes before retrying.");
  }
  const merged = pr.merged === true && pr.state === "closed";
  if (merged && !/^[a-f0-9]{40}$/.test(pr.merge_commit_sha)) throw new Error("GitHub has not reported the merge commit yet. Retry to confirm.");
  return { number: pr.number, url: pr.html_url, baseCommit: pr.base.sha, draft: pr.draft === true,
    state: merged ? "MERGED" : pr.state === "open" ? "OPEN" : "CLOSED", mergeCommit: merged ? pr.merge_commit_sha : undefined };
}

export async function viewPullRequest(repository, expected, signal) {
  if (!Number.isSafeInteger(expected.number) || expected.number < 1) throw new Error("Invalid pull request number.");
  const pr = checked(repository, await pulls(repository, `/${expected.number}`, signal), expected);
  if (expected.url && (pr.url !== expected.url || pr.state === "CLOSED" || pr.draft)) {
    throw new Error("The expected PR changed, was closed or is a draft. Check its status before retrying.");
  }
  return pr;
}

export async function openPullRequest(repository, expected, message, signal) {
  const { head, base } = expected;
  const [, owner, name] = repository.split("/");
  const query = new URLSearchParams({ state: "open", head: `${owner}:${head}`, base });
  const find = async () => {
    const results = await pulls(repository, `?${query}`, signal);
    const match = results.find(pr => pr.head?.repo?.full_name?.toLowerCase() === `${owner}/${name}`.toLowerCase());
    return match && checked(repository, match, expected);
  };
  const existing = await find();
  if (existing) return existing;
  const [title, ...body] = message.trim().split("\n");
  let created;
  try { created = await pulls(repository, "", signal, "POST", { head, base, title, body: body.join("\n").trim() }); }
  catch (error) {
    if (error instanceof GitHubUnavailable || signal?.aborted) throw error;
    const found = await find().catch(() => undefined);
    if (found) return found;
    throw error;
  }
  return checked(repository, created, expected);
}

/** The caller rechecks its Git refs and authorization immediately before this call. A lost response is not a rejection. */
export async function mergePullRequest(repository, expected) {
  let failure;
  try { await pulls(repository, `/${expected.number}/merge`, undefined, "PUT", { sha: expected.commit, merge_method: "merge" }); }
  catch (error) {
    if (error instanceof GitHubUnavailable) throw error;
    failure = error;
  }
  const after = await viewPullRequest(repository, expected).catch(() => {
    throw new Error("GitHub merge outcome unknown. Retry to check the same pull request.");
  });
  if (after.state === "MERGED") return after;
  if (failure) throw failure;
  throw new Error("GitHub has not confirmed a merge. Check the PR and any merge queue, then retry.");
}
