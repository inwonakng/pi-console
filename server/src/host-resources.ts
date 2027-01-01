import { checkPi } from "../../pi/scripts/check-pi.mjs";
import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";

const DEFAULT_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export type HostResourcesOptions = {
  root?: string;
  appRoot: string;
  /** An explicit host path, not a command to look up in a frontend's PATH. */
  binary: string;
  /** Host launch environment; when omitted, use the service process environment. */
  environment?: NodeJS.ProcessEnv;
};

export type HostResources = {
  /** Canonical private profile; defaults to HOME/.local/state/ubipi/service
   * on both Linux and macOS, independent of release directories and XDG overrides. */
  readonly root: string;
  readonly appRoot: string;
  readonly binary: string;
  readonly environment: NodeJS.ProcessEnv;
};

/** Prepare host-owned resources only: never call with an environment supplied by a client.
 * Pin resolved paths, not mutable launcher links such as `current`, so an update
 * takes effect only when the service restarts. */
export async function prepareHostResources(options: HostResourcesOptions): Promise<HostResources> {
  const environment = hostEnvironment(options.environment ?? process.env);
  const appRoot = await realpath(resolve(options.appRoot));
  checkPi(options.binary, environment);
  const binary = await resolveManagedLauncher(await realpath(resolve(options.binary)), environment);
  if (!(await lstat(appRoot)).isDirectory()) throw new Error("Application root must be a host directory");
  if (!(await lstat(binary)).isFile()) throw new Error("Pi binary must be a host file");
  await access(binary, constants.X_OK);
  const bundledRoot = join(appRoot, "pi");
  if (!(await lstat(bundledRoot)).isDirectory()) throw new Error("Bundled Pi resources must be a directory");
  const rootPath = resolve(options.root ?? join(environment.HOME!, ".local", "state", "ubipi", "service"));
  await mkdir(rootPath, { recursive: true, mode: 0o700 });
  const profile = await lstat(rootPath);
  if (!profile.isDirectory() || profile.uid !== process.getuid?.() || (profile.mode & 0o077) !== 0) {
    throw new Error(`Service profile must be owned by this user with mode 0700: ${rootPath}`);
  }
  const root = await realpath(rootPath);
  return Object.freeze({ root, appRoot, binary, environment: Object.freeze(environment) });
}

function hostEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (/^(?:NVIM|VIM|TMUX|REX_)/.test(key) || key === "OSC7577_TOKEN"
      || /^(?:ITERM|KITTY)_/.test(key)
      || /^UBIPI_(?!(?:NOTIFICATION|COMPLETION|PERMISSION|ERROR)_)/.test(key)
      || ["PI_BINARY", "PI_THREAD_DIR", "PI_INTERACTION_MODE", "TERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "COLORTERM", "WINDOWID"].includes(key)) continue;
    environment[key] = value;
  }
  const home = environment.HOME || homedir();
  if (!isAbsolute(home)) throw new Error("Host HOME must be an absolute path");
  environment.HOME = home;
  environment.PATH ||= DEFAULT_PATH;
  return environment;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Resolve the installer's launcher without executing shell code or retaining its
 * mutable version selector. Processes must execute the same release. */
async function resolveManagedLauncher(binary: string, environment: NodeJS.ProcessEnv): Promise<string> {
  if (basename(binary) !== "pi" || basename(dirname(binary)) !== "bin") return binary;
  const root = join(dirname(dirname(binary)), "install");
  const markerPath = join(root, "managed-install.json");
  let marker: unknown;
  try { marker = JSON.parse(await readFile(markerPath, "utf8")); }
  catch (error) { if (missing(error)) return binary; throw error; }
  if (!marker || typeof marker !== "object" || !("kind" in marker) || marker.kind !== "pi-managed-install"
    || !("schemaVersion" in marker) || marker.schemaVersion !== 1 || !("layout" in marker) || marker.layout !== "releases-v1") {
    throw new Error(`Managed Pi install marker is invalid: ${markerPath}`);
  }
  const versionPath = join(root, "current-version");
  const version = (await readFile(versionPath, "utf8")).split("\n", 1)[0];
  if (!/^[0-9A-Za-z._+-]+$/.test(version) || version === "." || version === "..") {
    throw new Error(`Managed Pi version file is invalid: ${versionPath}`);
  }
  const resolved = await realpath(join(root, "releases", version, "node_modules", ".bin", "pi"));
  environment.PI_MANAGED_INSTALL_ROOT = root;
  // Preserve the launcher's Node/npm PATH setup, but pin the resolved directory.
  const nodeBin = join(environment.XDG_DATA_HOME || join(environment.HOME!, ".local", "share"), "pi-node", "current", "bin");
  try {
    await access(join(nodeBin, "node"), constants.X_OK);
    environment.PATH = `${await realpath(nodeBin)}${delimiter}${environment.PATH}`;
  } catch (error) {
    if (!missing(error) && (error as NodeJS.ErrnoException).code !== "EACCES") throw error;
  }
  return resolved;
}
