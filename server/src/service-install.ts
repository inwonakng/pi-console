import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { assertOwnSettings, gitAsync } from "../../pi/extensions/shared/git-sandbox.mjs";
import { serviceBuild, serviceInstallation } from "./service-paths.js";
import type { Channel } from "./session-catalog.js";

const exec = promisify(execFile);
const repository = "https://github.com/inwonakng/pi-console.git";
const sha = /^[0-9a-f]{40}$/;
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };

async function git(cwd: string, ...args: string[]): Promise<string> {
  try { return (await exec("git", args, { cwd, env })).stdout.trim(); }
  catch { throw new Error(`git ${args[0]} failed. Check the dev checkout or service access to the upstream.`); }
}

async function release(root: string) {
  const response = await fetch("https://api.github.com/repos/inwonakng/pi-console/releases/latest");
  if (!response.ok) throw new Error(`GitHub release lookup failed (HTTP ${response.status})`);
  const { draft, prerelease, tag_name: tag } = await response.json();
  if (draft || prerelease || typeof tag !== "string" || !/^v\d+(\.\d+)+$/.test(tag)) throw new Error("Invalid published release");
  const ref = `refs/tags/${tag}`;
  const refs = await git(root, "ls-remote", "--exit-code", repository, ref, `${ref}^{}`);
  // Annotated tags have a separate peeled commit.
  const lines = refs.split("\n");
  const commit = (lines.find(line => line.endsWith("^{}")) ?? lines[0]).split("\t")[0];
  return { commit, tag };
}

async function cleanBranch(cwd: string) {
  if (await git(cwd, "rev-parse", "--show-toplevel") !== cwd) throw new Error("Dev checkout root changed");
  assertOwnSettings(cwd); // the fetch and merge after this run outside the sandbox
  // Status runs the filters that the repository's settings name.
  const { status, stdout } = await gitAsync(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"], { root: cwd, may: ["store"] }, { env });
  if (status !== 0) throw new Error("git status failed. Check the dev checkout.");
  if (stdout.length) {
    throw new Error("Dev checkout has uncommitted changes. Commit and push or clean it first.");
  }
  const branch = await git(cwd, "branch", "--show-current");
  if (!branch) throw new Error("Dev checkout has a detached HEAD");
  return { branch, head: await git(cwd, "rev-parse", "HEAD") };
}

async function upstream(cwd: string) {
  const { branch, head } = await cleanBranch(cwd);
  const format = "%(upstream:remotename) %(upstream:remoteref) %(upstream)";
  const [remote, source, tracking] = (await git(cwd, "for-each-ref", `--format=${format}`, `refs/heads/${branch}`)).split(" ");
  if (!remote || remote === "." || !source?.startsWith("refs/heads/") || !tracking?.startsWith("refs/remotes/")) {
    throw new Error("Set a remote upstream for the dev branch first");
  }
  // Services don't inherit the user's SSH agent. Fetch public GitHub checkouts over HTTPS.
  const url = (await git(cwd, "remote", "get-url", "--", remote)).replace(/^(git@github\.com:|ssh:\/\/git@github\.com\/)/, "https://github.com/");
  if (!url.startsWith("https://")) throw new Error("Dev updates need an HTTPS or GitHub upstream");
  await git(cwd, "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", url, `+${source}:${tracking}`);
  const commit = await git(cwd, "rev-parse", tracking);
  if (await git(cwd, "merge-base", head, commit) !== head) throw new Error("Unpushed or diverged dev commits. Resolve and push first.");
  return { branch, head, commit, tag: "" };
}

async function marker(path: string) {
  const data = await readFile(join(path, ".pi-console-install"), "utf8");
  const field = (name: string) => data.match(new RegExp(`^${name}=(.+)$`, "m"))?.[1] ?? "";
  return { channel: field("channel"), commit: field("commit"), mode: field("mode"), bin: field("bin_dir"),
    checkout: field("checkout"), source: field("source"), dirty: field("dirty") === "1", ref: field("ref") };
}

/** Only this host chooses the source, revision, installation and command paths. */
export async function planInstall(appRoot: string, channel: Channel) {
  const { application, versions } = await serviceInstallation(appRoot, channel);
  if (!versions) throw new Error("Updates require a managed installation");
  const root = dirname(versions), selected = await realpath(application);
  const current = await marker(selected);
  const dev = channel === "dev";
  if (current.channel !== channel || !isAbsolute(current.bin) || !sha.test(current.commit)
    || !["full", "server-only"].includes(current.mode) || (dev ? !isAbsolute(current.checkout) : current.source !== repository)) {
    throw new Error("Missing installation metadata. Reinstall manually first.");
  }
  const checkout = dev ? await upstream(current.checkout) : undefined;
  const { commit, tag } = checkout ?? await release(root);
  if (!sha.test(commit)) throw new Error("Invalid upstream commit");
  const running = await marker(appRoot);
  return {
    summary: { commit, tag, upToDate: running.commit === commit && !running.dirty,
      running: running.commit.slice(0, 10) + (running.dirty ? "*" : ""), installed: current.commit.slice(0, 10) },
    async install() {
      if (await realpath(application) !== selected) throw new Error("Selected installation changed. Check again.");
      if (checkout) {
        const { branch, head } = await cleanBranch(current.checkout);
        if (branch !== checkout.branch || head !== checkout.head) throw new Error("Dev checkout changed. Check again.");
        if (head !== commit) await git(current.checkout, "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", commit);
      }
      const script = join(selected, "scripts", dev ? "install-dev.sh" : "install.sh");
      try {
        await exec("bash", dev ? [script] : [script, "--version", tag], { cwd: root, env: { ...env,
          [dev ? "PI_CONSOLE_DEV_INSTALL_DIR" : "PI_CONSOLE_INSTALL_DIR"]: root, PI_CONSOLE_BIN_DIR: current.bin,
          PI_CONSOLE_UPDATE_COMMIT: commit, PI_CONSOLE_UPDATE_CHECKOUT: current.checkout } });
      } catch (error) {
        const log = (error as { stderr?: string }).stderr?.match(/Full installation log: (.+)/)?.[1];
        throw new Error(log ? `Installation failed. See ${log} on this host.` : "Installation failed. Check installer prerequisites and service PATH.");
      }
      const next = await realpath(application);
      const build = await marker(next);
      if (dirname(next) !== versions || build.channel !== channel || build.mode !== current.mode || build.commit !== commit
        || build.dirty || !dev && build.ref !== tag) throw new Error("Installed build does not match the target");
      return serviceBuild(next);
    },
  };
}
