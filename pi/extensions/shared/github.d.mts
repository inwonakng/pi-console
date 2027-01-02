export function remoteRepository(url: string): { host: string; path: string } | undefined;
export function isGitHubRemote(url: string, signal?: AbortSignal): Promise<boolean>;
export function githubRepository(url: string, signal?: AbortSignal): Promise<string>;
type Branches = { head: string; base: string; commit: string };
type Expected = Branches & { number: number };
export type PullRequest = { number: number; url: string; baseCommit: string; draft: boolean } & (
  { state: "OPEN" | "CLOSED" } | { state: "MERGED"; mergeCommit: string });
export function viewPullRequest(repository: string, expected: Expected & { url?: string }, signal?: AbortSignal): Promise<PullRequest>;
export function openPullRequest(repository: string, expected: Branches, message: string, signal?: AbortSignal): Promise<PullRequest>;
export function mergePullRequest(repository: string, expected: Expected): Promise<Extract<PullRequest, { state: "MERGED" }>>;
