export type GitWrites = "files" | "store" | "index" | "worktrees" | "refs";
/** `root` is the top level of a checkout or a Git directory. A call can write nothing that is not stated here. */
export type GitPolicy = { root: string; may?: GitWrites[]; writes?: string[] };
export type GitOptions = { env?: NodeJS.ProcessEnv; input?: Buffer; timeout?: number; killSignal?: NodeJS.Signals; direct?: boolean };
export type GitOutput = { status: number; stdout: Buffer; stderr: Buffer };
export function gitDirectories(root: string): { own: string; common: string };
export function gitSync(args: string[], policy: GitPolicy, options?: GitOptions): GitOutput;
export function gitAsync(args: string[], policy: GitPolicy, options?: Omit<GitOptions, "killSignal"> & { signal?: AbortSignal; maxBuffer?: number }): Promise<GitOutput>;
export function addWorktree(root: string, path: string, commit: string, options?: GitOptions, leading?: string[]): GitOutput;
export function removeWorktree(root: string, path: string, options?: GitOptions): GitOutput;
export function removeWorktreeAsync(root: string, path: string, options?: GitOptions): Promise<GitOutput>;
export function discardWorktree(root: string, path: string, options?: GitOptions): boolean;
export function probeGitSandbox(): { ok: true } | { ok: false; at: number; reason: string };
export function assertOwnSettings(root: string): { GIT_DIR: string; GIT_COMMON_DIR: string; GIT_WORK_TREE: string };
export const HOOKS_OFF: string[];
/** Private temporary files, out of reach of Bash. */
export function stateDirectory(): string;
export function removedPath(path: string): string;
