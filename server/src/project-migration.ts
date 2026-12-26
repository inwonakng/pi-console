import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { completeYaml, parseYaml } from "../../pi/extensions/shared/project-yaml.mjs";
import { readHostRegistry } from "../../pi/extensions/shared/read-host-registry.mjs";
import { privateJson, replacePrivateFile } from "./catalog-storage.js";
import { LocalClient } from "./local-client.js";
import { object } from "./pi-records.js";
import { projectEdit, validColor, validHostId, validInstructions, validRemote, type ProjectRepo } from "./project-definition.js";
import type { ProjectSummary } from "./project-store.js";
import { migrateCommand, serverCommand } from "./service-paths.js";
import type { Channel } from "./session-catalog.js";

type Row = { id: string; cwd: string; name: string; group?: string; projectId?: string; busy: boolean };
type Host = {
  alias: string; hostId: string; client: LocalClient; epoch: string;
  hub: boolean;
  /** Why its sessions cannot be moved. They are still listed. */
  refused?: string;
  lost?: string;
  rows: Row[]; groups: unknown[]; colors: Record<string, unknown>; projects: ProjectSummary[];
};
type Unreached = { alias: string; hostId?: string; reason: string };
type Settings = { name: string; color?: string; tools?: string[]; repos: ProjectRepo[]; instructions?: string };
type Mapping = {
  /** Host IDs by the name used in the file. */
  hosts: Map<string, string>;
  projects: Map<string, Settings>;
  groups: Map<string, string | null>;
  /** By host ID and directory. */
  ungrouped: Map<string, Map<string, string | null>>;
};
/** What this command assigned, by host and session ID. `pending` is written before a host is changed, so that a run that was
 * interrupted can tell its own changes from the user's. */
type Assignments = Record<string, Record<string, string>>;
type Journal = { version: 1; assigned: Assignments; pending: Record<string, Record<string, string | null>> };
type Outcome = "assign" | "remove" | "busy" | "done" | "without" | "undecided" | "byHand";
type Addition = { path: (string | number)[]; value: unknown; comment?: string };

const FILE_BYTES = 4 * 1024 * 1024;
const message = (error: unknown): string => plain(error instanceof Error ? error.message : String(error));
/** For a terminal line or a YAML comment. */
const plain = (text: string): string => text.replace(/\p{Cc}/gu, "?");
const count = (number: number, noun: string): string => `${number} ${noun}${number === 1 ? "" : "s"}`;

export async function migrateProjects({ root, channel, apply }: { root: string; channel: Channel; apply: boolean }): Promise<void> {
  const path = join(root, "project-migration.yaml"), journalPath = join(root, "project-migration.json"), command = migrateCommand(channel, root);
  const source = await readFile(path, "utf8").catch(absent);
  if (apply && source === undefined) throw new Error(`There is no ${path} yet. Run ${command} first and review the file.`);
  const { hosts, unreached } = await connectHosts(root, channel);
  try {
    const hub = hosts[0]!;
    const journal = await readJournal(journalPath);
    for (const host of hosts) settle(journal, host);
    const read = (text: string): Mapping => {
      try { return mapping(text, hub.projects, [...hosts, ...unreached]); }
      catch (error) { throw new Error(`Nothing was changed. ${path}: ${message(error)}`); }
    };
    let current = source === undefined ? undefined : read(source);
    if (!apply) {
      const text = completeYaml(source ?? template(command), await propose(hosts, journal.assigned, current));
      current = read(text);
      // Reaching the hosts takes up to 10 seconds, and the file may be open in an editor.
      if (await readFile(path, "utf8").catch(absent) !== source) throw new Error(`${path} changed while the proposal was made, so it was not written. Run the command again.`);
      if (text !== source) await replacePrivateFile(path, text);
    }
    const save = () => replacePrivateFile(journalPath, JSON.stringify(journal) + "\n");
    if (apply) await save().catch((error: unknown) => { throw new Error(`Nothing was changed. Cannot write ${journalPath} (${object(error) ? String(error.code) : "unknown error"}).`); });
    const failed = await changeProjects(hub, current!, apply);
    let problems = failed.size;
    for (const host of hosts) {
      if (apply && !host.refused) problems += await assign(host, current!, journal, failed, save);
      else report(host, current!, journal.assigned);
    }
    for (const { alias, reason } of unreached) console.log(`\n${plain(alias)}: not reached (${reason})`);
    console.log("");
    const again = `run this and review the new lines${apply ? " before applying" : ""}: ${command}`;
    if (unreached.length) console.log(`Sessions on hosts that were not reached stay as they are. When those hosts are connected, ${again}`);
    if (apply && hosts.some((host) => host.rows.some((row) => decide(host, row, current!, journal.assigned).outcome === "undecided"))) console.log(`Sessions that are not in the file stay as they are. To add them, ${again}`);
    if (!apply) console.log(`No session or project was changed. Review ${path}, then run: ${command} --apply`);
    else if (problems) {
      console.log("Not everything was applied. Run the same command again to continue.");
      process.exitCode = 1;
    }
  } finally { for (const { client } of hosts) client.close(); }
}

