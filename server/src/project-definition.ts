import { parseYaml, updateYaml } from "../../pi/extensions/shared/project-yaml.mjs";
import { repoName } from "../../pi/extensions/shared/repo-name.mjs";
import { object } from "./pi-records.js";
import { CommandError } from "./thread-commands.js";

export type ProjectRepo = { name: string; url: string; description: string };
export type ProjectSettings = {
  name: string;
  color: string;
  merge: "ask" | "auto";
  /** Independent review in threads that the coordinator starts. */
  review: "off" | "auto" | "required";
  tools: string[];
  repos: ProjectRepo[];
};
export type ProjectDefinition = ProjectSettings & { archived?: true };
export type ProjectEdit =
  | { action: "create"; name: string; instructions?: string } & Partial<Omit<ProjectSettings, "name">>
  | { action: "update"; projectId: string; expectedRevision: string } & Partial<ProjectSettings>
  | { action: "instructions"; projectId: string; expectedRevision: string; instructions: string }
  | { action: "archive"; projectId: string; expectedRevision: string; archived: boolean };

export const INSTRUCTIONS_BYTES = 64 * 1024;
const settingKeys = ["name", "color", "merge", "review", "tools", "repos"];

const slug = (value: unknown): value is string => typeof value === "string" && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
/** The service generates UUIDs. Projects made by older versions have a slug that the user chose. */
export const validProjectId = slug;
/** MEMORY.md is the index, and some file systems ignore case. */
export const validMemoryName = (value: unknown): value is string => slug(value) && value !== "memory";
export const validDisplayName = (value: unknown): value is string => typeof value === "string" && value.length > 0
  && value === value.trim() && Buffer.byteLength(value) <= 128 && !/[\p{Cc}\p{Cs}]/u.test(value);
const validColor = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/.test(value);
export const validInstructions = (value: unknown): value is string => typeof value === "string"
  && Buffer.byteLength(value) <= INSTRUCTIONS_BYTES && !value.includes("\0");

function fail(message: string): never { throw new CommandError("invalid_command", message); }

function knownKeys(value: Record<string, unknown>, keys: string[], path: string): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) fail(`${path}: unknown key (allowed: ${keys.join(", ")})`);
}

/** Errors here never quote rejected text: a remote may contain a credential. */
export function validRemote(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048 || /[\s\p{Cc}\\]/u.test(value)) return false;
  if (!value.includes("://")) return /^(?:\w[\w.-]*@)?[A-Za-z0-9][\w.-]*:(?!:)[^@]+$/.test(value);
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return ["ssh:", "https:", "http:", "git:"].includes(url.protocol) && !!url.hostname && url.pathname.length > 1
    && !url.password && (!url.username || url.protocol === "ssh:") && !url.search && !url.hash;
}

/** Unlisted worker destinations must not supply arbitrary Git URLs to the hub or check hosts. */
export function externalGitHubRepo(repo: unknown): repo is string {
  return typeof repo === "string" && /^https:\/\/github\.com\/[\w-]+\/(?!\.+$)[\w.-]+$/.test(repo) && repo.length <= 2048;
}

function repositories(input: unknown): ProjectRepo[] {
  if (!Array.isArray(input) || input.length > 64) fail("repos must be a list of at most 64 repositories");
  const names = new Set<string>(), urls = new Set<string>();
  return input.map((entry, index) => {
    const path = `repos[${index}]`;
    const legacy = typeof entry === "string";
    if (!legacy && !object(entry)) fail(`${path} must be a repository mapping`);
    if (!legacy) knownKeys(entry, ["name", "url", "description"], path);
    const url = legacy ? entry : entry.url;
    if (!validRemote(url)) fail(`${path}.url must be an SSH, HTTP or git remote URL without credentials`);
    if (urls.has(url)) fail("repos must not repeat a remote");
    urls.add(url);
    const label = legacy ? repoName(url) : entry.name;
    if (typeof label !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/.test(label)) fail(`${path}.name must be a short repository name`);
    let name = label;
    // Older URL lists can contain several repositories with the same basename.
    if (legacy) for (let i = 2; names.has(name.toLowerCase()); i++) name = repoName(url).slice(0, 124) + "-" + i;
    if (names.has(name.toLowerCase())) fail(`${path}.name must be unique within this project`);
    names.add(name.toLowerCase());
    const description = legacy ? "" : entry.description ?? "";
    if (typeof description !== "string" || description.length > 512 || /[\p{Cc}\p{Cs}]/u.test(description)) fail(`${path}.description must be one line of at most 512 characters`);
    return { name, url, description };
  });
}

/** Hosts that predate named repositories accept URLs only, so send those while nothing would be lost. */
export function mirroredRepos(repos: ProjectRepo[]): ProjectRepo[] | string[] {
  const urls = repos.map(({ url }) => url);
  return repositories(urls).every(({ name }, index) => name === repos[index]!.name && !repos[index]!.description) ? urls : repos;
}

