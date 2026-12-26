import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathInside } from "./paths";
import { canonicalPath } from "./permissions";

/** Files of a Git directory that set commands, or that name another directory to read them from. */
const CONFIG = ["config", "config.worktree", "commondir"];

/** macOS ignores case, and a path that does not exist yet keeps the case it was asked for in. */
const fold = (name: string) => name.toUpperCase().toLowerCase();

function attempt<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}
const exists = (path: string) => attempt(() => lstatSync(path)) !== undefined;
/** Regular files only: reading a named pipe would block. */
const readFile = (path: string) => attempt(() => statSync(path).isFile() ? readFileSync(path, "utf8") : undefined);

/** By name: this also covers submodules, bare repositories and files that do not exist yet. */
function namedInGitDirectory(target: string): boolean {
  const name = fold(basename(target));
  // A .git file points to another Git directory.
  if (name === ".git") return !attempt(() => statSync(target))?.isDirectory();
  // Without a HEAD, a directory with a config is not a Git directory yet.
  if ((process.platform === "darwin" ? name === "head" : basename(target) === "HEAD") && !exists(target)) return true;
  for (let path = target; dirname(path) !== path; path = dirname(path)) {
    const entry = fold(basename(path));
    if (!(path === target ? CONFIG.includes(entry) : entry === "hooks")) continue;
    const directory = dirname(path);
    if (fold(basename(directory)) === ".git" || exists(join(directory, "HEAD"))) return true;
  }
  return false;
}

/** Git directories below another: linked worktrees, and submodules, whose names can contain slashes. */
function nestedGitDirectories(parent: string): string[] {
  // Never through a link: a checkout can hold links that loop.
  if (!attempt(() => lstatSync(parent))?.isDirectory()) return [];
  return (attempt(() => readdirSync(parent, { withFileTypes: true })) ?? []).filter((entry) => entry.isDirectory()).flatMap(({ name }) => {
    const directory = join(parent, name);
    if (!exists(join(directory, "HEAD"))) return nestedGitDirectories(directory);
    return [directory, ...["worktrees", "modules"].flatMap((nested) => nestedGitDirectories(join(directory, nested)))];
  });
}

/** The same files of the repositories around a path. A linked worktree has its own Git directory and a common one. */
function gitCommandPaths(start: string): string[] {
  const paths: string[] = [];
  for (let path = start; ; path = dirname(path)) {
    const link = join(path, ".git");
    if (exists(link) && !attempt(() => statSync(link))?.isDirectory()) paths.push(link);
    const pointer = readFile(link)?.match(/^gitdir: (.+)/)?.[1];
    const directory = attempt(() => canonicalPath(pointer ? resolve(path, pointer) : exists(link) ? link : path));
    if (directory && exists(join(directory, "HEAD"))) {
      const common = resolve(directory, readFile(join(directory, "commondir"))?.trim() ?? ".");
      for (const git of [directory, common, ...nestedGitDirectories(join(common, "worktrees")), ...nestedGitDirectories(join(common, "modules"))]) {
        paths.push(...[...CONFIG, "hooks"].map((name) => join(git, name)));
      }
    }
    if (dirname(path) === path) return paths;
  }
}

/** By identity: a hook or config can itself be a link to a file elsewhere, such as a script in the checkout. */
function linkedFromGitDirectory(target: string, cwd: string): boolean {
  const file = attempt(() => statSync(target, { bigint: true }));
  const same = (path: string) => {
    if (attempt(() => canonicalPath(path)) === target) return true;
    const other = file && attempt(() => statSync(path, { bigint: true }));
    return !!other && other.ino === file.ino && other.dev === file.dev;
  };
  return [...new Set([dirname(target), cwd].flatMap(gitCommandPaths))].some((path) => {
    if (same(path)) return true;
    if (basename(path) !== "hooks") return false;
    const hooks = attempt(() => canonicalPath(path));
    return !!hooks && (pathInside(hooks, target) || (attempt(() => readdirSync(hooks)) ?? []).some((name) => same(join(hooks, name))));
  });
}

/** Whether changing this file can make Git run a command, which it does outside the Bash sandbox.
 * `target` must be canonical. */
export function setsGitCommands(target: string, cwd: string): boolean {
  return namedInGitDirectory(target) || linkedFromGitDirectory(target, cwd);
}
