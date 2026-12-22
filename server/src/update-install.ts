import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { serviceBuild, serviceInstallation } from "./service-paths.js";
import type { Channel } from "./session-catalog.js";

const exec = promisify(execFile);
const repository = "https://github.com/inwonakng/pi-console.git";
const sha = /^[0-9a-f]{40}$/;
const environment = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" });

async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await exec("git", args, { cwd, env: environment() });
    return stdout.trim();
  } catch {
    throw new Error(`git ${args[0]} failed. Check the checkout, upstream and service network access.`);
  }
}

async function marker(root: string, channel: Channel) {
  const data = await readFile(join(root, ".pi-console-install"), "utf8");
  const field = (key: string) => data.match(new RegExp(`^${key}=(.+)$`, "m"))?.[1] ?? "";
  const commit = field("commit"), mode = field("mode"), bin = field("bin_dir"), checkout = field("checkout");
  if (field("channel") !== channel || !sha.test(commit) || !["full", "server-only"].includes(mode)
    || channel === "dev" && !isAbsolute(checkout) || channel === "stable" && field("source") !== repository) {
    throw new Error("Invalid installation marker. Reinstall manually.");
  }
  return { commit, mode, bin, checkout, dirty: field("dirty") === "1", ref: field("ref") };
}

async function stableTarget(cwd: string) {
  const response = await fetch("https://api.github.com/repos/inwonakng/pi-console/releases/latest");
  if (!response.ok) throw new Error(`Latest release lookup failed (HTTP ${response.status})`);
  const release = await response.json();
  const tag = release.tag_name;
  if (release.draft || release.prerelease || typeof tag !== "string" || !/^v\d+(?:\.\d+)+$/.test(tag)) {
    throw new Error("Invalid latest published release");
  }
  const ref = `refs/tags/${tag}`;
  const refs = await git(cwd, "ls-remote", "--exit-code", repository, ref, `${ref}^{}`);
  const tags = new Map(refs.split("\n").map(line => { const [id, name] = line.split("\t"); return [name, id]; }));
  const commit = tags.get(`${ref}^{}`) ?? tags.get(ref);
  if (!commit || !sha.test(commit)) throw new Error("Could not pin release tag");
  return { commit, tag, branch: undefined, head: undefined };
}

async function cleanHead(cwd: string) {
  if (await git(cwd, "rev-parse", "--show-toplevel") !== cwd) throw new Error("Dev checkout root changed");
  if (await git(cwd, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")) {
    throw new Error("Uncommitted changes. Commit and push or clean the dev checkout first.");
  }
  const branch = await git(cwd, "branch", "--show-current");
  if (!branch) throw new Error("Dev checkout is detached. Check out a tracking branch first.");
  return { branch, head: await git(cwd, "rev-parse", "HEAD") };
}

async function devTarget(cwd: string) {
  const { branch, head } = await cleanHead(cwd);
  const [remote, source, tracking] = (await git(cwd, "for-each-ref", "--format=%(upstream:remotename) %(upstream:remoteref) %(upstream)", `refs/heads/${branch}`)).split(" ");
  if (!remote || remote === "." || !source?.startsWith("refs/heads/") || !tracking?.startsWith("refs/remotes/")) {
    throw new Error("Configure a remote upstream for the dev branch first.");
  }
  // Supervised services don't inherit the desktop SSH agent. Use HTTPS for GitHub.
  const url = (await git(cwd, "remote", "get-url", "--", remote)).replace(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)/, "https://github.com/");
  if (!url.startsWith("https://")) throw new Error("Dev updates require an HTTPS or GitHub upstream");
  await git(cwd, "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", url, `+${source}:${tracking}`);
  const commit = await git(cwd, "rev-parse", tracking);
  if (!sha.test(commit) || await git(cwd, "merge-base", head, commit) !== head) {
    throw new Error("Unpushed commits or diverged dev checkout. Resolve and push first.");
  }
  return { branch, head, commit, tag: "" };
}

async function installed(appRoot: string, channel: Channel) {
  const { application, versions } = await serviceInstallation(appRoot, channel);
  if (!versions) throw new Error("Updates require a managed installation. Run the installer manually first.");
  const selected = await realpath(application);
  const current = await marker(selected, channel);
  const running = await marker(appRoot, channel);
  return { selected, current, running, root: dirname(versions) };
}

export async function prepareInstall(appRoot: string, channel: Channel) {
  const { current, running, root, selected } = await installed(appRoot, channel);
  if (!isAbsolute(current.bin)) throw new Error("Reinstall manually to record the command directory before updating");
  const target = channel === "dev" ? await devTarget(current.checkout) : await stableTarget(root);
  const { tag, commit } = target;
  const label = (build: typeof current) => build.commit.slice(0, 10) + (build.dirty ? "*" : "");
  return {
    summary: { tag, commit, running: label(running), installed: label(current) },
    async install() {
      if (await realpath(join(root, "current")) !== selected) throw new Error("Installation changed. Check again.");
      if (target.branch) {
        const { head, branch } = await cleanHead(current.checkout);
        if (head !== target.head || branch !== target.branch) throw new Error("Checkout changed. Check again.");
        if (head !== commit) await git(current.checkout, "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", commit);
      }
      const dev = channel === "dev";
      const script = join(selected, "scripts", dev ? "install-dev.sh" : "install.sh");
      const env = { ...environment(), PI_CONSOLE_BIN_DIR: current.bin, PI_CONSOLE_UPDATE_COMMIT: commit,
        PI_CONSOLE_UPDATE_CHECKOUT: current.checkout, [dev ? "PI_CONSOLE_DEV_INSTALL_DIR" : "PI_CONSOLE_INSTALL_DIR"]: root };
      try {
        await exec("bash", [script, ...dev ? [] : ["--version", tag]], { cwd: root, env });
      } catch (error) {
        const log = (error as { stderr?: string }).stderr?.match(/Full installation log: (.+)/)?.[1];
        throw new Error(`Installation failed. ${log ? `See ${log} on this host.` : "Check the service PATH and installer prerequisites."}`);
      }
      const next = await installed(appRoot, channel);
      if (next.current.commit !== commit || next.current.dirty || next.current.mode !== current.mode || !dev && next.current.ref !== tag) {
        throw new Error("Installed version does not match the requested update");
      }
      return serviceBuild(next.selected);
    },
    async checkReady(build: string) {
      if (await serviceBuild(join(root, "current")) !== build) throw new Error("Selected installation changed. Check again.");
      if (current.checkout) {
        const { head, branch } = await cleanHead(current.checkout);
        if (head !== commit || branch !== target.branch) throw new Error("Checkout changed during update");
      }
    },
  };
}