function settings(value: Record<string, unknown>): Partial<ProjectSettings> {
  const { name, color, merge: storedMerge, review, delivery, tools, repos } = value;
  const merge = storedMerge === "allowed" ? "ask" : storedMerge === "allowed-push" ? "auto" : storedMerge;
  if (name !== undefined && !validDisplayName(name)) fail("name must be trimmed text of at most 128 bytes");
  if (color !== undefined && !validColor(color)) fail("color must be a quoted lowercase \"#rrggbb\"");
  if (merge !== undefined && merge !== "ask" && merge !== "auto") fail("merge must be ask or auto");
  if (review !== undefined && review !== "off" && review !== "auto" && review !== "required") fail("review must be off, auto or required");
  if (delivery !== undefined && delivery !== "manual" && delivery !== "ask" && delivery !== "auto") fail("delivery must be manual, ask or auto");
  if (tools !== undefined && (!Array.isArray(tools) || tools.length > 64
    || !tools.every((tool) => typeof tool === "string" && tool.length <= 128 && /^[+-]?[\w*][\w.*-]*$/.test(tool)))) {
    fail("tools must be a list of at most 64 tool names, optionally prefixed with + or -");
  }
  // Pi refuses to start with such a list.
  const adjustments = (tools as string[] | undefined)?.filter((tool) => /^[+-]/.test(tool)) ?? [];
  if (adjustments.length && adjustments.length !== (tools as string[]).length) fail("tools must be either only plain names, which are then the only tools, or only +name and -name entries, which adjust the defaults");
  if (adjustments.some((tool) => tool.includes("*"))) fail("tools: +name and -name entries take exact tool names, not patterns");
  return Object.fromEntries(Object.entries({ name, color, merge: delivery === "ask" || delivery === "manual" ? "ask" : merge, review, tools,
    repos: repos === undefined ? undefined : repositories(repos) }).filter(([, item]) => item !== undefined));
}

export function projectDefinition(value: unknown): ProjectDefinition {
  if (!object(value)) fail("must be a mapping");
  knownKeys(value, ["version", "archived", "delivery", ...settingKeys], "settings");
  if (value.version !== undefined && value.version !== 1) fail("unsupported legacy project version");
  if (value.name === undefined || value.color === undefined) fail("name and color are required");
  if (value.archived !== undefined && typeof value.archived !== "boolean") fail("archived must be true or false");
  return { merge: "ask", review: "auto", tools: [], repos: [], ...settings(value) as Pick<ProjectSettings, "name" | "color">,
    ...(value.archived ? { archived: true } : {}) };
}

// Suggestions only: extensions and MCP servers can provide other names.
export const projectTools = {
  read: "Read files", edit: "Edit files", write: "Write files", bash: "Run shell commands",
  workspace: "Work in an isolated Git checkout", check_on_host: "Run checks on another host",
  project_instructions: "Propose project instructions", project_config: "Propose project settings",
  spawn: "Start subagents", spawn_control: "Manage subagents", team: "Message teammates",
  question: "Ask a question", todowrite: "Track tasks", thread_board: "Edit persistent thread notes", codemode: "Combine tool calls in JavaScript",
  web_search: "Search the web", web_fetch: "Read a web page",
};

/** Convert an unsaved editor draft without giving the browser a second YAML parser. */
export function projectSettingsDraft(input: unknown): ProjectSettings | { yaml: string } {
  const decoding = typeof input === "string";
  let value = input;
  if (decoding) {
    if (Buffer.byteLength(input) > 65536) fail("Settings exceed 64 KiB");
    try { value = parseYaml(input); } catch (error) { fail("Invalid YAML: " + (error as Error).message); }
  }
  if (!object(value)) fail("Expected a settings mapping");
  knownKeys(value, settingKeys, "settings");
  const parsed = projectDefinition(value);
  return decoding ? parsed : { yaml: updateYaml("", parsed) };
}

export function projectEdit(value: Record<string, unknown>): ProjectEdit {
  const { action, projectId, expectedRevision, instructions } = value;
  const keys = action === "create" ? ["instructions", ...settingKeys] : action === "update" ? ["expectedRevision", ...settingKeys]
    : action === "instructions" ? ["expectedRevision", "instructions"] : action === "archive" ? ["expectedRevision", "archived"]
    : fail("Unknown project action");
  knownKeys(value, ["action", ...(action === "create" ? [] : ["projectId"]), ...keys], "project.edit");
  if (action !== "create" && !validProjectId(projectId)) fail("Invalid project ID");
  if (action !== "create" && (typeof expectedRevision !== "string" || !/^[0-9a-f]{64}$/.test(expectedRevision))) fail("Project edits need the revision they are based on");
  if ((action === "instructions" || instructions !== undefined) && !validInstructions(instructions)) fail("Instructions must be text of at most 64 KiB");
  if (action === "archive" && typeof value.archived !== "boolean") fail("archived must be true or false");
  if (action === "create" && value.name === undefined) fail("A project needs a name");
  if (action === "create" || action === "update") return { ...value, ...settings(value) } as ProjectEdit;
  return value as ProjectEdit;
}
