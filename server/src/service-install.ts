import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { serviceBuild, serviceInstallation } from "./service-paths.js";

const exec = promisify(execFile);
const repository = "https://github.com/inwonakng/ubipi.git";
const sha = /^[0-9a-f]{40}$/;
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };

async function releaseTag(): Promise<string> {
  const response = await fetch("https://api.github.com/repos/inwonakng/ubipi/releases/latest");
  if (!response.ok) throw new Error(`GitHub release lookup failed (HTTP ${response.status})`);
  const { draft, prerelease, tag_name: tag } = await response.json();
  if (draft || prerelease || typeof tag !== "string" || !/^v\d+(\.\d+)+$/.test(tag)) throw new Error("Invalid published release");
  return tag;
}

async function target(cwd: string, dev: boolean) {
  const tag = dev ? "" : await releaseTag();
  const ref = dev ? "refs/heads/main" : `refs/tags/${tag}`;
  const peeled = `${ref}^{}`;
  const { stdout } = await exec("git", ["ls-remote", "--exit-code", repository, ref, ...(dev ? [] : [peeled])], { cwd, env });
  // Annotated tags have a separate peeled commit.
  const refs = new Map(stdout.trim().split("\n").map(line => {
    const [commit, name] = line.split("\t");
    return [name, commit];
  }));
  const commit = refs.get(peeled) ?? refs.get(ref);
  if (!commit || !sha.test(commit)) throw new Error("Invalid upstream commit");
  return { commit, tag };
}

async function marker(path: string) {
  const data = await readFile(join(path, ".ubipi-install"), "utf8");
  const field = (name: string) => data.match(new RegExp(`^${name}=(.+)$`, "m"))?.[1] ?? "";
  // Updates run the previously installed script, which may still write the old name.
  const channel = field("channel");
  return { channel: channel === "nightly" ? "dev" : channel, commit: field("commit"), mode: field("mode"), bin: field("bin_dir"),
    source: field("source"), dirty: field("dirty") === "1", ref: field("ref") };
}

/** Only this host chooses the source, revision, installation and command paths. */
export async function planInstall(appRoot: string) {
  const { application, versions } = await serviceInstallation(appRoot);
  if (!versions) throw new Error("Updates require a managed installation");
  const root = dirname(versions), selected = await realpath(application);
  const current = await marker(selected);
  const dev = current.channel === "dev";
  if (!["dev", "stable"].includes(current.channel) || !isAbsolute(current.bin) || !sha.test(current.commit)
    || !["full", "server-only"].includes(current.mode) || current.source !== repository) {
    throw new Error("Missing installation metadata. Reinstall manually first.");
  }
  const { commit, tag } = await target(root, dev);
  const running = await marker(appRoot);
  const replacesLocal = current.ref === "checkout" || running.ref === "checkout";
  return {
    summary: { commit, tag, replacesLocal, upToDate: !replacesLocal && running.commit === commit && !running.dirty,
      running: running.commit.slice(0, 10) + (running.dirty ? "*" : ""), installed: current.commit.slice(0, 10) },
    async install() {
      if (await realpath(application) !== selected) throw new Error("Selected installation changed. Check again.");
      const script = join(selected, "scripts/install.sh");
      try {
        await exec("bash", [script, ...(dev ? ["--dev"] : ["--version", tag])], { cwd: root, env: { ...env,
          UBIPI_INSTALL_DIR: root, UBIPI_BIN_DIR: current.bin,
          UBIPI_UPDATE_COMMIT: commit } });
      } catch (error) {
        const log = (error as { stderr?: string }).stderr?.match(/Full installation log: (.+)/)?.[1];
        throw new Error(log ? `Installation failed. See ${log} on this host.` : "Installation failed. Check installer prerequisites and service PATH.");
      }
      const next = await realpath(application);
      const build = await marker(next);
      if (dirname(next) !== versions || build.channel !== current.channel || build.mode !== current.mode || build.commit !== commit
        || build.dirty || build.ref !== (dev ? "main" : tag)) throw new Error("Installed build does not match the target");
      return serviceBuild(next);
    },
  };
}