async function readJournal(path: string): Promise<Journal> {
  const maps = (value: unknown): boolean => object(value) && Object.values(value).every(object);
  const value = await privateJson(path, FILE_BYTES).catch(absent).catch((error: unknown) => { throw new Error(`Nothing was changed. ${message(error)}`); });
  if (value === undefined) return { version: 1, assigned: {}, pending: {} };
  if (!object(value) || value.version !== 1 || !maps(value.assigned) || !maps(value.pending)) throw new Error(`Nothing was changed. The record of what this command assigned is damaged: ${path}`);
  return value as Journal;
}

function absent(error: unknown): undefined {
  if (!object(error) || error.code !== "ENOENT") throw error;
}

/** The hub first. The checks are those of the hub's own links, which do not exist before there is a project. */
async function connectHosts(root: string, channel: Channel): Promise<{ hosts: Host[]; unreached: Unreached[] }> {
  const registry = readHostRegistry(channel, true).filter((host) => !host.root); // The hub does not use other local profiles either.
  const connect = async (alias: string, open: (event: (record: Record<string, unknown>) => void) => ReturnType<typeof LocalClient.open>): Promise<Host> => {
    let host: Host | undefined;
    const { client, hello } = await open((record) => { if (host && record.type === "disconnected") host.lost = String(record.message); });
    const capabilities = hello.capabilities as unknown[];
    host = { alias, hostId: String(hello.hostId), client, epoch: String(hello.serviceEpoch), hub: capabilities.includes("projects.hub"),
      rows: [], groups: [], colors: {}, projects: [],
      refused: capabilities.includes("projects") ? undefined : "it runs an older pi-console; update it there and restart the server" };
    try {
      if (!validHostId(host.hostId)) throw new Error("it has no valid host ID");
      await load(host);
      return host;
    } catch (error) { client.close(); throw error; }
  };
  const local = registry.find((host) => !host.remote)!;
  const hub = await connect(local.alias, (event) => LocalClient.open(root, channel, event)).catch((error: unknown) => {
    if (object(error) && ["ENOENT", "ECONNREFUSED"].includes(String(error.code))) throw new Error(`The server is not running. Start it first: ${serverCommand(channel, root, "start")}`);
    throw error;
  });
  const hosts = [hub], unreached: Unreached[] = [];
  try {
    if (!hub.hub) throw new Error(`This host is not the project hub. Run the command on the hub, or set server.projects.hub: true in ${channel === "dev" ? "config-dev.yaml" : "config.yaml"} and restart the server.`);
    const names = registry.map(({ alias }) => alias), repeated = names.find((name, index) => names.indexOf(name) !== index);
    if (repeated !== undefined) throw new Error(`Two hosts are named ${plain(repeated)}. Rename one in Hosts.`);
    await Promise.all(registry.filter((target) => target.remote).map(async ({ alias, enabled, hostId, remote }) => {
      let host: Host | undefined;
      try {
        if (!enabled) throw new Error("disabled in Hosts");
        host = await connect(alias, (event) => LocalClient.openRemote(remote!, channel, event));
        if (hostId && host.hostId !== hostId) throw new Error("its identity changed; confirm the replacement in Hosts");
        if (hosts.some((other) => other.hostId === host!.hostId)) throw new Error("it is another address of a host that is already listed");
        if (host.hub) host.refused = "it is a project hub itself; only one host can be the hub";
        hosts.push(host);
      } catch (error) {
        host?.client.close();
        unreached.push({ alias, hostId, reason: message(error) });
      }
    }));
    const order = (host: { alias: string }): number => host === hub ? -1 : names.indexOf(host.alias);
    return { hosts: hosts.sort((left, right) => order(left) - order(right)), unreached: unreached.sort((left, right) => order(left) - order(right)) };
  } catch (error) { for (const { client } of hosts) client.close(); throw error; }
}

