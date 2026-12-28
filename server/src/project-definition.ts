import { parseYaml, updateYaml } from "../../pi/extensions/shared/project-yaml.mjs";
import { resolve } from "node:path";
import { object } from "./pi-records.js";
import { CommandError } from "./session-commands.js";

export type ProjectRepo = {
  remote: string;
  /** Legacy checkout hints for publishing from existing threads. */
  paths?: Record<string, string>;
  host?: string;
  checks?: string;
};
export type ProjectSettings = {
  name: string;
  color: string;
  merge: "ask" | "allowed" | "allowed-push";
  tools: string[];
  repos: ProjectRepo[];
};
export type ProjectDefinition = ProjectSettings & { archived?: true };
export type ProjectEdit =
  | { action: "create"; projectId: string; name: string; instructions?: string } & Partial<Omit<ProjectSettings, "name">>
  | { action: "update"; projectId: string; expectedRevision: string } & Partial<ProjectSettings>
  | { action: "instructions"; projectId: string; expectedRevision: string; instructions: string }
  | { action: "archive"; projectId: string; expectedRevision: string; archived: boolean };

export const INSTRUCTIONS_BYTES = 64 * 1024;
const hostId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const settingKeys = ["name", "color", "merge", "tools", "repos"];

const slug = (value: unknown): value is string => typeof value === "string" && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
export const validProjectId = slug;
/** MEMORY.md is the index, and some file systems ignore case. */
export const validMemoryName = (value: unknown): value is string => slug(value) && value !== "memory";
export const validDisplayName = (value: unknown): value is string => typeof value === "string" && value.length > 0
  && value === value.trim() && Buffer.byteLength(value) <= 128 && !/[\p{Cc}\p{Cs}]/u.test(value);
const validColor = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/.test(value);
export const validInstructions = (value: unknown): value is string => typeof value === "string"
  && Buffer.byteLength(value) <= INSTRUCTIONS_BYTES && !value.includes("\0");
export const validHostId = (value: unknown): value is string => typeof value === "string" && hostId.test(value);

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

function repo(value: unknown, path: string): ProjectRepo {
  if (!object(value)) fail(`${path} must be a mapping`);
  knownKeys(value, ["remote", "paths", "host", "checks"], path);
  if (!validRemote(value.remote)) fail(`${path}.remote must be an SSH, HTTP or git remote without credentials`);
  const paths = value.paths ?? {};
  if (!object(paths)) fail(`${path}.paths must map host IDs to directories`);
  for (const [host, directory] of Object.entries(paths)) {
    if (!validHostId(host)) fail(`${path}.paths keys must be host IDs`);
    if (typeof directory !== "string" || Buffer.byteLength(directory) > 4096 || /\p{Cc}/u.test(directory)
      || resolve(directory) !== directory) fail(`${path}.paths.${host} must be an absolute path without "..", "." or a trailing slash`);
  }
  for (const key of ["host", "checks"]) {
    if (value[key] !== undefined && !validHostId(value[key])) fail(`${path}.${key} must be a host ID`);
  }
  return value as ProjectRepo;
}

function settings(value: Record<string, unknown>): Partial<ProjectSettings> {
  const { name, color, merge, tools, repos } = value;
  if (name !== undefined && !validDisplayName(name)) fail("name must be trimmed text of at most 128 bytes");
  if (color !== undefined && !validColor(color)) fail("color must be a quoted lowercase \"#rrggbb\"");
  if (merge !== undefined && merge !== "ask" && merge !== "allowed" && merge !== "allowed-push") fail("merge must be ask, allowed or allowed-push");
  if (tools !== undefined && (!Array.isArray(tools) || tools.length > 64
    || !tools.every((tool) => typeof tool === "string" && tool.length <= 128 && /^[+-]?[\w*][\w.*-]*$/.test(tool)))) {
    fail("tools must be a list of at most 64 tool names, optionally prefixed with + or -");
  }
  // Pi refuses to start with such a list.
  const adjustments = (tools as string[] | undefined)?.filter((tool) => /^[+-]/.test(tool)) ?? [];
  if (adjustments.length && adjustments.length !== (tools as string[]).length) fail("tools must be either only plain names, which are then the only tools, or only +name and -name entries, which adjust the defaults");
  if (adjustments.some((tool) => tool.includes("*"))) fail("tools: +name and -name entries take exact tool names, not patterns");
  if (repos !== undefined && (!Array.isArray(repos) || repos.length > 64)) fail("repos must be a list of at most 64 repositories");
  const parsed = (repos as unknown[] | undefined)?.map((item, index) => repo(item, `repos[${index}]`));
  if (parsed && new Set(parsed.map(({ remote }) => remote)).size !== parsed.length) fail("repos must not repeat a remote");
  return Object.fromEntries(Object.entries({ name, color, merge, tools, repos: parsed }).filter(([, item]) => item !== undefined));
}

export function projectDefinition(value: unknown): ProjectDefinition {
  if (!object(value)) fail("must be a mapping");
  knownKeys(value, ["version", "archived", ...settingKeys], "settings");
  if (value.version !== undefined && value.version !== 1) fail("unsupported legacy project version");
  if (value.name === undefined || value.color === undefined) fail("name and color are required");
  if (value.archived !== undefined && typeof value.archived !== "boolean") fail("archived must be true or false");
  return { merge: "ask", tools: [], repos: [], ...settings(value) as Pick<ProjectSettings, "name" | "color">,
    ...(value.archived ? { archived: true } : {}) };
}

// Suggestions only: extensions and MCP servers can provide other names.
export const projectTools = {
  read: "Read files", edit: "Edit files", write: "Write files", bash: "Run shell commands",
  workspace: "Work in an isolated Git checkout", check_on_host: "Run checks on another host",
  spawn: "Start workers", spawn_control: "Manage workers", team: "Message teammates",
  question: "Ask a question", todowrite: "Track tasks", codemode: "Combine tool calls in JavaScript",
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
  knownKeys(value, ["action", "projectId", ...keys], "project.edit");
  if (!validProjectId(projectId)) fail("Project ID must be lowercase words joined by hyphens, at most 64 characters");
  if (action !== "create" && (typeof expectedRevision !== "string" || !/^[0-9a-f]{64}$/.test(expectedRevision))) fail("Project edits need the revision they are based on");
  if ((action === "instructions" || instructions !== undefined) && !validInstructions(instructions)) fail("Instructions must be text of at most 64 KiB");
  if (action === "archive" && typeof value.archived !== "boolean") fail("archived must be true or false");
  if (action === "create" && value.name === undefined) fail("A project needs a name");
  if (action === "create" || action === "update") return { ...value, ...settings(value) } as ProjectEdit;
  return value as ProjectEdit;
}
