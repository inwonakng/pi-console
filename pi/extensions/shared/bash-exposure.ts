import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathInside } from "./paths";

// Sandboxed Bash can make a repository, with any settings, wherever it can write. Network and signing commands run outside the
// sandbox, so there they only use a repository that existed before Bash could write to that place.
type Exposure = { paths: Set<string>; repositories: Map<string, string> };
const key = Symbol.for("pi.agent.extensions.bash-exposure");
const globals = globalThis as typeof globalThis & Record<symbol, Exposure | undefined>;
const state: Exposure = globals[key] ??= { paths: new Set(), repositories: new Map() };

const canonical = (path: string): string => { try { return realpathSync.native(path); } catch { return resolve(path); } };
/** A directory keeps this for as long as it exists. An inode number alone can return after a deletion; where the file system has no
 * birth time, that is always 0. */
function identity(path: string): string | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : undefined;
  } catch { return undefined; }
}
const exposed = (path: string): boolean => [...state.paths].some((parent) => pathInside(parent, path));

/** Record the repository at a checkout, unless Bash could already have made it. */
export function rememberRepository(root: string): void {
  const directory = join(canonical(root), ".git"), id = identity(directory);
  if (id && !exposed(directory)) state.repositories.set(directory, id);
}

/** Call before Bash can write to these paths. They count from then on, also when the permission ends. */
export function exposeToBash(paths: string[]): void {
  const added = paths.map(canonical).filter((path) => !state.paths.has(path));
  added.forEach(rememberRepository);
  for (const path of added) state.paths.add(path);
}

/** For a new conversation: what is there now is what the user starts it with. */
export function forgetExposure(): void {
  state.paths.clear();
  state.repositories.clear();
}

/** `common` is the Git directory of the checkout at `root`, which can be a linked worktree of it. */
export function assertNotMadeByBash(root: string, common: string): void {
  if (!exposed(common)) return rememberRepository(root);
  const checkout = dirname(common), consequence = "Network and signing commands do not run there.";
  const id = identity(common);
  if (basename(common) !== ".git" || !id || state.repositories.get(common) !== id) {
    throw new Error(`The Git directory ${common} is where sandboxed Bash can write, and was not known when this session started. ${consequence} If you made it, start a new session in its checkout or run the command yourself.`);
  }
  // Elsewhere the Bash sandbox leaves .git/config and hooks writable.
  if (checkout !== canonical(process.cwd())) {
    throw new Error(`Sandboxed Bash can write to ${checkout}, and its Git settings are only protected in the directory where Pi was started, ${process.cwd()}. ${consequence} Start a session in ${checkout}, or run the command yourself.`);
  }
}