async function load(host: Host): Promise<void> {
  const value = await host.client.request("sessions.subscribe", {});
  if (!object(value) || !Array.isArray(value.sessions)) throw new Error("it did not list its sessions");
  host.rows = value.sessions.filter(object).filter((row) => !row.parentSessionId && !row.role && !row.check).map((row) => ({
    id: String(row.id), cwd: String(row.cwd), name: typeof row.name === "string" ? row.name : "", group: typeof row.group === "string" ? row.group : undefined,
    projectId: typeof row.projectId === "string" ? row.projectId : undefined,
    // The rest of a running turn would count as unreported and cause a summary.
    busy: object(row.live) && !["Done", "Idle", "Stopped", "Error"].includes(String(row.live.status)),
  }));
  host.groups = Array.isArray(value.groups) ? value.groups : [];
  host.colors = object(value.groupColors) ? value.groupColors : {};
  host.projects = Array.isArray(value.projects) ? value.projects as ProjectSummary[] : [];
}

/** An interrupted run may have changed sessions without recording it. */
function settle(journal: Journal, { hostId, rows }: Host): void {
  const pending = journal.pending[hostId], assigned = journal.assigned[hostId] ??= {};
  for (const { id, projectId } of pending ? rows : []) {
    if (pending![id] === undefined || pending![id] !== (projectId ?? null)) continue;
    if (projectId) assigned[id] = projectId;
    else delete assigned[id];
  }
  delete journal.pending[hostId];
}

/** Read and check the whole file. Errors name the key or line, and never quote a value: it may hold a credential. */
function mapping(source: string, existing: ProjectSummary[], known: { alias: string; hostId?: string }[]): Mapping {
  const entries = (value: unknown, at: string): [string, unknown][] => {
    if (value === undefined || value === null) return [];
    if (!object(value)) throw new Error(`${at} must be a mapping`);
    return Object.entries(value);
  };
  const file = parseYaml(source);
  if (!object(file) || file.version !== 1) throw new Error("version must be 1");
  const unknown = Object.keys(file).find((key) => !["version", "hosts", "projects", "groups", "ungrouped"].includes(key));
  if (unknown !== undefined) throw new Error(`unknown key "${unknown}"`);

  const hosts = new Map<string, string>();
  for (const [alias, id] of entries(file.hosts, "hosts")) {
    if (!validHostId(id)) throw new Error(`hosts.${alias} must be a host ID`);
    if ([...hosts.values()].includes(id)) throw new Error(`hosts.${alias} repeats the ID of another host`);
    const host = known.find((host) => host.alias === alias);
    if (host?.hostId && host.hostId !== id) throw new Error(`hosts.${alias} is not the ID of the host with that name`);
    hosts.set(alias, id);
  }
  const hostId = (alias: string, at: string): string => {
    const id = hosts.get(alias);
    if (!id) throw new Error(`${at}.${alias}: this host is not listed under "hosts"`);
    return id;
  };

  const projects = new Map<string, Settings>();
  for (const [id, value] of entries(file.projects, "projects")) {
    const at = `projects.${id}`;
    if (!object(value)) throw new Error(`${at} must be a mapping`);
    const listed = value.repos ?? [];
    const settings = { ...value, repos: !Array.isArray(listed) ? listed : listed.map((repo: unknown, index) => !object(repo) ? repo : { ...repo,
      paths: Object.fromEntries(entries(repo.paths, `${at}.repos[${index}].paths`).map(([alias, path]) => [hostId(alias, `${at}.repos[${index}].paths`), path])) }) };
    let repos: ProjectRepo[];
    try { repos = (projectEdit({ ...settings, action: "create", projectId: id }) as Settings).repos; }
    catch (error) { throw new Error(`${at}: ${[...hosts].reduce((text, [alias, id]) => text.replaceAll(id, alias), message(error))}`); }
    const project = existing.find((project) => project.id === id), stored = project && "repos" in project ? project.repos : [];
    for (const [index, repo] of repos.entries()) {
      for (const [alias, host] of hosts) {
        if (taken([...repos, ...stored], repo.remote, host, repo.paths[host])) throw new Error(`${at}.repos[${index}].paths.${alias} is already the path of another repository of this project`);
      }
    }
    projects.set(id, settings as Settings);
  }

  const target = (value: unknown, at: string): string | null => {
    if (value === null) return null;
    const project = existing.find(({ id }) => id === value);
    if (typeof value !== "string" || !project && !projects.has(value)) throw new Error(`${at} names a project that is neither listed under "projects" nor on the hub`);
    if (project && !("repos" in project)) throw new Error(`${at}: the hub cannot read project ${value}`);
    if (project?.archived) throw new Error(`${at}: project ${value} is archived; unarchive it, or delete this line to leave its sessions there; null takes them out`);
    return value;
  };
  const targets = (value: unknown, at: string) => new Map(entries(value, at).map(([key, project]) => [key, target(project, `${at}.${key}`)]));
  return { hosts, projects, groups: targets(file.groups, "groups"),
    ungrouped: new Map(entries(file.ungrouped, "ungrouped").map(([alias, value]) => [hostId(alias, "ungrouped"), targets(value, `ungrouped.${alias}`)])) };
}

/** One directory cannot be the checkout of two repositories of a project. */
const taken = (repos: ProjectRepo[], remote: string, hostId: string, path: string | undefined): boolean =>
  !!path && repos.some((other) => other.paths[hostId] === path && !sameRepository(other.remote, remote));

/** Host and path, so that SSH and HTTPS forms of one repository match. */
function sameRepository(left: string, right: string): boolean {
  const key = (url: string): string => {
    const [, host = "", path = ""] = (url.includes("://") ? /^[a-z]+:\/\/(?:[^/]*@)?([^/:@]+)(?::\d+)?\/+(.+)$/i : /^(?:[^/]*@)?([^/:@]+):\/*(.+)$/).exec(url) ?? [];
    return `${host.toLowerCase()}/${path.replace(/\/+$/, "").replace(/\.git$/, "")}`;
  };
  return key(left) === key(right);
}

const template = (command: string): string => `# Which project each session belongs to. Nothing happens until you review this file and run:
#   ${command} --apply
# Running the command without --apply adds what is missing and keeps your changes. Use null, not deletion, to leave sessions
# without a project: a deleted line is proposed again. Counts are from when a line was added.
version: 1

# The names used below. Do not change the IDs.
hosts:

# The key is the project's permanent ID; change it before applying, also in the lines below. The name can change later.
# Only what is missing is created. A project that exists keeps its settings and gets the repositories and paths it lacks.
projects:

# Session group on any host: project ID or null.
groups:

# Sessions without a group, by host and directory: project ID or null.
ungrouped:
`;

type Checkout = { /** The main checkout. */ path?: string; remote?: string; problem?: string };

/** The repository that a directory is the top of. A worktree counts as its main checkout. */
async function checkout(cwd: string): Promise<Checkout> {
  const git = (...args: string[]) => new Promise<string | undefined>((resolve) => execFile("git", ["-C", cwd, ...args], (error, stdout) => resolve(error ? undefined : stdout.trimEnd())));
  const directory = await realpath(cwd).catch(() => undefined);
  if (!directory) return { problem: "no longer exists" };
  const [top, common] = (await git("rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"))?.split("\n") ?? [];
  if (!top || !common) return { problem: "not a Git checkout" };
  if (top !== directory) return { problem: `inside the checkout ${top}` };
  const path = basename(common) === ".git" ? dirname(common) : top;
  // Not `remote get-url`, which applies insteadOf rules that can insert a token.
  const url = await git("config", "--get", "remote.origin.url");
  if (!url) return { path, problem: "has no origin remote" };
  const remote = withoutCredentials(url);
  return validRemote(remote) ? { path, remote } : { path, problem: "its origin cannot be used here; add a remote by hand" };
}

function withoutCredentials(remote: string): string {
  if (!remote.includes("://")) return remote;
  let url: URL;
  try { url = new URL(remote); } catch { return ""; }
  url.password = url.search = url.hash = "";
  if (url.protocol !== "ssh:") url.username = "";
  return url.href;
}

/** Each distinct value with its count, most frequent first. */
function tally(values: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort(([, left], [, right]) => right - left);
}

/** What the file lacks for the sessions that have no project yet. */
async function propose(hosts: Host[], assigned: Assignments, current: Mapping | undefined): Promise<Addition[]> {
  const hub = hosts[0]!, additions: Addition[] = [];
  const names = new Map([...current?.hosts ?? []].map(([alias, id]) => [id, alias]));
  const added = hosts.filter(({ hostId }) => !names.has(hostId));
  for (const { hostId, alias } of added) {
    names.set(hostId, alias);
    additions.push({ path: ["hosts", alias], value: hostId });
  }
  const name = ({ hostId }: Host): string => names.get(hostId)!;
  const open = new Map(hosts.map((host) => [host, host.rows.filter(({ id, projectId }) => !projectId && !assigned[host.hostId]?.[id])]));
  const directories = (host: Host, group?: string[]) => tally(open.get(host)!.filter((row) => !group || row.group !== undefined && group.includes(row.group)).map(({ cwd }) => cwd));
  const checkouts = new Map(await Promise.all(directories(hub).map(async ([cwd]) => [cwd, await checkout(cwd)] as const)));
  /** Other hosts are not asked about their repositories, so only the directory name can match. */
  const alike = (repo: ProjectRepo, cwd: string): boolean => basename(repo.paths[hub.hostId] ?? "/") === basename(cwd) && cwd !== "/";
  const addPath = (host: Host, repo: ProjectRepo, all: ProjectRepo[]): boolean => {
    const path = directories(host).find(([cwd]) => alike(repo, cwd))?.[0];
    if (!path || taken(all, repo.remote, host.hostId, path)) return false;
    repo.paths[host.hostId] = path;
    return true;
  };
  const sameName = "same directory name as on the hub; its remote was not checked";

  const blocked = new Map(hub.projects.flatMap((project) => "repos" in project && !project.archived ? [] : [[project.id, "repos" in project ? "is archived" : "cannot be read"]]));
  const unusable = (id: string): string => `project ${id} on the hub ${blocked.get(id)}; null also takes out the sessions that this command put there`;
  const drafts = new Map<string, string[]>();
  const unused = (id: string) => !current?.projects.has(id) && !drafts.has(id) && !hub.projects.some((project) => project.id === id);
  for (const [group] of tally(hosts.flatMap((host) => open.get(host)!.flatMap(({ group }) => group ?? [])))) {
    if (current?.groups.has(group)) continue;
    const counts = hosts.flatMap((host) => {
      const number = open.get(host)!.filter((row) => row.group === group).length;
      return number ? [`${plain(name(host))} ${number}`] : [];
    }).join(", ");
    let id = group.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 64).replace(/^-|-$/g, "");
    for (let number = 1; !id; number++) if (unused(`group-${number}`)) id = `group-${number}`;
    if (blocked.has(id)) { additions.push({ path: ["groups", group], value: null, comment: `${counts}; ${unusable(id)}` }); continue; }
    additions.push({ path: ["groups", group], value: id, comment: `${counts}${drafts.has(id) ? "; shares this project with another group" : ""}` });
    if (!current?.projects.has(id)) drafts.set(id, [...drafts.get(id) ?? [], group]);
  }

  const owners = [...current?.projects ?? []].map(([id, { repos }]) => ({ id, repos }));
  for (const [id, groups] of drafts) {
    const existing = hub.projects.find((project) => project.id === id);
    const color = existing && "color" in existing ? existing.color : hosts.flatMap(({ colors }) => groups.map((group) => colors[group])).find(validColor);
    const stored = existing && "repos" in existing ? existing.repos : [];
    const repos: { repo: ProjectRepo; sessions: number }[] = [], notes: string[] = [];
    // A checkout named like the group is its main repository, even if the group's own sessions are elsewhere.
    const named = (path: string | undefined): boolean => !!path && groups.includes(basename(path));
    const own = directories(hub, groups), others = directories(hub).filter(([cwd]) => checkouts.get(cwd)!.remote && named(checkouts.get(cwd)!.path) && !own.some(([other]) => other === cwd));
    for (const [cwd, sessions] of [...own, ...others.map(([cwd]): [string, number] => [cwd, 0])]) {
      const { path, remote, problem } = checkouts.get(cwd)!;
      const known = remote && repos.find(({ repo }) => sameRepository(repo.remote, remote));
      if (known) known.sessions += sessions;
      else if (remote && !taken(stored, remote, hub.hostId, path)) repos.push({ repo: { remote, paths: { [hub.hostId]: path! } }, sessions });
      else notes.push(`${name(hub)}: ${cwd} (${count(sessions, "session")}, ${problem ?? "the project has it with another remote"})`);
    }
    const main = ({ repo }: { repo: ProjectRepo }): number => Number(named(repo.paths[hub.hostId]));
    repos.sort((left, right) => main(right) - main(left) || right.sessions - left.sessions);
    const at = ["projects", id];
    additions.push({ path: [...at, "name"], value: existing && "name" in existing ? existing.name : groups[0],
      comment: existing ? "exists on the hub; only missing repositories and paths are added" : undefined });
    if (color) additions.push({ path: [...at, "color"], value: color });
    for (const host of hosts.slice(1)) {
      for (const { repo } of repos) addPath(host, repo, [...stored, ...repos.map(({ repo }) => repo)]);
      for (const [cwd, sessions] of directories(host, groups)) {
        if (!repos.some(({ repo }) => alike(repo, cwd))) notes.push(`${name(host)}: ${cwd} (${count(sessions, "session")}, not checked)`);
      }
    }
    additions.push({ path: [...at, "repos"], value: [], comment: notes.length ? ["Directories without a repository here:", ...notes.map(plain)].join("\n") : undefined });
    for (const [index, { repo, sessions }] of repos.entries()) {
      additions.push({ path: [...at, "repos", index, "remote"], value: repo.remote, comment: sessions ? `${count(sessions, "session")} on ${plain(name(hub))}` : "named like the group" });
      for (const host of hosts) {
        const path = repo.paths[host.hostId];
        if (path) additions.push({ path: [...at, "repos", index, "paths", name(host)], value: path, comment: host === hub ? undefined : sameName });
      }
    }
    owners.push({ id, repos: repos.map(({ repo }) => repo) });
    if (!existing && !repos.length && own.length === 1 && !checkouts.get(own[0]![0])!.path) additions.push(...await prefill(own[0]![0], at));
  }
  for (const [id, { repos }] of current?.projects ?? []) {
    const stored = hub.projects.flatMap((project) => project.id === id && "repos" in project ? project.repos : []);
    for (const [index, repo] of repos.entries()) {
      for (const host of added) {
        if (addPath(host, repo, [...stored, ...repos])) additions.push({ path: ["projects", id, "repos", index, "paths", name(host)], value: repo.paths[host.hostId], comment: sameName });
      }
    }
  }

  for (const project of hub.projects) if ("repos" in project && !owners.some(({ id }) => id === project.id)) owners.push(project);
  for (const host of hosts) {
    for (const [cwd, sessions] of tally(open.get(host)!.filter(({ group }) => group === undefined).map(({ cwd }) => cwd))) {
      if (current?.ungrouped.get(host.hostId)?.has(cwd)) continue;
      const { remote, problem = "no project has this repository" } = host === hub ? checkouts.get(cwd)! : { problem: "no project has a directory of this name on the hub" };
      const matches = (repo: ProjectRepo | undefined): boolean => !!repo && (repo.paths[host.hostId] === cwd
        || (remote ? sameRepository(repo.remote, remote) : host !== hub && alike(repo, cwd)));
      // Several projects can have the repository. It is the main one of the project that lists it first.
      const find = (projects: typeof owners) => (projects.find(({ repos }) => matches(repos[0])) ?? projects.find(({ repos }) => repos.some(matches)))?.id;
      const id = find(owners.filter(({ id }) => !blocked.has(id))) ?? find(owners);
      const reason = !id ? plain(problem) : blocked.has(id) ? unusable(id) : undefined;
      additions.push({ path: ["ungrouped", name(host), cwd], value: reason ? null : id, comment: `${sessions}${reason ? `; ${reason}` : ""}` });
    }
  }
  return additions;
}

/** A project without a repository starts its threads in an empty directory, so it needs what its old one provided. */
async function prefill(directory: string, at: string[]): Promise<Addition[]> {
  const additions: Addition[] = [], texts: string[] = [], sources: string[] = [];
  const read = (path: string) => readFile(join(directory, path), "utf8").catch(() => undefined);
  try {
    const settings: unknown = JSON.parse(await read(".pi/settings.json") ?? "{}");
    if (object(settings) && settings.defaultTools !== undefined) {
      projectEdit({ action: "create", projectId: "check", name: "check", tools: settings.defaultTools });
      additions.push({ path: [...at, "tools"], value: settings.defaultTools, comment: `From defaultTools in ${plain(join(directory, ".pi/settings.json"))}. Plain names are the only tools a thread gets.` });
    }
  } catch { /* An unreadable list is not proposed. */ }
  for (const path of ["AGENTS.md", ".pi/SYSTEM.md"]) {
    const text = (await read(path))?.trim();
    if (!text) continue;
    texts.push(text.replace(/(https?:\/\/)[^\s/]+@/gi, "$1").replace(/(\w:\/\/[^\s/:@]+):[^\s/]+@/g, "$1@"));
    sources.push(plain(join(directory, path)));
  }
  const instructions = texts.join("\n\n") + "\n";
  if (texts.length) additions.push(validInstructions(instructions)
    ? { path: [...at, "instructions"], value: instructions, comment: `From ${sources.join(" and ")}\nEvery host of this project gets a copy: remove anything private.` }
    : { path: [...at, "instructions"], value: "", comment: `${sources.join(" and ")} cannot be copied: more than 64 KiB, or not text` });
  return additions;
}

/** Create missing projects, and add missing repositories and paths to existing ones. Returns the projects this failed for. */
async function changeProjects(hub: Host, { hosts, projects, groups, ungrouped }: Mapping, apply: boolean): Promise<Set<string>> {
  const failed = new Set<string>();
  const used = new Set([groups, ...ungrouped.values()].flatMap((lines) => [...lines.values()]));
  console.log("Projects");
  for (const [id, settings] of projects) {
    let state: string;
    try {
      if (!used.has(id)) state = "not used by any line; left alone";
      else if (!hub.projects.some((project) => project.id === id)) {
        if (apply) await hub.client.request("project.edit", { ...settings, action: "create", projectId: id });
        state = apply ? "created" : "new";
      } else {
        const stored = await hub.client.request("project.read", { projectId: id }) as { revision: string; repos: ProjectRepo[] };
        const repos = stored.repos.map((repo) => ({ ...repo, paths: { ...repo.paths } })), changes: string[] = [];
        for (const repo of settings.repos) {
          const known = repos.find((known) => sameRepository(known.remote, repo.remote));
          if (!known) { repos.push(repo); changes.push(`${apply ? "added" : "adds"} ${repo.remote}`); continue; }
          for (const [alias, host] of hosts) {
            const path = repo.paths[host];
            if (!path || known.paths[host] === path) continue;
            if (known.paths[host]) { changes.push(`keeps its other path on ${plain(alias)}`); continue; }
            known.paths[host] = path;
            changes.push(`${apply ? "added" : "adds"} ${plain(path)} on ${plain(alias)}`);
          }
        }
        if (apply && JSON.stringify(repos) !== JSON.stringify(stored.repos)) await hub.client.request("project.edit", { action: "update", projectId: id, expectedRevision: stored.revision, repos });
        state = ["exists", ...changes].join("; ");
      }
    } catch (error) {
      failed.add(id);
      state = `failed: ${message(error)}`;
    }
    console.log(`  ${id}: ${state}`);
  }
  return failed;
}

/** What the file says about a session, and what follows from that and from who assigned it before. */
function decide(host: Host, row: Row, mapping: Mapping, assigned: Assignments): { target?: string | null; outcome: Outcome } {
  const target = row.group === undefined ? mapping.ungrouped.get(host.hostId)?.get(row.cwd) : mapping.groups.get(row.group);
  const current = row.projectId ?? null;
  const outcome = target === undefined ? current ? "done" : "undecided"
    : target === current ? target ? "done" : "without"
    : current !== (assigned[host.hostId]?.[row.id] ?? null) ? "byHand"
    : row.busy ? "busy" : target ? "assign" : "remove";
  return { target, outcome };
}

function totals(host: Host, outcomes: Outcome[], applied: boolean): string {
  const labels: Record<Outcome, string> = { assign: applied ? "assigned" : "to assign", remove: applied ? "taken out of their project" : "to take out of their project", busy: "busy", done: "already in a project", without: "without a project", undecided: "not in the file", byHand: "changed by hand" };
  const parts = Object.entries(labels).flatMap(([outcome, label]) => {
    const number = outcomes.filter((other) => other === outcome).length;
    return number ? [`${number} ${label}`] : [];
  });
  return `\n${plain(host.alias)}: ${[count(host.rows.length, "session"), ...parts].join(", ")}`;
}

const label = ({ id, name }: Row): string => name ? `${id} (${name})` : id;
function listBusy(rows: Row[]): void {
  for (const row of rows) console.log(`  busy, run this command again later: ${plain(label(row))}`);
}

function report(host: Host, mapping: Mapping, assigned: Assignments): void {
  const decided = host.rows.map((row) => ({ row, ...decide(host, row, mapping, assigned) }));
  console.log(totals(host, decided.map(({ outcome }) => outcome), false));
  if (host.refused) console.log(`  Its sessions cannot be moved: ${host.refused}`);
  const lines = new Map<string, Row[]>();
  for (const { row, target, outcome } of decided) {
    if (outcome === "done" || outcome === "byHand") continue;
    const line = `${row.group === undefined ? row.cwd : `group ${row.group}`} -> ${target ?? (outcome === "remove" ? `out of ${row.projectId}` : target === null ? "no project" : "not in the file")}`;
    lines.set(line, [...lines.get(line) ?? [], row]);
  }
  for (const [line, rows] of [...lines].sort(([, left], [, right]) => right.length - left.length)) {
    console.log(`  ${String(rows.length).padStart(4)}  ${plain(line)}`);
    if (rows[0]!.group !== undefined) for (const [cwd, sessions] of tally(rows.map(({ cwd }) => cwd))) console.log(`        ${String(sessions).padStart(4)}  ${plain(cwd)}`);
  }
  const empty = host.groups.filter((group) => !host.rows.some((row) => row.group === group));
  if (empty.length) console.log(`  groups without sessions, not in the file: ${plain(empty.join(", "))}`);
  listBusy(decided.flatMap(({ row, outcome }) => outcome === "busy" ? [row] : []));
}

/** Returns the number of problems. Requests go one at a time, so that other clients of the host get their turn. */
async function assign(host: Host, mapping: Mapping, journal: Journal, failed: Set<string>, save: () => Promise<void>): Promise<number> {
  const problems: string[] = [], outcomes: Outcome[] = [], busy: Row[] = [], steps: { row: Row; target: string | null; outcome: Outcome }[] = [];
  try {
    await load(host); // Creating projects and waiting for other hosts took time.
    settle(journal, host);
    for (const row of host.rows) {
      const { target, outcome } = decide(host, row, mapping, journal.assigned);
      if (outcome === "assign" && target && failed.has(target)) { problems.push(`${label(row)}: its project ${target} could not be set up`); continue; }
      if (outcome === "assign" || outcome === "remove") steps.push({ row, target: target!, outcome });
      else outcomes.push(outcome);
      if (outcome === "busy") busy.push(row);
    }
    const pending = journal.pending[host.hostId] = Object.fromEntries(steps.map(({ row, target }) => [row.id, target]));
    if (steps.length) await save();
    const assigned = journal.assigned[host.hostId]!;
    for (const { row, target, outcome } of steps) {
      try { await host.client.request("host.organize", { serviceEpoch: host.epoch, action: "project", sessionId: row.id, projectId: target }); }
      catch (error) {
        if (host.lost) throw error;
        delete pending[row.id];
        problems.push(`${label(row)}: ${message(error)}`);
        continue;
      }
      delete pending[row.id];
      if (target) assigned[row.id] = target;
      else delete assigned[row.id];
      outcomes.push(outcome);
    }
    delete journal.pending[host.hostId];
  } catch (error) {
    if (!host.lost) throw error;
    problems.push(`the connection was lost, so the other sessions were not moved: ${message(error)}`);
  }
  await save();
  console.log(totals(host, outcomes, true));
  listBusy(busy);
  for (const problem of problems) console.log(`  failed: ${plain(problem)}`);
  return problems.length;
}
