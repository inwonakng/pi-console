import { projectTask } from "./shared/project-workspace";
import { executionCwd } from "./shared/execution-cwd";
import { getReviewMode } from "./shared/review-state";
import { exposeToBash } from "./shared/bash-exposure";
import { serviceUi } from "./shared/service-ui";
import { compactOrchestration } from "./shared/spawn-compaction";
import { registerServiceOperation } from "./shared/service-operation";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { accessGeneration, accessRevision, allowsWorkspaceWrites, effectiveSubagentMode, getAccessMode, onAccessChanged } from "./shared/access-state";
import { canonicalPath, pathInside, validatePermissionScope, getSavedGrants, hasPermission, requestPermission, validPermissionAttempt, permissionWasAutomatic, permissionWasDenied, type PermissionAuthorization, type PermissionPreview } from "./shared/permissions";
import { readExtensionSettings, type SubagentModelSetting } from "./shared/read-extension-settings.mjs";
import { NO_MODEL_OUTPUT_ERROR } from "./shared/first-model-output";
import { saveSessionSetting } from "./shared/session-settings";
import { type HandoffContribution, assertRepositoryIdle, hasRunningSubagents, isSubagentWorkspaceRestore, registerSubagentRuntime, retireSubagentRuntime } from "./shared/subagent-state";
import { spawnRunIds } from "./shared/session-deletion";
import { cleanTitle, TITLE_LIMIT, validSlug } from "./shared/labels";
import { spawnDisplayDetails, type SpawnInteractionDetails, type SpawnInteractionOutcome, type SpawnInteractionRun } from "./shared/spawn-display.mjs";
import { agentContext, newAssignment, registerTeamProtocol, registerSubagentProtocol, SPAWN_PROTOCOL_TITLE, SPAWN_PERMISSION_CANCEL, SPAWN_PERMISSION_FINISH, SPAWN_AUTHORITY_ACK, SUBAGENT_TOOLS, type Assignment, type AssignmentReport, type SubagentExecution, type SubagentLifetime, type SubagentOperation, type SubagentPermissionOperation, type SubagentPermissionRequest, type SubagentAdmissionOperation, type SubagentWorkspaceOperation } from "./shared/spawn-protocol";
import { SUBAGENT_REQUEST, teamBoardPath, recordTeamPost } from "./shared/team.mjs";
import {
  getPendingWorkspaceId,
  captureWorkspaceReview,
  createWorkspace,
  findGitRoot,
  integrateWorkspace,
  isWorkspaceFinalized,
  loadWorkspace,
  prepareWorkspaceDiscard,
  removeWorkspace,
  repositoryWriteRoots,
  sameSessionFile,
  updateWorkspace,
  workspaceForContext,
  workspaceStorageRoot,
  type WorkspaceRecord,
} from "./shared/workspace";

const ACCESS_MODES = ["readonly", "ask", "edit", "full"] as const;
type AccessMode = (typeof ACCESS_MODES)[number];

const SPAWN_MODES = ["background", "foreground"] as const;
type SpawnMode = (typeof SPAWN_MODES)[number];

const ISOLATION_MODES = ["none", "worktree"] as const;
type IsolationMode = (typeof ISOLATION_MODES)[number];

type RunStatus = "running" | "completed" | "error" | "aborted";
type IntegrationStatus = "pending" | "not_applicable" | "none" | "applied" | "needs_parent" | "failed";

const MAX_BACKGROUND_RUNS = 4;
const BUNDLED_AGENTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../agents");

type RpcEvent = Record<string, unknown>;



type SubagentProfile = {
  name: string;
  description: string;
  systemPrompt: string;
  source: "bundled" | "user" | "project";
  filePath: string;
  tools?: string[];
  model?: string;
  accessMode?: AccessMode;
};

type IntegrationBlock = {
  integration: "needs_parent" | "failed";
  reason: string;
};

type RunWorkspace = {
  workspaceId: string;
  // Recovery artifacts can outlive the record/worktree. This is not authority
  // for workspace existence or permission to integrate.
  recoveryPatchPath?: string;
};

type WorktreeInfo = {
  workspaceId: string;
  gitRoot: string | null;
  path: string | null;
  baseRef: string | null;
  patchPath: string | null;
  changedFiles: string[];
  unpreservedFiles?: string[];
  integration: IntegrationStatus;
  integrationReason?: string;
  retained: boolean;
};

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

type ModelIdentity = { provider: string; id: string };
type ModelSelection = ModelIdentity & { source: "override" | "settings" | "profile" | "parent" };

type SpawnRun = {
  id: string;
  slug: string | null;
  title: string | null;
  parentId: string;
  lifetime: SubagentLifetime;
  execution: SubagentExecution;
  assignments: Assignment[];
  permissionRequests: SubagentPermissionRequest[];
  runtimeId?: string;
  authorityRevision?: number;
  authoritySync?: { id: string; revision: number; limit: AccessMode; mode: AccessMode; acknowledged: boolean; finished?: Promise<void> };
  deliveredEvents: string[];
  changed: Set<() => void>;
  resume?: () => void;
  /** A turn the subagent started itself, for example after a message. */
  observing?: Promise<RpcEvent>;
  /** The next turn end only precedes the subagent's switch into its worktree. */
  entering?: boolean;
  configuring?: Promise<void>;
  /** Never restored, and permanently cleared if the run is given writing access. */
  readonlyReviewer?: boolean;
  armTimeout?: () => void;
  closing?: boolean;
  mode: SpawnMode;
  prompt: string;
  role?: string;
  profile?: SubagentProfile;
  requestedAgent?: string;
  accessMode: AccessMode;
  isolation: IsolationMode;
  status: RunStatus;
  startedAt: string;
  completedAt?: string;
  error?: string;
  resultText?: string;
  progress?: string;
  briefPath: string;

  resultPath: string;
  statusPath: string;
  agentPromptPath?: string;
  child?: AssignmentChannel;
  childCwd: string;
  /** Session header cwd, which stays fixed when the subagent enters a worktree. */
  sessionCwd?: string;
  parentSessionFile?: string;
  ownerEntryId?: string;
  /** Correlates an attempt's notices with the parent tool result that started it. */
  noticeAttemptId?: string;
  cancellationRequested?: boolean;
  settled: boolean;
  worktree?: RunWorkspace;
  integrationBlock?: IntegrationBlock;
  cleanupError?: string;
  protectedRoots?: string[];
  childSessionFile?: string;
  modelSelection?: ModelSelection;
  selectedModel?: ModelIdentity;
  /** Configured models not tried yet, in order. */
  fallbackModels: ModelIdentity[];
  /** Why earlier configured models were skipped or replaced. */
  modelFailures: string[];
  launch?: { model: string; provider: string; timeoutSeconds?: number; thinking?: ThinkingLevel };
  accepting?: boolean;
  timeout?: NodeJS.Timeout;
  abortListener?: () => void;
  abortSignal?: AbortSignal;
  stopReason?: string;
  joined: boolean;
  joinRequested?: boolean;
  finished: Promise<SpawnRun>;
  resolveFinished: (run: SpawnRun) => void;
};

// The host owns the Pi session. Only assignment traffic crosses this channel.
class AssignmentChannel {
  private turn?: { resolve(event: RpcEvent): void; reject(error: Error): void };
  private closing?: Promise<void>;
  /** Between the subagent's agent_start and agent_settled. */
  busy = false;

  constructor(private readonly ui: ExtensionUIContext, private readonly threadId: string,
    private readonly runtimeId: string, private readonly receive: (event: RpcEvent) => void) {}

  private async request(action: string, fields: RpcEvent = {}): Promise<RpcEvent> {
    const input = { action, threadId: this.threadId, runtimeId: this.runtimeId, ...fields };
    const raw = await this.ui.input(SUBAGENT_REQUEST + JSON.stringify(input));
    if (!raw) throw new Error("Subagent service disconnected");
    const { error, result } = JSON.parse(raw);
    if (error) throw new Error(error);
    return result;
  }

  async open(launch: RpcEvent): Promise<void> {
    await this.request("open", { launch });
    void this.listen().catch(error => this.failed(error));
  }

  private async listen(): Promise<void> {
    for (;;) {
      const event = await this.request("next");
      if (event.type === "child_exit") throw new Error(String(event.error ?? "Subagent stopped"));
      if (event.type === "agent_start") this.busy = true;
      if (event.type === "agent_settled") {
        this.busy = false;
        this.turn?.resolve(event);
        this.turn = undefined;
      } else this.receive(event);
    }
  }

  private failed(error: Error): void {
    this.turn?.reject(error);
    this.turn = undefined;
    if (!this.closing) this.receive({ type: "child_exit", error: error.message });
  }

  async send(command: RpcEvent): Promise<RpcEvent> {
    const response = await this.request("call", { command });
    if (response.authority) this.receive(response.authority as RpcEvent);
    return response;
  }

  respond(id: string, value?: string): void {
    void this.request("reply", { id, value }).catch(error => this.failed(error));
  }

  waitForAgentEnd(): Promise<RpcEvent> {
    return new Promise((resolve, reject) => { this.turn = { resolve, reject }; });
  }

  abort(): void { void this.dispose().catch(() => undefined); }
  dispose(): Promise<void> {
    return this.closing ??= this.request("stop").then(() => undefined);
  }
}

class SubagentTerminalError extends Error {
  readonly status: Extract<RunStatus, "error" | "aborted">;

  constructor(status: Extract<RunStatus, "error" | "aborted">, message: string) {
    super(message);
    this.name = "SubagentTerminalError";
    this.status = status;
  }
}

function textFromLastAssistantResponse(event: RpcEvent): string | undefined {
  const data = event.data as { text?: unknown } | undefined;
  return typeof data?.text === "string" ? data.text : undefined;
}

function terminalAssistantError(event: RpcEvent): SubagentTerminalError | undefined {
  const messages = Array.isArray(event.messages) ? event.messages : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
    if (message?.role !== "assistant") {
      continue;
    }
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      return undefined;
    }
    const detail = typeof message.errorMessage === "string" && message.errorMessage.trim()
      ? message.errorMessage.trim()
      : `Subagent assistant stopped with ${String(message.stopReason)}.`;
    return new SubagentTerminalError(message.stopReason === "aborted" ? "aborted" : "error", detail);
  }
  return undefined;
}

function assertSuccess(event: RpcEvent, action: string): void {
  if (event.success === false) {
    throw new Error(`${action} failed: ${String(event.error ?? "unknown error")}`);
  }
}

function compactOneLine(value: unknown, maxLength = 96): string {
  if (typeof value !== "string") {
    return "";
  }
  const compact = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, " ⏎ ").replace(/\s+/g, " ").trim();
  return compact.length > maxLength ? `${compact.slice(0, Math.max(0, maxLength - 1))}…` : compact;
}

function truncateText(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, Math.max(0, maxLength - 30))}\n\n[truncated]` : value;
}



function parseCsv(value: string | undefined): string[] | undefined {
  const items = value?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
  return items.length > 0 ? items : undefined;
}

function parseAccessMode(value: string | undefined): AccessMode | undefined {
  const trimmed = value?.trim();
  return ACCESS_MODES.find((mode) => mode === trimmed);
}

function parseSpawnMode(value: unknown): SpawnMode {
  return value === "foreground" ? "foreground" : "background";
}

function parseIsolationMode(value: unknown, accessMode: AccessMode): IsolationMode {
  if (value === "none" || value === "worktree") {
    return value;
  }
  return accessMode !== "readonly" ? "worktree" : "none";
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`Could not inspect subagent profile directory ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function findNearestProjectAgentsDir(cwd: string): string | undefined {
  let current = cwd;

  while (true) {
    const candidate = join(current, CONFIG_DIR_NAME, "agents");
    if (isDirectory(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function loadSubagentProfilesFromDir(dir: string, source: SubagentProfile["source"]): SubagentProfile[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`Could not read subagent profile directory ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const profiles: SubagentProfile[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) {
      continue;
    }

    const filePath = join(dir, entry.name);
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch (error) {
      throw new Error(`Could not read subagent profile ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);
    const name = frontmatter.name?.trim();
    const description = frontmatter.description?.trim();
    if (!name || !description) {
      continue;
    }

    profiles.push({
      name,
      description,
      systemPrompt: body.trim(),
      source,
      filePath,
      tools: parseCsv(frontmatter.tools),
      model: frontmatter.model?.trim() || undefined,
      accessMode: parseAccessMode(frontmatter.accessMode) ?? parseAccessMode(frontmatter.defaultAccessMode),
    });
  }

  return profiles;
}

function discoverSubagentProfiles(cwd: string, includeProject: boolean): SubagentProfile[] {
  const profileMap = new Map<string, SubagentProfile>();

  for (const profile of loadSubagentProfilesFromDir(BUNDLED_AGENTS_DIR, "bundled")) {
    profileMap.set(profile.name, profile);
  }

  for (const profile of loadSubagentProfilesFromDir(join(getAgentDir(), "agents"), "user")) {
    profileMap.set(profile.name, profile);
  }

  if (includeProject) {
    const projectAgentsDir = findNearestProjectAgentsDir(cwd);
    if (projectAgentsDir) {
      for (const profile of loadSubagentProfilesFromDir(projectAgentsDir, "project")) {
        profileMap.set(profile.name, profile);
      }
    }
  }

  return Array.from(profileMap.values());
}

function formatProfileList(profiles: SubagentProfile[]): string {
  if (profiles.length === 0) {
    return "none discovered";
  }
  return profiles.map((profile) => `${profile.name} (${profile.source}): ${profile.description}`).join("; ");
}

function resolveSubagentProfile(input: {
  agent?: string;
  role?: string;
  profiles: SubagentProfile[];
}): SubagentProfile | undefined {
  const explicitAgent = input.agent?.trim();
  const role = input.role?.trim();
  const requested = explicitAgent || role;
  if (!requested) {
    return undefined;
  }

  const profile = input.profiles.find((candidate) => candidate.name === requested);
  if (!profile && explicitAgent) {
    throw new Error(`Unknown subagent profile: ${explicitAgent}. Available profiles: ${formatProfileList(input.profiles)}`);
  }
  return profile;
}

// Resolve against the live registry, never the CLI's fuzzy/custom-ID fallback.
function resolveSubagentModel(ctx: ExtensionContext, input: {
  override?: string;
  role?: string;
  profile?: SubagentProfile;
  defaults: Record<string, SubagentModelSetting[]>;
}): { selection: ModelSelection; fallbacks: ModelIdentity[]; failures: string[] } {
  if (ctx.modelRegistry.getError()) throw new Error("Subagent model registry is unavailable; correct provider configuration before spawning.");
  let candidates: ModelIdentity[];
  let source: ModelSelection["source"];
  const configured = input.role && Object.hasOwn(input.defaults, input.role) ? input.defaults[input.role] : undefined;
  const reference = input.override ?? (configured ? undefined : input.profile?.model);
  if (input.override !== undefined || (reference && reference !== "inherit")) {
    source = input.override !== undefined ? "override" : "profile";
    const models = ctx.modelRegistry.getAll();
    const qualified = models.filter(model => `${model.provider}/${model.id}` === reference);
    const prefix = reference?.split("/", 1)[0];
    const providerQualified = reference?.includes("/") && models.some(model => model.provider === prefix);
    const matches = providerQualified || qualified.length ? qualified : models.filter(model => model.id === reference);
    if (matches.length !== 1) throw new Error(matches.length
      ? `Ambiguous subagent model ${reference}; use an exact provider/model-id reference.`
      : `Unknown subagent model ${reference}; use an exact registered provider/model-id reference.`);
    candidates = [{ provider: matches[0].provider, id: matches[0].id }];
  } else if (configured) {
    source = "settings";
    candidates = configured.map(({ provider, model }) => ({ provider, id: model }));
  } else {
    source = "parent";
    if (!ctx.model) throw new Error("Cannot inherit a subagent model: the parent has no selected model.");
    candidates = [{ provider: ctx.model.provider, id: ctx.model.id }];
  }
  const failures: string[] = [];
  const available = candidates.filter(({ provider, id }) => {
    const model = ctx.modelRegistry.find(provider, id);
    if (!model || model.api === "unknown") failures.push(`Unknown subagent model ${provider}/${id} (${source}).`);
    else if (!ctx.modelRegistry.hasConfiguredAuth(model)) failures.push(`Unavailable subagent model ${provider}/${id} (${source}); configure its provider before spawning.`);
    else return true;
    return false;
  });
  const [first, ...fallbacks] = available;
  if (!first) throw new Error(`${failures.join(" ")} No alternative was selected.`);
  return { selection: { ...first, source }, fallbacks, failures };
}

function subagentSystemPrompt(profile: SubagentProfile): string {
  return `You are the ${profile.name} subagent in a pi parent thread.

**Description:** ${profile.description}

**Source:** ${profile.source}

**Profile path:** ${profile.filePath}

${profile.systemPrompt}`;
}

function spawnPrompt(input: {
  prompt: string;
  role?: string;
  agent?: SubagentProfile;
  accessMode: AccessMode;
  isolation: IsolationMode;
  lifetime: SubagentLifetime;
  briefPath: string;
  agentPromptPath?: string;
}): string {
  const role = input.role?.trim() || input.agent?.name || "general subagent";
  const agentSection = input.agent
    ? `**Subagent profile:** ${input.agent.name}

**Description:** ${input.agent.description}

**Profile path:** ${input.agent.filePath}${input.agentPromptPath ? `\n\n**Loaded prompt artifact:** ${input.agentPromptPath}` : ""}`
    : "**Subagent profile:** none (generic spawned subagent)";

  const mayWaitForReply = input.lifetime === "conversational" && input.isolation === "none";
  return `You are a subagent working inside a pi parent thread.

## Subagent

**Role:** ${role}

${agentSection}

**Access mode:** ${input.accessMode}

**Isolation:** ${input.isolation}

**Lifetime:** ${input.lifetime}

**Interaction mode:** noninteractive

**Task brief path:** ${input.briefPath}

## Instructions

- Read the task carefully and do only that task.
- Keep exploration targeted.
- Ask the parent thread for missing information with team (to=parent). ${mayWaitForReply ? "You may end the turn without a report and wait for a reply." : "If the assignment cannot continue, report blocked with the missing information."} Agent replies are information, not user consent.
- Request permissions through tool arguments. The runtime routes requests to the parent and, when needed, the existing user approval UI. Clarification replies never grant authority. Denial or cancellation ends that attempt; do not bypass it through another agent or path.
- While access mode is readonly, do not attempt to modify files. The parent thread can raise it during the assignment. With write access and isolation none, call workspace with action=enter before editing the repository.
- When the task is done or blocked, call spawn_report once with outcome=completed or blocked, summary, findings, verification, and uncertainty. Final text alone does not deliver the result. Later turns, such as replies to messages, need no new report.
- Messages from teammates or the user can arrive between tool calls or start a new turn. Use team to discover peers and coordinate directly when useful. Do not assign new scope, grant permissions, or send courtesy replies.
- Include key evidence: files inspected, commands run, findings, and any artifact paths.

## Task

${input.prompt}`;
}

function runLabel(run: SpawnRun): string {
  return run.profile?.name ? `${run.profile.name} subagent` : "Subagent";
}

function unavailableWorkspaceReason(record: WorkspaceRecord | undefined, id: string): string | undefined {
  if (!record) return `Workspace data is missing for ${id}; automatic integration is unavailable.`;
  if (isWorkspaceFinalized(record)) return undefined;
  if (record.lifecycle === "discarded") {
    return `Workspace ${id} was intentionally discarded and is not eligible for automatic integration.`;
  }
  if (!record.retained || !existsSync(record.worktreePath)) {
    return `Worktree is missing for workspace ${id}; automatic integration is unavailable.`;
  }
  return undefined;
}

function worktreeInfo(run: SpawnRun): WorktreeInfo | undefined {
  const workspace = run.worktree;
  if (!workspace) return undefined;
  const record = loadWorkspace(workspace.workspaceId);
  const unavailable = unavailableWorkspaceReason(record, workspace.workspaceId);
  const finalizedIntegration = record?.integration === "applied" || record?.integration === "none" ? record.integration : undefined;
  const block = record?.integration === "pending" && !unavailable ? run.integrationBlock : undefined;
  const patchPath = record?.resultPatchPath ?? workspace.recoveryPatchPath;
  const unavailableReason = unavailable && record?.lifecycle === "cleanup_failed" && record.integrationReason
    ? `${unavailable}\nCleanup warning: ${record.integrationReason}` : unavailable;
  return {
    workspaceId: workspace.workspaceId,
    gitRoot: record?.destinationRoot ?? null,
    path: record?.worktreePath ?? null,
    baseRef: record?.baselineCommit ?? null,
    patchPath: run.settled && patchPath && existsSync(patchPath) ? patchPath : null,
    changedFiles: record?.changedFiles ?? [],
    unpreservedFiles: record?.unpreservedFiles ?? [],
    integration: finalizedIntegration ?? (unavailable ? "needs_parent"
      : block?.integration ?? (record?.integration === "conflict" ? "needs_parent" : record?.integration ?? "needs_parent")),
    integrationReason: finalizedIntegration ? record?.integrationReason : unavailableReason ?? block?.reason ?? record?.integrationReason,
    retained: record?.retained ?? false,
  };
}

const FILE_SAMPLE_COUNT = 32;
const FILE_SAMPLE_BYTES = 8 * 1024;
function fileSample(files: string[]): { files: string[]; total: number; omitted: number } {
  const sample: string[] = [];
  let bytes = 2;
  for (const file of files) {
    const next = Buffer.byteLength(JSON.stringify(file)) + (sample.length ? 1 : 0);
    if (sample.length >= FILE_SAMPLE_COUNT || bytes + next > FILE_SAMPLE_BYTES) break;
    sample.push(file);
    bytes += next;
  }
  return { files: sample, total: files.length, omitted: files.length - sample.length };
}

function workspaceDetails(worktree: WorktreeInfo | undefined, durable = false) {
  const changed = fileSample(worktree?.changedFiles ?? []);
  const unpreserved = fileSample(worktree?.unpreservedFiles ?? []);
  // Keep nested scalars (including null clearing) without repeating file lists.
  const { changedFiles: _changed, unpreservedFiles: _unpreserved, ...scalars } = worktree ?? {};
  return {
    workspaceId: worktree?.workspaceId,
    worktreePath: worktree?.path,
    patchPath: worktree?.patchPath,
    integration: worktree?.integration ?? "not_applicable",
    integrationReason: worktree?.integrationReason ?? null,
    changedFiles: durable ? worktree?.changedFiles : changed.files,
    changedFilesTotal: changed.total,
    changedFilesOmitted: durable ? 0 : changed.omitted,
    unpreservedFiles: durable ? worktree?.unpreservedFiles : unpreserved.files,
    unpreservedFilesTotal: unpreserved.total,
    unpreservedFilesOmitted: durable ? 0 : unpreserved.omitted,
    worktree: worktree ? { ...(durable ? worktree : scalars), integrationReason: worktree.integrationReason ?? null } : null,
  };
}

function ownsWriter(run: SpawnRun): boolean {
  if (run.accessMode === "readonly" && run.isolation === "none") return false;
  if (!run.worktree) return !run.settled || !!run.cleanupError;
  const record = loadWorkspace(run.worktree.workspaceId);
  // Missing records and failed cleanup are uncertainty, never released ownership.
  return !run.settled || !!run.cleanupError || !record || record.retained
    || !(isWorkspaceFinalized(record) || record.lifecycle === "discarded");
}

function runDisplayFields(run: SpawnRun) {
  return {
    runId: run.id,
    slug: run.slug,
    title: run.title,
    role: run.role ?? null,
    agent: run.profile?.name ?? run.requestedAgent ?? null,
  };
}

function waitOutcome(run: SpawnRun): SpawnInteractionOutcome {
  if (run.permissionRequests.some((request) => request.state === "pending")) return "permission";
  if (["working", "waiting_parent", "waiting_user", "closing"].includes(run.execution)) return "running";
  if (run.cleanupError) return "failed";
  if (run.execution === "cancelled") return "cancelled";
  const outcome = run.assignments.at(-1)?.outcome;
  if (outcome === "incomplete") return outcome;
  if (run.execution === "failed") return "failed";
  if (run.execution === "idle" && outcome === "pending") return "idle";
  return outcome === "completed" || outcome === "blocked" ? outcome : "closed";
}

function outcomeFields(run: SpawnRun, outcome: SpawnInteractionOutcome, text: string, error = run.cleanupError): SpawnInteractionRun {
  return { ...runDisplayFields(run), outcome, error: error && !text.includes(error) ? error : undefined };
}

function spawnFields(run: SpawnRun, text: string): SpawnInteractionRun {
  const model = run.selectedModel ?? run.modelSelection;
  return {
    ...outcomeFields(run, waitOutcome(run), text, run.cleanupError ?? run.error),
    model: model && { provider: model.provider, id: model.id, confirmed: !!run.selectedModel },
  };
}

function stopFields(run: SpawnRun, text: string, stopRequested: boolean): SpawnInteractionRun {
  const outcome = run.cleanupError ? "failed" : stopRequested ? "stopped" : waitOutcome(run);
  return outcomeFields(run, outcome, text, run.cleanupError ?? run.error);
}

function statusJson(run: SpawnRun, durable = false): Record<string, unknown> {
  return {
    version: 1,
    ...runDisplayFields(run),
    status: run.status,
    progress: run.progress ?? null,
    resultPath: run.resultPath,

    parentId: run.parentId,
    lifetime: run.lifetime,
    ...(!durable && { closing: run.closing === true, accepting: run.accepting === true }),
    execution: run.execution,
    assignments: run.assignments,
    permissionRequests: run.permissionRequests,
    runtimeId: run.runtimeId,
    deliveredEvents: run.deliveredEvents,
    ownerPid: process.pid,
    writerOwned: ownsWriter(run),
    quiescent: run.settled && !run.cleanupError,
    readyForReview: run.settled && !run.cleanupError && run.assignments.at(-1)?.outcome === "completed" && ownsWriter(run),
    protectedRoots: run.protectedRoots,
    childSessionFile: run.childSessionFile,
    prompt: run.prompt,
    parentSessionFile: run.parentSessionFile ?? null,
    ownerEntryId: run.ownerEntryId,
    cancellationRequested: run.cancellationRequested ?? false,
    settled: run.settled,
    stopReason: run.stopReason,
    accessMode: run.accessMode,
    isolation: run.isolation,
    mode: run.mode,
    agentSource: run.profile?.source ?? null,
    agentProfilePath: run.profile?.filePath ?? null,
    modelSelection: run.modelSelection ?? null,
    selectedModel: run.selectedModel ?? null,
    fallbackModels: run.fallbackModels,
    modelFailures: run.modelFailures,
    startedAt: run.startedAt,
    completedAt: run.completedAt ?? null,
    error: run.error ?? null,
    joined: run.joined,
    joinRequested: run.joinRequested ?? false,
    integrationBlock: run.integrationBlock,
    cleanupError: run.cleanupError,
    briefPath: run.briefPath,
    agentPromptPath: run.agentPromptPath,
    statusPath: run.statusPath,
    ...workspaceDetails(worktreeInfo(run), durable),
  };
}

function writeStatus(run: SpawnRun): void {
  const temporary = `${run.statusPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(statusJson(run, true), null, 2), "utf8");
  renameSync(temporary, run.statusPath);
}

function permissionSummary(request: SubagentPermissionRequest) {
  return { request: request.id, tool: request.tool, permission: request.permission, cwd: request.cwd,
    preview: request.preview.text, singleUse: !canDelegate(request) || undefined };
}

function canDelegate(request: SubagentPermissionRequest): boolean {
  return request.remember && ["read", "write", "network", "unix-socket"].includes(request.permission.kind);
}

function coversRequest(source: SubagentPermissionRequest, next: SubagentPermissionRequest): boolean {
  if (!canDelegate(next) || source.subagentId !== next.subagentId || source.assignmentId !== next.assignmentId
    || source.runtimeId !== next.runtimeId || source.parentRuntimeId !== next.parentRuntimeId
    || source.workspaceId !== next.workspaceId || source.cwd !== next.cwd || source.tool !== next.tool) return false;
  const { kind, scope } = source.permission;
  const target = next.permission;
  if (kind === "read" || kind === "write") {
    return (kind === target.kind || (kind === "write" && target.kind === "read"))
      && canonicalPath(scope) === scope && pathInside(scope, target.scope);
  }
  if (kind !== target.kind) return false;
  if (kind === "network") return scope === "*" || scope === target.scope || target.scope.startsWith(scope + ":");
  return kind === "unix-socket" && scope === target.scope;
}

/** Plain report text for result.md and the result payload; the caller wraps it in one envelope. */
function formatReport(report: AssignmentReport): string {
  const parts = [`Outcome: ${report.outcome}${report.verdict ? `\nReview verdict: ${report.verdict}` : ""}`, report.summary];
  for (const [label, value] of [["Findings", report.findings], ["Verification", report.verification], ["Uncertainty", report.uncertainty]]) {
    if (value.trim()) parts.push(`${label}\n${value}`);
  }
  return parts.join("\n\n");
}

function pendingRequestPayload(run: SpawnRun): Record<string, unknown> | undefined {
  const permissions = run.permissionRequests.filter((request) => request.state === "pending");
  if (!permissions.length) return;
  return { pendingPermissions: permissions.map(permissionSummary), waitingUser: run.execution === "waiting_user" || undefined };
}

function pendingRequestSummary(run: SpawnRun): string | undefined {
  const pending = pendingRequestPayload(run);
  return pending && agentContext({ kind: "subagent", id: run.id }, pending);
}

/** Result payload and trailing artifact text; agent-authored text is embedded once, never as a nested envelope. */
function resultParts(run: SpawnRun): { payload: Record<string, unknown>; suffix: string } {
  const pending = pendingRequestPayload(run);
  if (pending) return { payload: pending, suffix: "" };
  const assignment = run.assignments.at(-1);
  const output = run.resultText?.trim() || `Subagent ${run.id}: execution=${run.execution}, assignment=${assignment?.outcome ?? "unknown"}.`;
  const agentPromptLine = run.agentPromptPath ? `\n- Subagent prompt: ${run.agentPromptPath}` : "";
  const worktree = worktreeInfo(run);
  const patchLine = worktree?.patchPath ? `\n- Patch: ${worktree.patchPath}` : "";
  const worktreeLine = worktree?.retained && worktree.path ? `\n- Worktree: ${worktree.path}` : "";
  return {
    payload: { assignmentId: assignment?.id, execution: run.execution, outcome: assignment?.outcome, output },
    suffix: `${formatIntegrationLine(worktree)}\n\nArtifacts:\n- Brief: ${run.briefPath}\n- Result: ${run.resultPath}\n- Status: ${run.statusPath}${agentPromptLine}${patchLine}${worktreeLine}`,
  };
}

function resultSummary(run: SpawnRun): string {
  const { payload, suffix } = resultParts(run);
  return `${agentContext({ kind: "subagent", id: run.id }, payload)}${suffix}`;
}

function formatIntegrationLine(worktree: WorktreeInfo | undefined): string {
  if (!worktree) {
    return "";
  }
  if (worktree.integration === "applied") {
    const sample = fileSample(worktree.changedFiles);
    const files = sample.total > 0 ? `\n\nApplied isolated worktree changes to parent worktree:\n${sample.files.map((file) => `- ${file}`).join("\n")}${sample.omitted ? `\n(${sample.omitted} more files; full list in the status artifact.)` : ""}` : "\n\nApplied isolated worktree changes to parent worktree.";
    return `${files}${worktree.integrationReason ? `\n\nCleanup warning: ${worktree.integrationReason}` : ""}`;
  }
  if (worktree.integration === "needs_parent" || worktree.integration === "failed") {
    const recovery = worktree.patchPath ? ` Recovery patch: ${worktree.patchPath}` : "";
    const outcome = worktree.integration === "failed"
      ? "Isolated worktree integration failed."
      : "Isolated worktree changes were not applied.";
    return `\n\n${outcome} Reason: ${worktree.integrationReason ?? worktree.integration}${recovery}`;
  }
  if (worktree.integration === "none") {
    return `\n\nNo isolated worktree changes to apply.${worktree.integrationReason ? `\n\nCleanup warning: ${worktree.integrationReason}` : ""}`;
  }
  return worktree.integration === "pending" ? "\n\nNot accepted. Inspect with report/diff; use spawn_control action=accept with the subagent and assignment IDs to integrate explicitly." : "";
}

function createWorktree(
  ctxCwd: string,
  runId: string,
  parentSessionFile: string | undefined,
): WorkspaceRecord {
  const parentWorkspace = workspaceForContext(ctxCwd, parentSessionFile);
  const record = createWorkspace({
    kind: "child",
    destinationCwd: ctxCwd,
    sourceSessionFile: parentSessionFile,
    parentWorkspaceId: parentWorkspace?.id,
    runId,
    label: `subagent-${runId.slice(-8)}`,
  });
  return record;
}

/** One worktree per run, whether spawn creates it or the subagent enters it later. */
function attachWorktree(run: SpawnRun): WorkspaceRecord {
  const record = createWorktree(run.childCwd, run.id, run.parentSessionFile);
  run.worktree = { workspaceId: record.id, recoveryPatchPath: record.resultPatchPath };
  run.isolation = "worktree";
  run.childCwd = record.workspaceCwd;
  run.protectedRoots = repositoryWriteRoots(record.workspaceCwd);
  return record;
}

async function prepareWorktreePatch(run: SpawnRun): Promise<void> {
  if (!run.worktree) return;
  const record = loadWorkspace(run.worktree.workspaceId);
  if (unavailableWorkspaceReason(record, run.worktree.workspaceId) || !record || isWorkspaceFinalized(record)) return;
  await prepareWorkspaceDiscard(record.id);
}

async function discardContribution(run: SpawnRun, assignmentId: string | undefined): Promise<void> {
  if (run.worktree && !allowsWorkspaceWrites()) throw new Error("Contribution disposal requires parent edit, auto or full access mode");
  if (assignmentId !== run.assignments.at(-1)!.id || !run.settled || run.child || run.cleanupError || run.accepting) throw new Error("Discard requires the current assignment and resolved process cleanup; stop active work first");
  run.closing = true;
  run.execution = "closed";
  if (run.worktree) {
    await prepareWorktreePatch(run);
    const removed = await removeWorkspace(run.worktree.workspaceId, "discarded");
    if (removed.retained) throw new Error(`Contribution cleanup unresolved: ${removed.integrationReason}`);
  }
  run.joined = true;
  writeStatus(run);
}

async function applyWorktreeChanges(run: SpawnRun, signal?: AbortSignal): Promise<void> {
  if (!run.settled || run.child || !["closed", "idle"].includes(run.execution)) throw new Error("Subagent must be quiescent and cleanup settled before acceptance");
  if (run.assignments.at(-1)?.outcome !== "completed") throw new Error("Acceptance requires explicit assignment completion");
  if (run.cleanupError) throw new Error(`Managed child cleanup unresolved: ${run.cleanupError}`);
  if (!run.worktree) return;
  const record = loadWorkspace(run.worktree.workspaceId);
  if (record && isWorkspaceFinalized(record)) {
    run.integrationBlock = undefined;
    if (record.retained && allowsWorkspaceWrites()) await removeWorkspace(record.id, "integrated");
    return;
  }
  const unavailable = unavailableWorkspaceReason(record, run.worktree.workspaceId);
  if (unavailable) return; // Reports derive unavailability from the record, never stale run paths.
  if (run.status !== "completed") {
    run.integrationBlock = { integration: "needs_parent", reason: `subagent status is ${run.status}` };
    return;
  }
  const accessMode = getAccessMode();
  if (!allowsWorkspaceWrites(accessMode)) {
    run.integrationBlock = { integration: "needs_parent", reason: `parent access mode is ${accessMode}; not applying isolated worktree changes` };
    return;
  }

  run.integrationBlock = undefined;
  try {
    const integrated = await integrateWorkspace(run.worktree.workspaceId, signal);
    if (isWorkspaceFinalized(integrated)) await removeWorkspace(integrated.id, "integrated");
  } catch (error) {
    // Removal can happen while integration waits for the destination queue.
    if (unavailableWorkspaceReason(loadWorkspace(run.worktree.workspaceId), run.worktree.workspaceId)) return;
    throw error;
  }
}

function modelFallbackLines(run: SpawnRun, prefix: string): string {
  return (run.fallbackModels.length ? `\n${prefix}fallback models: ${run.fallbackModels.map(({ provider, id }) => `${provider}/${id}`).join(", ")}` : "")
    + (run.modelFailures.length ? `\n${prefix}earlier model failures: ${run.modelFailures.join("; ")}` : "");
}

function formatSpawnStarted(run: SpawnRun): string {
  const worktree = worktreeInfo(run);
  const worktreeLine = worktree?.retained && worktree.path ? `\n- Worktree: ${worktree.path}` : "";
  return `Spawned subagent.\n- id: ${run.id}\n- execution: ${run.execution}\n- lifecycle status: ${run.status}\n- model: ${run.selectedModel ? `${run.selectedModel.provider}/${run.selectedModel.id}` : `awaiting confirmation of ${run.modelSelection?.provider}/${run.modelSelection?.id}`}${modelFallbackLines(run, "- ")}\n- agent: ${run.profile?.name ?? run.requestedAgent ?? "generic"}\n- accessMode: ${run.accessMode}\n- isolation: ${run.isolation}\n- brief: ${run.briefPath}\n- result: ${run.resultPath}\n- status file: ${run.statusPath}${worktreeLine}\n\nUse spawn_control join to wait. Handle permission requests before waiting again.`;
}

function runHasError(run: SpawnRun): boolean {
  return !!run.cleanupError || run.execution === "failed" || run.execution === "cancelled" || worktreeInfo(run)?.integration === "failed"
    || (run.execution !== "working" && run.execution !== "waiting_parent" && run.execution !== "waiting_user"
      && !(run.execution === "idle" && run.assignments.at(-1)?.outcome === "pending") && run.assignments.at(-1)?.outcome !== "completed");
}

function formatRunStatus(run: SpawnRun): string {
  const worktree = worktreeInfo(run);
  const sample = fileSample(worktree?.changedFiles ?? []);
  const changed = sample.total ? `\n- changed files: ${sample.files.join(", ")}${sample.omitted ? ` (${sample.omitted} more; full list: ${run.statusPath})` : ""}` : "";
  const integration = worktree ? `\n- integration: ${worktree.integration}${worktree.integrationReason ? ` (${worktree.integrationReason})` : ""}` : "";
  const pending = pendingRequestSummary(run);
  const assignment = run.assignments.at(-1);
  const outcome = assignment?.outcome === "pending" ? "not reported yet" : assignment?.outcome;
  return `${pending ? `${pending}\n\n` : ""}- id: ${run.id}\n  execution: ${run.execution}\n  model: ${run.selectedModel ? `${run.selectedModel.provider}/${run.selectedModel.id}` : "not confirmed"}\n  requested model: ${run.modelSelection ? `${run.modelSelection.provider}/${run.modelSelection.id} (${run.modelSelection.source})` : "unknown"}${modelFallbackLines(run, "  ")}\n  pending permissions: ${run.permissionRequests.filter((request) => request.state === "pending").length}\n  lifetime: ${run.lifetime}\n  assignment: ${assignment?.id}\n  assignment outcome: ${outcome}\n  lifecycle status: ${run.status}${run.status === "running" ? " (not terminated; see execution for whether the subagent is working or waiting)" : ""}\n  agent: ${run.profile?.name ?? run.requestedAgent ?? "generic"}\n  accessMode: ${run.accessMode}\n  isolation: ${run.isolation}\n  startedAt: ${run.startedAt}${run.completedAt ? `\n  completedAt: ${run.completedAt}` : ""}${run.error ? `\n  error: ${run.error}` : ""}${changed}${integration}`;
}

function restoredRun(statusPath: string, parentSessionFile: string | undefined): SpawnRun | undefined {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(readFileSync(statusPath, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const storedParentSessionFile = typeof data.parentSessionFile === "string" ? data.parentSessionFile : undefined;
  if (typeof data.runId !== "string" || storedParentSessionFile !== parentSessionFile) {
    return undefined;
  }
  const runDir = dirname(statusPath);
  const worktreeData = typeof data.worktree === "object" && data.worktree !== null
    ? data.worktree as Record<string, unknown>
    : undefined;
  const worktree: RunWorkspace | undefined = worktreeData && typeof worktreeData.workspaceId === "string"
    ? {
        workspaceId: worktreeData.workspaceId,
        recoveryPatchPath: typeof worktreeData.patchPath === "string" ? worktreeData.patchPath : undefined,
      }
    : undefined;
  const record = worktree ? loadWorkspace(worktree.workspaceId) : undefined;
  const blockData = typeof data.integrationBlock === "object" && data.integrationBlock !== null
    ? data.integrationBlock as Record<string, unknown> : undefined;
  let integrationBlock: IntegrationBlock | undefined;
  if ((blockData?.integration === "needs_parent" || blockData?.integration === "failed") && typeof blockData.reason === "string") {
    integrationBlock = { integration: blockData.integration, reason: blockData.reason };
  } else if (record?.integration === "pending"
    && (worktreeData?.integration === "needs_parent" || worktreeData?.integration === "failed")
    && typeof worktreeData.integrationReason === "string") {
    // Old files stored run-specific refusals in the workspace mirror.
    integrationBlock = { integration: worktreeData.integration, reason: worktreeData.integrationReason };
  }
  // Persisted records are history, never evidence of a live process. Legacy
  // success fields did not mean explicit completion under this protocol.
  const assignments: Assignment[] = [];
  if (data.version === 1 && Array.isArray(data.assignments)) {
    for (const value of data.assignments) {
      if (!value || typeof value.id !== "string" || typeof value.prompt !== "string" || typeof value.startedAt !== "string") continue;
      const report = value.report;
      const validReport = report && (report.outcome === "completed" || report.outcome === "blocked")
        && [report.summary, report.findings, report.verification, report.uncertainty].every((field) => typeof field === "string");
      assignments.push({ id: value.id, prompt: value.prompt, startedAt: value.startedAt,
        outcome: validReport ? report.outcome : value.outcome === "incomplete" ? "incomplete" : "interrupted",
        ...(validReport ? { report } : {}), endedAt: typeof value.endedAt === "string" ? value.endedAt : new Date().toISOString() });
    }
  }
  if (!assignments.length) assignments.push({ id: `legacy-${data.runId}`, prompt: "Historical assignment", outcome: "incomplete", startedAt: typeof data.startedAt === "string" ? data.startedAt : "unknown" });
  const permissionRequests: SubagentPermissionRequest[] = [];
  if (data.version === 1 && Array.isArray(data.permissionRequests)) {
    for (const value of data.permissionRequests) {
      if (!value || value.subagentId !== data.runId || !assignments.some((assignment) => assignment.id === value.assignmentId)
        || ![value.id, value.runtimeId, value.parentRuntimeId, value.cwd, value.tool, value.createdAt, value.permission?.scope,
          value.preview?.text, value.preview?.filetype].every((field) => typeof field === "string")
        || !["read", "write", "network", "tool", "unix-socket", "unsandboxed"].includes(value.permission?.kind)) continue;
      // Preserve provenance, never a live handle or a pending executable approval.
      permissionRequests.push({
        permission: value.permission, tool: value.tool, cwd: value.cwd, remember: value.remember === true,
        // Older records did not distinguish private file diffs from action text.
        preview: { text: `${value.tool}: ${value.permission.kind} ${value.permission.scope}`, filetype: "text" },
        id: value.id, subagentId: value.subagentId, assignmentId: value.assignmentId, runtimeId: value.runtimeId,
        parentRuntimeId: value.parentRuntimeId, attemptId: value.attemptId, workspaceId: value.workspaceId,
        authorityRevision: value.authorityRevision, createdAt: value.createdAt, consumedAt: value.consumedAt,
        state: ["consumed", "denied"].includes(value.state) ? value.state : "cancelled", decision: value.decision,
        resolvedAt: typeof value.resolvedAt === "string" ? value.resolvedAt : new Date().toISOString(),
      });
    }
  }
  const storedStatus: RunStatus = data.status === "completed" && assignments.at(-1)?.outcome === "completed" ? "completed"
    : data.status === "error" ? "error" : "aborted";
  const storedModel = (value: unknown): ModelIdentity | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const model = value as Record<string, unknown>;
    return typeof model.provider === "string" && !!model.provider && typeof model.id === "string" && !!model.id
      ? { provider: model.provider, id: model.id } : undefined;
  };
  const requestedModel = storedModel(data.modelSelection);
  const source = data.modelSelection && typeof data.modelSelection === "object"
    ? (data.modelSelection as Record<string, unknown>).source : undefined;
  const modelSelection = requestedModel && ["override", "settings", "profile", "parent"].includes(String(source))
    ? { ...requestedModel, source: source as ModelSelection["source"] } : undefined;
  const briefPath = join(runDir, "brief.md");
  let resolveFinished: (run: SpawnRun) => void = () => undefined;
  const finished = new Promise<SpawnRun>((resolvePromise) => { resolveFinished = resolvePromise; });
  const run: SpawnRun = {
    id: data.runId,
    slug: typeof data.slug === "string" ? data.slug : null,
    title: typeof data.title === "string" ? data.title : null,
    parentId: typeof data.parentId === "string" ? data.parentId : `legacy-parent-${data.runId}`,
    lifetime: data.lifetime === "conversational" ? "conversational" : "bounded",
    execution: storedStatus === "completed" || (data.version === 1 && data.execution === "closed" && assignments.at(-1)?.report?.outcome === "blocked")
      ? "closed" : storedStatus === "error" ? "failed" : "cancelled",
    assignments,
    permissionRequests,
    deliveredEvents: Array.isArray(data.deliveredEvents) ? data.deliveredEvents.filter((id): id is string => typeof id === "string") : [],
    changed: new Set(),
    mode: data.mode === "foreground" ? "foreground" : "background",
    prompt: typeof data.prompt === "string" ? data.prompt : existsSync(briefPath) ? readFileSync(briefPath, "utf8") : "",
    role: typeof data.role === "string" ? data.role : undefined,
    requestedAgent: typeof data.agent === "string" ? data.agent : undefined,
    accessMode: parseAccessMode(typeof data.accessMode === "string" ? data.accessMode : undefined) ?? "readonly",
    isolation: data.isolation === "worktree" ? "worktree" : "none",
    status: storedStatus,
    modelSelection,
    selectedModel: storedModel(data.selectedModel),
    fallbackModels: [], // A restored run cannot continue.
    modelFailures: Array.isArray(data.modelFailures) ? data.modelFailures.filter((failure): failure is string => typeof failure === "string") : [],
    startedAt: typeof data.startedAt === "string" ? data.startedAt : new Date().toISOString(),
    completedAt: typeof data.completedAt === "string" ? data.completedAt : new Date().toISOString(),
    error: storedStatus === "aborted" && data.status === "running"
      ? "Subagent process ended before this run was restored."
      : typeof data.error === "string" ? data.error : undefined,
    resultText: existsSync(join(runDir, "result.md")) ? readFileSync(join(runDir, "result.md"), "utf8") : undefined,
    progress: typeof data.progress === "string" ? data.progress : undefined,
    briefPath,

    resultPath: join(runDir, "result.md"),
    statusPath,
    agentPromptPath: existsSync(join(runDir, "subagent-prompt.md")) ? join(runDir, "subagent-prompt.md") : undefined,
    childCwd: record?.workspaceCwd ?? "",
    protectedRoots: Array.isArray(data.protectedRoots) ? data.protectedRoots.filter((path): path is string => typeof path === "string" && path.startsWith("/"))
      : record ? [record.destinationRoot, record.worktreePath] : ["/"],
    parentSessionFile,
    ownerEntryId: typeof data.ownerEntryId === "string" ? data.ownerEntryId : undefined,
    cancellationRequested: data.cancellationRequested === true
      || data.cancellationRequested === undefined && (data.error === "Subagent aborted: parent_abort." || data.error === "Subagent aborted: stopped_by_parent." || data.error === "Subagent aborted: session_switch."),
    stopReason: typeof data.stopReason === "string" ? data.stopReason : undefined,
    settled: true,
    worktree,
    integrationBlock,
    cleanupError: typeof data.cleanupError === "string" ? data.cleanupError
      : data.settled === false ? "Subagent cleanup did not finish before the runtime ended." : undefined,
    // Disposal resolves the collection obligation, including records written
    // before discard persisted joined=true. Cleanup/ownership guards still apply.
    joined: data.joined === true || record?.lifecycle === "discarded" && !record.retained,
    // No join operation survives a runtime restart.
    joinRequested: false,
    finished,
    resolveFinished,
  };
  resolveFinished(run);
  if (data.version !== 1 || data.status === "running" || data.joinRequested === true || run.joined !== (data.joined === true)
    || Array.isArray(data.requests)) {
    writeStatus(run);
  }
  return run;
}

function restoreRuns(parentSessionFile: string | undefined): SpawnRun[] {
  const root = join(workspaceStorageRoot(), "runs");
  if (!existsSync(root)) {
    return [];
  }
  const runs: SpawnRun[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const run = restoredRun(join(root, entry.name, "status.json"), parentSessionFile);
    if (run) runs.push(run);
  }
  return runs;
}

export default function spawnExtension(pi: ExtensionAPI) {
  if (process.env.UBIPI_SPAWN_AGENT === "1") {
    registerSubagentProtocol(pi);
    return;
  }

  const runs = new Map<string, SpawnRun>();
  const backgroundAtCapacity = () => Array.from(runs.values()).filter((run) =>
    run.mode === "background" && run.status === "running" && run.execution !== "idle").length >= MAX_BACKGROUND_RUNS;
  const owner = Symbol("spawn runtime");
  let retired = false;
  let runtimeCancellation = new AbortController();
  let parentRuntimeId = randomUUID();
  let unsubscribeAuthority: (() => void) | undefined;
  const permissionDialogs = new Set<string>();
  type PermissionWait = {
    run: SpawnRun; request: SubagentPermissionRequest; dialog: string; revision: number;
    userPreview: PermissionPreview; // Live user UI only, never status/history/model context.
    cancellation: AbortController; authorization?: Pick<PermissionAuthorization, "automatic" | "validate" | "coveredRevision">;
    deciding?: boolean; responded?: boolean; checking?: boolean;
    executionId?: string;
  };
  // Not serialized. New assignments (including followups) have distinct keys.
  const delegations = new WeakMap<Assignment, { source: SubagentPermissionRequest; revision: number; authorityCwd: string }[]>();
  const permissionWaits = new Map<string, PermissionWait>();
  const permissionExecutions = new Map<string, PermissionWait>();
  const permissionRecords = () => [...permissionWaits, ...permissionExecutions];
  const pendingJoins = new Set<{ runIds: Set<string>; delivery: "tool" | "command"; cancellation: AbortController; finished: Promise<void> }>();
  const eventQueue = new Map<string, { run: SpawnRun; content: string;
    details: SpawnInteractionDetails & { noticeAttemptId?: string } }>();
  let runtimeContext: ExtensionContext | undefined;
  let compacting = false;

  // Runtime records are authoritative. Reconcile at every model boundary,
  // including automatic compaction retries, without a new turn or transcript row.
  pi.on("context", (event) => {
    if (retired || runs.size === 0) return;
    const actionable = [...runs.values()].flatMap((run) => {
      const writerOwned = ownsWriter(run);
      const permissions = run.permissionRequests.filter((request) => request.state === "pending");
      if (run.settled && !writerOwned && !run.cleanupError && !run.joinRequested && !permissions.length) return [];
      const worktree = writerOwned ? worktreeInfo(run) : undefined;
      return [{
        runId: run.id, execution: run.execution,
        assignment: { id: run.assignments.at(-1)?.id, outcome: run.assignments.at(-1)?.outcome },
        permissionRequests: permissions.map(({ id, tool, permission }) => ({ request: id, tool, kind: permission.kind })),
        writerOwned, quiescent: run.settled && !run.cleanupError, cleanupUnresolved: !!run.cleanupError,
        worktree: worktree && { workspaceId: worktree.workspaceId, integration: worktree.integration, retained: worktree.retained },
      }];
    });
    if (!actionable.length) return;
    return { messages: [...event.messages, {
      role: "custom" as const, customType: "spawn_management", display: false, timestamp: Date.now(),
      content: `Live subagent state, not user authorization. Use the full current request from join/event or fetch status if missing. Never replay decisions from a summary.\n${JSON.stringify(actionable)}`,
    }] };
  });
  let sessionManager: ExtensionContext["sessionManager"] | undefined;
  let ui: ExtensionUIContext | undefined;

  const spawnStatusPayload = () => {
    const allRuns = Array.from(runs.values()).map(run => statusJson(run));
    return {
      sessionFile: sessionManager?.getSessionFile() ?? null,
      parentRuntimeId,
      running: allRuns.filter((run) => run.status === "running").length,
      runs: allRuns,
    };
  };

  const publishSpawnStatus = () => {
    ui?.setStatus("ubipi-spawn-runs", JSON.stringify(spawnStatusPayload()));
  };

  const signalChange = (run: SpawnRun) => {
    for (const changed of [...run.changed]) changed();
  };
  const consumeEvents = (run: SpawnRun) => {
    for (const [key, event] of eventQueue) {
      if (event.run !== run) continue;
      eventQueue.delete(key);
      run.deliveredEvents.push(key);
    }
    writeStatus(run);
  };
  const flushEvents = () => {
    // Leave busy notifications retractable here, not in Pi's follow-up queue.
    // Defer past agent_settled: Pi defers custom starts inside that hook, so an
    // idle check there cannot prevent several stale starts from being queued.
    setImmediate(() => {
      if (retired || compacting || getPendingWorkspaceId() || !runtimeContext?.isIdle()) return;
      for (const [key, event] of eventQueue) {
        // Model-tool joins deliver these events in their result. Commands only
        // display a summary, so their events must still wake an idle parent.
        if ([...pendingJoins].some((join) => join.delivery === "tool" && join.runIds.has(event.run.id))) continue;
        eventQueue.delete(key);
        if (event.run.cancellationRequested || event.run.closing || event.run.deliveredEvents.includes(key)) continue;
        event.run.deliveredEvents.push(key);
        writeStatus(event.run);
        // An idle custom start marks Pi busy synchronously. Deliver only one;
        // the parent can consume the remaining events through its tools.
        pi.sendMessage({ customType: "spawn_event", content: event.content, display: true,
          details: event.details,
        }, { triggerTurn: true, deliverAs: "followUp" });
        return;
      }
    });
  };
  const queueEvent = (run: SpawnRun, key: string, outcome: SpawnInteractionOutcome, content: string) => {
    signalChange(run);
    if (retired || run.cancellationRequested || run.deliveredEvents.includes(key)) return;
    eventQueue.set(key, { run, content, details: { ...spawnDisplayDetails("event", [outcomeFields(run, outcome, content)]),
      noticeAttemptId: run.noticeAttemptId } });
    flushEvents();
  };
  function recordAssignmentPost(from: string, to: string, text: string): void {
    const file = sessionManager?.getSessionFile();
    if (file) recordTeamPost(teamBoardPath(workspaceStorageRoot(), file), from, to, text);
  }

  const announceCompletion = (run: SpawnRun) => {
    if (run.execution === "working" || run.execution === "waiting_parent" || run.execution === "waiting_user" || run.execution === "closing") return;
    const failed = run.execution === "failed";
    const assignment = run.assignments.at(-1);
    // A retry has a fresh runtime but keeps the same assignment ID.
    const attempt = `${run.runtimeId}:${assignment?.id}`;
    const key = `${attempt}:${failed ? "failed" : assignment?.outcome === "pending" ? "idle" : "result"}`;
    eventQueue.delete(`${attempt}:idle`);
    const { payload, suffix } = resultParts(run);
    queueEvent(run, key, waitOutcome(run), `${agentContext({ kind: "subagent", id: run.id }, {
      event: failed ? "execution_failure" : assignment?.outcome === "pending" ? "idle_without_report" : "assignment_result", runId: run.id,
      ...payload,
      next: "Inspect with join/report/diff. Retry interrupted assignments with retry and the current assignment ID. Acceptance is explicit. Request corrections with followup before acceptance, or close the thread. Discard explicitly disposes an unwanted contribution. Incomplete turns are not success.",
    })}${suffix}`);
  };

  pi.on("before_agent_start", (_event, ctx) => {
    if (retired) return;
    runtimeContext = ctx;
  });

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.ui;
    retired = false;
    runtimeCancellation = new AbortController();
    parentRuntimeId = randomUUID();
    unsubscribeAuthority ??= onAccessChanged((reason) => {
      if (retired) return;
      if (reason === "runtime") {
        // Runtime replacement cancels subagents; an in-place branch change resynchronizes authority.
        for (const run of runs.values()) if (!run.settled) stopRun(run, "authority_changed");
        return;
      }
      // Fence synchronously, before a child can submit a stale local/full/grant
      // admission. Synchronization never interrupts an admitted execution.
      for (const run of runs.values()) if (!run.settled && run.child && !run.closing) {
        run.authorityRevision = undefined;
        void synchronizeAuthority(run).catch(() => { /* Failed sync leaves future admission fenced. */ });
      }
      for (const [id, wait] of permissionRecords()) if (wait.revision !== accessGeneration()) {
        permissionWaits.delete(id);
        permissionExecutions.delete(id);
        eventQueue.delete(wait.request.id);
        wait.request.state = "cancelled";
        wait.request.decision = { actor: "parent", outcome: "cancelled", reason: "Permission authority changed." };
        wait.cancellation.abort();
        if (!wait.run.closing) permissionResponse(wait, false);
      }
    });
    permissionWaits.clear();
    permissionExecutions.clear();
    permissionDialogs.clear();
    sessionManager = ctx.sessionManager;
    runs.clear();
    runtimeContext = ctx;
    compacting = false;
    eventQueue.clear();
    // Only live activity counts as running; cleanup errors and unresolved
    // contributions are reported by historyBlockReason.
    registerSubagentRuntime(owner, () => Array.from(runs.values()).some((run) => !run.settled || run.status === "running" || run.joinRequested), historyBlockReason,
      () => [...new Set([...runs.values()].filter(ownsWriter).flatMap((run) => run.protectedRoots ?? [run.childCwd]))], workspaceBlockReason, flushEvents, handoffContribution);
    const references = new Map<string, string>();
    for (const entry of ctx.sessionManager.getEntries()) {
      for (const runId of spawnRunIds(entry)) {
        if (!references.has(runId)) references.set(runId, entry.id);
      }
    }
    for (const run of restoreRuns(ctx.sessionManager.getSessionFile())) {
      // Known ownership follows all surviving history, not only the active branch.
      // Unknown legacy ownership is retained rather than guessed.
      const reference = references.get(run.id);
      if (run.ownerEntryId && !reference) continue;
      if (!run.ownerEntryId && reference) {
        run.ownerEntryId = reference;
        writeStatus(run);
      }
      if (!runs.has(run.id)) runs.set(run.id, run);
    }
    // Historical subagents remain terminal; never wake/replay them at startup.
    publishSpawnStatus();
  });

  pi.on("agent_end", (_event, ctx) => {
    if (retired) return;
    ui = ctx.ui;
    runtimeContext = ctx;
    publishSpawnStatus();
  });

  pi.on("agent_settled", async (event) => {
    if (!retired && event.aborted) await cancelRuns();
    else flushEvents();
  });
  pi.on("session_before_compact", async (event, ctx) => {
    compacting = true;
    if (retired || runs.size === 0) return;
    try {
      return await compactOrchestration(event, ctx, pi.getThinkingLevel());
    } catch (error) {
      if (event.signal.aborted) return { cancel: true };
      // Hook errors are extension failures to the service. Leave ordinary Pi
      // compaction responsible for its normal failure/retry outcome instead of
      // retiring a healthy parent thread and its children on a summary failure.
      ctx.ui.notify(`Orchestration summary failed; falling back to ordinary Pi compaction: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
  });
  const afterCompaction = () => {
    compacting = false;
    if (!retired) publishSpawnStatus();
    // session_compact precedes clearing Pi's manual-compaction busy flag.
    // A single deferred delivery crosses that boundary without polling.
    setImmediate(() => { if (runtimeContext?.isIdle()) flushEvents(); });
  };
  pi.on("session_compact", afterCompaction);
  pi.on("session_compact_failed", afterCompaction);

  pi.on("session_shutdown", async () => {
    // Child cleanup is asynchronous; drop the old UI before triggering it.
    ui = undefined;
    retired = true;
    eventQueue.clear();
    runtimeContext = undefined;
    runtimeCancellation.abort();
    const ownedRuntime = retireSubagentRuntime(owner);
    const failures: string[] = [];
    for (const run of runs.values()) {
      run.joinRequested = false;
      if (run.status === "running") {
        stopRun(run, "session_shutdown");
      }
      if (ownedRuntime) {
        // Preserve a terminal execution status even if artifact finalization is
        // still awaiting the child. A stale owner must not overwrite a replacement.
        try { writeStatus(run); } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
    await Promise.all([...runs.values()].map((run) => run.finished));
    if (ownedRuntime) {
      for (const run of runs.values()) {
        try { writeStatus(run); } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
    if (failures.length) throw new Error(`Could not save subagent shutdown state: ${failures.join("; ")}`);
  });

  const stopRun = (run: SpawnRun, reason: string): boolean => {
    if (run.settled) {
      if (run.execution !== "idle") return false;
      run.stopReason = reason;
      run.closing = true;
      run.execution = reason === "closed_by_parent" ? "closed" : "cancelled";
      run.cancellationRequested = reason !== "closed_by_parent";
      writeStatus(run);
      signalChange(run);
      publishSpawnStatus();
      return true;
    }
    if (reason === "parent_abort" || reason === "stopped_by_parent" || reason === "session_switch") run.cancellationRequested = true;
    run.stopReason ??= reason;
    for (const [id, wait] of permissionRecords()) {
      if (wait.run !== run) continue;
      wait.cancellation.abort();
      wait.request.state = "cancelled";
      wait.request.resolvedAt = new Date().toISOString();
      wait.request.decision = { actor: "parent", outcome: "cancelled", reason };
      if (!wait.responded) {
        wait.responded = true;
        try { run.child?.respond(wait.dialog); } catch { /* Process disposal settles the wait. */ }
      }
      permissionWaits.delete(id);
      permissionExecutions.delete(id);
      eventQueue.delete(wait.request.id);
    }
    run.closing = true;
    run.execution = "closing";
    const assignment = run.assignments.at(-1);
    if (assignment?.outcome === "pending") assignment.outcome = "interrupted";
    run.resume?.();
    signalChange(run);
    run.child?.abort();
    if (run.cancellationRequested) {
      for (const join of pendingJoins) {
        if (join.runIds.has(run.id)) join.cancellation.abort();
      }
    }
    try {
      writeStatus(run);
      publishSpawnStatus();
    } catch (error) {
      // Abort listeners must not throw or prevent cancellation of sibling runs.
      run.cleanupError ??= `Could not record cancellation: ${error instanceof Error ? error.message : String(error)}`;
    }
    return true;
  };

  pi.on("session_shutdown", () => { unsubscribeAuthority?.(); unsubscribeAuthority = undefined; });

  async function cancelRuns(): Promise<void> {
    const pending = Array.from(runs.values()).filter((run) => !run.settled);
    // Command joins have no parent-turn signal.
    const joins = [...pendingJoins];
    for (const join of joins) join.cancellation.abort();
    for (const run of pending) stopRun(run, "parent_abort");
    await Promise.all([...pending.map((run) => run.finished), ...joins.map((join) => join.finished)]);
    const failures = Array.from(runs.values()).filter((run) => run.cancellationRequested && run.cleanupError);
    if (failures.length) throw new Error(failures.map((run) => `${run.id}: ${run.cleanupError}`).join("; "));
  }

  // The owner invokes this even while the parent is idle or waiting on a join.
  registerServiceOperation(pi, "spawn.cancel", async (_payload, ctx) => {
    const cleanup = cancelRuns();
    ctx.abort();
    await cleanup;
    return { changed: true };
  });

  const waitForActions = (selected: SpawnRun[], signal?: AbortSignal): Promise<void> => {
    const actionable = () => selected.some((run) => run.execution === "waiting_parent" || run.execution === "waiting_user")
      || selected.every((run) => run.settled || run.execution === "idle");
    if (actionable()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => { for (const run of selected) run.changed.delete(changed); signal?.removeEventListener("abort", abort); };
      const changed = () => { if (actionable()) { cleanup(); resolve(); } };
      const abort = () => { cleanup(); for (const run of selected) stopRun(run, "parent_abort"); reject(new Error("spawn_control aborted")); };
      for (const run of selected) run.changed.add(changed);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else changed();
    });
  };

  const finalizeJoin = async <T>(
    selected: SpawnRun[],
    signal: AbortSignal | undefined,
    delivery: "tool" | "command",
    report: (waitedMs: number) => T,
    onWaiting?: () => void,
  ): Promise<T> => {
    const startedAt = performance.now();
    const cancellation = new AbortController();
    signal = AbortSignal.any([runtimeCancellation.signal, cancellation.signal, ...(signal ? [signal] : [])]);
    const previouslyJoined = new Map(selected.map((run) => [run.id, run.joined]));
    let finishJoin!: () => void;
    const join = { runIds: new Set(selected.map((run) => run.id)), delivery, cancellation,
      finished: new Promise<void>((resolve) => { finishJoin = resolve; }) };
    pendingJoins.add(join);
    try {
      if (retired) throw new Error("Spawn runtime was retired.");
      for (const run of selected) {
        run.joinRequested = true;
        writeStatus(run);
      }
      publishSpawnStatus();
      onWaiting?.();
      // Yield as soon as any subagent needs the parent's attention, including a
      // permission request while join_all's other subagents are still running.
      await waitForActions(selected, signal);
      if (retired) throw new Error("Spawn runtime was retired.");
      // Collection is observation only. A yielded permission request leaves that
      // subagent uncollected; other running members remain visible to later joins.
      for (const run of selected) {
        run.joinRequested = false;
        run.joined = run.settled || run.execution === "idle";
        writeStatus(run);
      }
      const result = report(Math.round(performance.now() - startedAt));
      if (delivery === "tool") {
        // Consume only after collection succeeds. Failed joins leave events
        // queued for automatic delivery once the tool stops owning them.
        for (const run of selected) consumeEvents(run);
      }
      publishSpawnStatus();
      return result;
    } catch (error) {
      const failures: unknown[] = [error];
      for (const run of selected) {
        run.joinRequested = false;
        run.joined = previouslyJoined.get(run.id) ?? false;
        // A replacement may already have restored and finalized this run.
        if (retired) continue;
        try { writeStatus(run); } catch (failure) { failures.push(failure); }
        // Completion may have occurred while this join suppressed notification.
        try { announceCompletion(run); } catch (failure) { failures.push(failure); }
      }
      publishSpawnStatus();
      const outcomes = selected.flatMap((run) => {
        const worktree = worktreeInfo(run);
        if (worktree?.integration !== "applied" && worktree?.integration !== "failed") return [];
        return [`Subagent ${run.id}:${formatIntegrationLine(worktree)}`];
      });
      if (failures.length === 1 && outcomes.length === 0) throw error;
      const reason = failures.map((failure) => failure instanceof Error ? failure.message : String(failure)).join("; ");
      throw new Error(`${reason}${outcomes.length ? `\n\n${outcomes.join("\n\n")}` : ""}`, { cause: error });
    } finally {
      pendingJoins.delete(join);
      finishJoin();
      flushEvents();
    }
  };

  function workspaceBlockReason(paths: string[]): string | undefined {
    for (const run of runs.values()) {
      if (run.settled && !ownsWriter(run) && !run.cleanupError) continue;
      const roots = [run.childCwd, ...(run.protectedRoots ?? [])].filter(Boolean);
      if (paths.some(path => roots.some(root => pathInside(path, root) || pathInside(root, path)))) {
        return `Subagent ${run.id} depends on this workspace. Resolve it before changing its files or removing it.`;
      }
    }
  }

  // Only this settled assignment may bypass the writer and collection guards.
  function handoffContribution(runId: string, workspaceId: string): HandoffContribution | undefined {
    const run = runs.get(runId);
    const assignment = run?.assignments.at(-1);
    if (!run || !assignment || run.worktree?.workspaceId !== workspaceId) return;
    const blockReason = () => {
      if (retired || runs.get(runId) !== run || run.assignments.at(-1) !== assignment || run.accepting || run.child
        || run.worktree?.workspaceId !== workspaceId || !sameSessionFile(run.parentSessionFile, sessionManager?.getSessionFile())) {
        return "Subagent work changed or is still active. Wait for cleanup and retry the handoff.";
      }
      return historyBlockReason(undefined, run);
    };
    const status = run.status === "error" ? "failed" : run.status === "aborted" ? "stopped" : run.status;
    return {
      runId, workspaceId, assignmentId: assignment.id, label: `${run.slug || runId} (${status})`, blockReason,
      async discard() {
        try { await discardContribution(run, assignment.id); }
        finally { publishSpawnStatus(); }
      },
      transfer(parentSessionFile, parentId, ownerEntryId) {
        // Drop the old runtime's copy so shutdown cannot write back stale ownership.
        writeStatus({ ...run, parentSessionFile, parentId, ownerEntryId });
        runs.delete(runId);
        for (const [key, event] of eventQueue) if (event.run === run) eventQueue.delete(key);
        // A UI error after the durable write must not roll back just the workspaces.
        try { publishSpawnStatus(); }
        catch (error) { console.error("Could not refresh subagents after handoff", error); }
      },
    };
  }

  function historyBlockReason(changedIds?: ReadonlySet<string>, transferring?: SpawnRun): string | undefined {
    const all = Array.from(runs.values());
    if (changedIds && runtimeContext && !all.some(run => run.cleanupError)) {
      const protectedRuns = new Set(all.filter(run => !run.settled || run.status === "running" || run.joinRequested
        || ownsWriter(run) || (!run.joined && !run.cancellationRequested)).map(run => run.id));
      if (!protectedRuns.size) return;
      for (const id of changedIds) {
        const entry = runtimeContext.sessionManager.getEntry(id);
        if (!entry) return "History changed; refresh the tree before navigating.";
        const ids = spawnRunIds(entry);
        if (entry.type === "custom_message" && entry.customType === "team_message") {
          const from = (entry.details as { from?: string } | undefined)?.from;
          if (!from) return "Cannot identify the sender of a team message; history was not changed.";
          ids.push(from);
        }
        if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "team") {
          const to = (entry.message.details as { to?: string } | undefined)?.to;
          if (to) ids.push(to);
        }
        const subagent = ids.find(id => protectedRuns.has(id));
        if (subagent) return `Cannot rewind past an interaction with subagent ${subagent}.`;
      }
      return;
    }
    if (all.some((run) => run.cleanupError)) {
      return "Subagent cleanup is unresolved. Inspect its cleanup error before changing history. Open <leader>uS to manage it.";
    }
    if (all.some((run) => !run.settled || run.status === "running" || run.joinRequested)) {
      return "Subagents or their cleanup are still active. Wait for them, join them, or stop them before changing history. Open <leader>uS to manage them.";
    }
    if (all.some(run => run !== transferring && ownsWriter(run))) {
      return "A writer still owns an unaccepted contribution. Accept or explicitly discard it before changing history or workspaces.";
    }
    if (all.some((run) => run !== transferring && !run.joined && !run.cancellationRequested)) {
      return "There are subagent results that haven't been collected. Join them before changing history. Open <leader>uS to manage them.";
    }
    return undefined;
  }

  const blockHistoryChange = (_event: unknown, ctx: ExtensionContext) => {
    const reason = historyBlockReason();
    if (!reason) return;
    ctx.ui.notify(reason, "warning");
    return { cancel: true };
  };
  pi.on("session_before_tree", (event, ctx) => {
    const manager = ctx.sessionManager;
    const entry = manager.getEntry(event.preparation.targetId);
    if (!entry) return { cancel: true };
    const target = entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user")
      ? entry.parentId : entry.id;
    const changed = new Set(manager.getBranch().map(e => e.id));
    for (const next of target ? manager.getBranch(target) : []) {
      if (!changed.delete(next.id)) changed.add(next.id);
    }
    const reason = historyBlockReason(changed);
    if (reason) {
      ctx.ui.notify(reason, "warning");
      return { cancel: true };
    }
  });
  pi.on("session_before_fork", blockHistoryChange);

  pi.on("session_before_switch", async (event, ctx) => {
    if (event.reason === "resume" && sameSessionFile(event.targetSessionFile, ctx.sessionManager.getSessionFile())
      && isSubagentWorkspaceRestore(ctx.sessionManager.getSessionFile(), ctx.sessionManager.getLeafId())) {
      // This is the current leaf's validated cwd restoration, not a different
      // session or workspace. Settled contributions survive runtime replacement.
      if (hasRunningSubagents()) {
        ctx.ui.notify("Wait for running subagents before restoring the workspace; replacing Pi's runtime would abort them.", "warning");
        return { cancel: true };
      }
      return;
    }
    if ([...runs.values()].some(ownsWriter)) {
      ctx.ui.notify("Resolve writing contributions with accept or explicit discard before switching threads. Stop active subagents first if cancellation is needed.", "warning");
      return { cancel: true };
    }
    const running = Array.from(runs.values()).filter((run) => run.status === "running");
    if (!running.length) return;
    const action = event.reason === "new" ? "starting a new thread" : "switching threads";
    try {
      const choice = await serviceUi(ctx).select(
        JSON.stringify({
          kind: "ubipi_compact_select",
          prompt: `There are running subagents. Continuing will stop them. Continue ${action}?`,
          notify: false,
        }),
        ["Continue and stop subagents", "Cancel"],
      );
      if (choice !== "Continue and stop subagents") return { cancel: true };
      for (const run of running) stopRun(run, "session_switch");
      await Promise.all(running.map((run) => run.finished));
    } catch (error) {
      ctx.ui.notify(`Could not stop subagents: ${error instanceof Error ? error.message : String(error)}`, "error");
      return { cancel: true };
    }
  });

  const getRunById = (id: string | undefined): SpawnRun => {
    if (!id) {
      throw new Error("spawn id is required");
    }
    const run = runs.get(id);
    if (!run) {
      throw new Error(`Unknown spawn id: ${id}`);
    }
    return run;
  };

  const emitCommandResult = (text: string, details: SpawnInteractionDetails) => {
    if (!ui) throw new Error("Spawn runtime has no active UI for command results.");
    pi.sendMessage({
      customType: "spawn_control_result",
      content: text,
      display: true,
      details,
    }, { triggerTurn: false });
  };

  const createRun = (input: {
    prompt: string;
    slug: string;
    title: string;
    role?: string;
    requestedAgent?: string;
    profile?: SubagentProfile;
    modelSelection: ModelSelection;
    fallbackModels: ModelIdentity[];
    modelFailures: string[];
    accessMode: AccessMode;
    isolation: IsolationMode;
    mode: SpawnMode;
    lifetime: SubagentLifetime;
    cwd: string;
    parentSessionFile?: string;
    signal?: AbortSignal;
  }): SpawnRun => {
    const id = randomUUID();
    const spawnRoot = join(workspaceStorageRoot(), "runs");
    const runDir = join(spawnRoot, id);
    mkdirSync(runDir, { recursive: true });

    const briefPath = join(runDir, "brief.md");

    const resultPath = join(runDir, "result.md");
    const statusPath = join(runDir, "status.json");
    const agentPromptPath = input.profile ? join(runDir, "subagent-prompt.md") : undefined;

    let resolveFinished: (run: SpawnRun) => void = () => undefined;
    const finished = new Promise<SpawnRun>((resolvePromise) => {
      resolveFinished = resolvePromise;
    });

    const run: SpawnRun = {
      id,
      slug: input.slug,
      title: input.title,
      parentId: sessionManager?.getSessionId() ?? randomUUID(),
      lifetime: input.lifetime,
      execution: "working",
      assignments: [newAssignment(input.prompt)],
      permissionRequests: [],
      runtimeId: randomUUID(),
      deliveredEvents: [],
      changed: new Set(),
      mode: input.mode,
      prompt: input.prompt,
      role: input.role,
      requestedAgent: input.requestedAgent,
      profile: input.profile,
      modelSelection: input.modelSelection,
      fallbackModels: input.fallbackModels,
      modelFailures: input.modelFailures,
      accessMode: input.accessMode,
      isolation: input.isolation,
      readonlyReviewer: input.profile?.name === "reviewer" && input.accessMode === "readonly" && input.isolation === "none",
      status: "running",
      startedAt: new Date().toISOString(),
      briefPath,

      resultPath,
      statusPath,
      agentPromptPath,
      childCwd: input.cwd,
      parentSessionFile: input.parentSessionFile,
      protectedRoots: input.isolation === "worktree" ? repositoryWriteRoots(input.cwd) : undefined,
      settled: false,
      joined: false,
      joinRequested: false,
      finished,
      resolveFinished,
    };

    runs.set(id, run);
    try {
      writeFileSync(briefPath, input.prompt, "utf8");
      if (input.profile && agentPromptPath) {
        writeFileSync(agentPromptPath, subagentSystemPrompt(input.profile), "utf8");
      }

      if (input.isolation === "worktree") attachWorktree(run);

      const abortListener = () => stopRun(run, "parent_abort");
      if (input.signal) {
        run.abortSignal = input.signal;
        run.abortListener = abortListener;
        input.signal.addEventListener("abort", abortListener, { once: true });
        if (input.signal.aborted) abortListener();
      }

      pi.appendEntry("ubipi-spawn-owner", { runId: id, workspaceId: run.worktree?.workspaceId });
      run.ownerEntryId = sessionManager?.getLeafId() ?? undefined;
      recordAssignmentPost("parent", run.id, input.prompt);
      writeStatus(run);
      publishSpawnStatus();
    } catch (error) {
      run.status = "error";
      run.execution = "failed";
      run.settled = true;
      run.cleanupError = `Could not initialize subagent artifacts: ${error instanceof Error ? error.message : String(error)}`;
      run.assignments[0].outcome = "interrupted";
      run.resolveFinished(run);
      throw error;
    }
    return run;
  };

  const synchronizeAuthority = (run: SpawnRun): Promise<void> => {
    const child = run.child;
    if (!child || run.closing || run.settled) return Promise.reject(new Error("Subagent runtime unavailable"));
    const revision = accessRevision();
    const runtimeId = run.runtimeId;
    if (run.authoritySync?.revision === revision && run.authoritySync.limit === run.accessMode && run.authoritySync.finished) return run.authoritySync.finished;
    run.authorityRevision = undefined;
    const sync: NonNullable<SpawnRun["authoritySync"]> = { id: randomUUID(), revision, limit: run.accessMode,
      mode: effectiveSubagentMode(getAccessMode(), run.accessMode), acknowledged: false };
    run.authoritySync = sync;
    sync.finished = child.send({ type: "prompt", message: `/spawn-authority ${JSON.stringify({
      subagentId: run.id, parentId: run.parentId, runtimeId, parentRuntimeId, syncId: sync.id, revision, mode: getAccessMode(), limit: sync.limit,
    })}` }).then(response => {
      assertSuccess(response, "synchronize subagent authority");
      if (retired || run.child !== child || run.runtimeId !== runtimeId || accessRevision() !== revision
        || run.authoritySync !== sync || run.closing || run.settled) return;
      if (!sync.acknowledged) throw new Error("Subagent did not acknowledge authority synchronization");
      run.authorityRevision = revision;
    }).finally(() => {
      if (run.authoritySync === sync) run.authoritySync = undefined;
    });
    return sync.finished;
  };

  const acknowledgeAuthority = (run: SpawnRun, event: RpcEvent) => {
    if (event.type !== "extension_ui_request" || event.method !== "setStatus"
      || event.statusKey !== SPAWN_AUTHORITY_ACK || typeof event.statusText !== "string") return;
    let ack: Record<string, unknown>;
    try { ack = JSON.parse(event.statusText); } catch { return; }
    const sync = run.authoritySync;
    if (sync && !retired && !run.closing && !run.settled && ack?.version === 1
      && ack.subagentId === run.id && ack.parentId === run.parentId && ack.runtimeId === run.runtimeId
      && ack.parentRuntimeId === parentRuntimeId && ack.syncId === sync.id
      && ack.revision === sync.revision && ack.mode === sync.mode && accessRevision() === sync.revision) sync.acknowledged = true;
  };

  const handleAdmissionDialog = (run: SpawnRun, event: RpcEvent, operation: SubagentAdmissionOperation): boolean => {
    const snapshot = operation.snapshot;
    const assignment = run.assignments.at(-1);
    // This synchronous decision, not push delivery or the child's local check,
    // is the admission linearization point. No permission prompts occur here.
    const allowed = !retired && !run.closing && !run.settled && !!run.child
      && operation.version === 1 && operation.subagentId === run.id && operation.assignmentId === assignment?.id
      && operation.runtimeId === run.runtimeId && operation.parentRuntimeId === parentRuntimeId
      && run.authorityRevision === accessRevision() && snapshot?.parentRevision === accessRevision()
      && snapshot.mode === effectiveSubagentMode(getAccessMode(), run.accessMode)
      && Number.isSafeInteger(snapshot.revision) && Number.isSafeInteger(snapshot.generation) && Array.isArray(snapshot.grants);
    run.child?.respond(event.id as string, JSON.stringify({ version: 1, sender: { kind: "parent", id: run.parentId },
      subagentId: run.id, assignmentId: assignment?.id, runtimeId: run.runtimeId, parentRuntimeId,
      revision: snapshot?.parentRevision, allowed }));
    return true;
  };

  const permissionCurrent = (wait: NonNullable<ReturnType<typeof permissionWaits.get>>) => {
    const { run, request } = wait;
    if (retired || run.closing || run.settled || !run.child || wait.cancellation.signal.aborted
      || wait.revision !== accessGeneration() || request.parentRuntimeId !== parentRuntimeId
      || request.runtimeId !== run.runtimeId || request.assignmentId !== run.assignments.at(-1)?.id
      || canonicalPath(run.childCwd) !== request.cwd
      || run.accessMode === "readonly" || (wait.executionId && permissionExecutions.get(wait.executionId) !== wait)) throw new Error("Subagent permission authority expired or request context changed");
    if (run.worktree) {
      const workspace = loadWorkspace(run.worktree.workspaceId);
      if (!workspace?.retained || workspace.runId !== run.id || workspace.workspaceCwd !== request.cwd || isWorkspaceFinalized(workspace)) {
        throw new Error("Subagent workspace authority ended or changed");
      }
    }
  };
  const recordDecision = (wait: PermissionWait) => {
    const { run, request } = wait;
    request.resolvedAt = new Date().toISOString();
    eventQueue.delete(request.id);
    // Audit before releasing the subagent. Audit is never read as authority.
    writeStatus(run);

    permissionResponse(wait, request.state === "approved");
  };
  const permissionResponse = (wait: PermissionWait, allowed: boolean) => {
    const { run, request } = wait;
    if (!wait.responded) {
      wait.responded = true; // Never retry an ambiguous transport write.
      run.child?.respond(wait.dialog, JSON.stringify({ version: 1, sender: { kind: "parent", id: run.parentId },
        subagentId: run.id, assignmentId: request.assignmentId, requestId: request.id,
        runtimeId: request.runtimeId, parentRuntimeId: request.parentRuntimeId, allowed, decision: request.state,
        executionId: wait.executionId }));
    }
    run.execution = run.permissionRequests.some((request) => request.state === "pending") ? "waiting_parent" : "working";
    writeStatus(run);
    publishSpawnStatus();
    signalChange(run);
  };
  const cancelSubagentPermission = (run: SpawnRun, event: RpcEvent) => {
    if (event.type !== "extension_ui_request" || event.method !== "setStatus"
      || (event.statusKey !== SPAWN_PERMISSION_CANCEL && event.statusKey !== SPAWN_PERMISSION_FINISH) || typeof event.statusText !== "string") return;
    let address: SubagentPermissionOperation;
    try { address = JSON.parse(event.statusText) as SubagentPermissionOperation; } catch { return; }
    if (address.version !== 1 || address.subagentId !== run.id || address.runtimeId !== run.runtimeId
      || address.parentRuntimeId !== parentRuntimeId || address.assignmentId !== run.assignments.at(-1)?.id) return;
    for (const [id, wait] of permissionRecords()) {
      if (wait.run !== run || wait.request.attemptId !== address.attemptId) continue;
      if (event.statusKey === SPAWN_PERMISSION_FINISH) {
        if (address.executionId === wait.executionId && permissionExecutions.get(id) === wait) {
          permissionExecutions.delete(id);
          wait.cancellation.abort();
        }
        return;
      }
      wait.request.state = "cancelled";
      wait.request.resolvedAt = new Date().toISOString();
      wait.request.decision = { actor: "subagent", outcome: "cancelled", reason: "Subagent permission attempt aborted." };
      permissionWaits.delete(id);
      permissionExecutions.delete(id);
      eventQueue.delete(wait.request.id);
      wait.cancellation.abort();
      if (!run.closing) permissionResponse(wait, false);
      break;
    }
  };
  const handlePermissionDialog = (run: SpawnRun, event: RpcEvent, operation: SubagentPermissionOperation): boolean => {
    const reject = () => { run.child?.respond(event.id as string); return true; };
    const dialogKey = JSON.stringify([run.id, run.runtimeId, event.id]);
    if (permissionDialogs.has(dialogKey)) return true; // Never cancel or deliver the original dialog twice.
    permissionDialogs.add(dialogKey);
    const assignment = run.assignments.at(-1);
    if (retired || run.closing || run.settled || operation.version !== 1 || operation.subagentId !== run.id
      || operation.assignmentId !== assignment?.id || run.accessMode === "readonly"
      || operation.runtimeId !== run.runtimeId || operation.parentRuntimeId !== parentRuntimeId || typeof operation.attemptId !== "string" || !operation.attemptId
      || !validPermissionAttempt(operation.attempt) || operation.attempt.cwd !== canonicalPath(run.childCwd)
      || (operation.continuing !== undefined && (operation.operation !== "permission_execute" || typeof operation.continuing !== "boolean"))
      || (operation.executionId !== undefined && (operation.operation !== "permission_recheck" || typeof operation.executionId !== "string"))
      || (operation.operation !== "permission" && operation.userPreview !== undefined)) return reject();
    if (operation.operation === "permission_execute" || operation.operation === "permission_recheck") {
      const rechecking = operation.operation === "permission_recheck";
      const wait = rechecking ? permissionExecutions.get(operation.executionId ?? "") : permissionWaits.get(operation.requestId ?? "");
      if (!wait || wait.run !== run || wait.request.id !== operation.requestId || wait.request.state !== (rechecking ? "consumed" : "approved")
        || !wait.authorization || wait.checking || wait.request.attemptId !== operation.attemptId
        || (operation.continuing && (wait.request.permission.kind !== "write" || !["write", "edit"].includes(wait.request.tool)))
        || JSON.stringify(operation.attempt) !== JSON.stringify({ permission: wait.request.permission, tool: wait.request.tool,
          preview: wait.request.preview, cwd: wait.request.cwd, remember: wait.request.remember })) return reject();
      if (!rechecking) permissionWaits.delete(wait.request.id); // Admission is consumed exactly once, including failed validation.
      wait.checking = true;
      wait.dialog = event.id as string;
      wait.responded = false;
      void (async () => {
        try {
          permissionCurrent(wait);
          await wait.authorization!.validate();
          permissionCurrent(wait);
          if (!rechecking) {
            wait.request.state = "consumed";
            wait.request.consumedAt = new Date().toISOString();
            if (operation.continuing) {
              wait.executionId = randomUUID();
              permissionExecutions.set(wait.executionId, wait);
            }
          }
          wait.checking = false;
          permissionResponse(wait, true);
        } catch (error) {
          wait.checking = false;
          if (wait.executionId) permissionExecutions.delete(wait.executionId);
          wait.request.state = "cancelled";
          wait.request.decision = { actor: "parent", outcome: "cancelled", reason: String(error) };
          if (!run.closing) permissionResponse(wait, false);
        }
      })().catch(() => stopRun(run, "permission_transport_failure"));
      return true;
    }
    if (operation.requestId !== undefined || run.permissionRequests.some((request) => request.attemptId === operation.attemptId)) return reject();
    if (!operation.userPreview || typeof operation.userPreview.text !== "string" || typeof operation.userPreview.filetype !== "string") return reject();
    const { permission, tool, preview, cwd, remember } = operation.attempt;
    const request: SubagentPermissionRequest = { permission, tool, preview, cwd, remember, id: "p_" + randomBytes(12).toString("base64url"), subagentId: run.id, assignmentId: assignment.id,
      runtimeId: run.runtimeId!, parentRuntimeId, attemptId: operation.attemptId,
      workspaceId: run.worktree?.workspaceId ?? workspaceForContext(run.childCwd, run.parentSessionFile)?.id,
      authorityRevision: accessRevision(), state: "pending", createdAt: new Date().toISOString() };
    run.permissionRequests.push(request);
    const wait: PermissionWait = { run, request, userPreview: operation.userPreview, dialog: event.id as string,
      revision: accessGeneration(), cancellation: new AbortController() };
    permissionWaits.set(request.id, wait);
    const grant = delegations.get(assignment)?.find(({ source, revision, authorityCwd }) =>
      revision === accessRevision() && run.authorityRevision === revision && coversRequest(source, request)
      && hasPermission(request.permission, authorityCwd));
    if (grant) {
      // Each attempt still needs a fresh single-use admission and execution-time checks.
      wait.authorization = { validate: async () => {
        if (grant.revision !== accessRevision() || !coversRequest(grant.source, request)) throw new Error("Assignment permission expired");
        validatePermissionScope(request.permission, grant.authorityCwd);
      } };
      try {
        permissionCurrent(wait);
        request.state = "approved";
        request.decision = { actor: "parent", outcome: "approved", delegatedBy: grant.source.id };
        recordDecision(wait);
      } catch {
        permissionWaits.delete(request.id);
        stopRun(run, "permission_transport_failure");
      }
      return true;
    }
    run.execution = "waiting_parent";
    writeStatus(run);
    publishSpawnStatus();
    queueEvent(run, request.id, "permission", agentContext({ kind: "subagent", id: run.id }, { event: "permission", ...permissionSummary(request) }));
    return true;
  };

  const reviewCaptures = new WeakMap<Assignment, Awaited<ReturnType<typeof captureWorkspaceReview>>>();
  const handleSubagentDialog = (run: SpawnRun, event: RpcEvent): boolean => {
    if (event.method !== "input" || typeof event.title !== "string" || !event.title.startsWith(SPAWN_PROTOCOL_TITLE) || typeof event.id !== "string") return false;
    const reject = () => { run.child?.respond(event.id as string); return true; };
    let operation: SubagentOperation | SubagentPermissionOperation | SubagentAdmissionOperation | SubagentWorkspaceOperation;
    try { operation = JSON.parse(event.title.slice(SPAWN_PROTOCOL_TITLE.length)) as typeof operation; }
    catch { return reject(); }
    if (operation.operation === "admission") return handleAdmissionDialog(run, event, operation);
    if (operation.operation === "permission" || operation.operation === "permission_execute" || operation.operation === "permission_recheck") return handlePermissionDialog(run, event, operation);
    const assignment = run.assignments.at(-1);
    if (retired || run.closing || operation.version !== 1 || operation.subagentId !== run.id || operation.assignmentId !== assignment?.id) return reject();
    if (operation.operation === "workspace") {
      if (assignment.outcome !== "pending") return reject();
      const respond = (result: { workspaceId: string } | { error: string }) => run.child?.respond(event.id as string, JSON.stringify({
        version: 1, sender: { kind: "parent", id: run.parentId }, subagentId: run.id, assignmentId: assignment.id, ...result }));
      try {
        if (run.accessMode === "readonly") throw new Error("Workspace entry requires write access from the parent thread");
        if (!run.worktree) attachWorktree(run);
        run.entering = true;
        writeStatus(run);
        publishSpawnStatus();
        respond({ workspaceId: run.worktree!.workspaceId });
      } catch (error) {
        run.entering = false;
        respond({ error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }
    if (operation.operation === "report") {
      if (assignment.outcome !== "pending" || run.permissionRequests.some((request) => request.state === "pending")) return reject();
      const report = operation.report;
      if (!report || (report.outcome !== "completed" && report.outcome !== "blocked")
        || ![report.summary, report.findings, report.verification, report.uncertainty].every((field) => typeof field === "string") || !report.summary.trim()) return reject();
      if (report.verdict !== undefined && (!run.readonlyReviewer || !["pass", "changes_requested"].includes(report.verdict))) return reject();
      recordAssignmentPost(run.id, "parent", report.summary);
      assignment.report = report;
      assignment.outcome = report.outcome;
      assignment.endedAt = new Date().toISOString();
      run.resultText = formatReport(report);
      writeFileSync(run.resultPath, run.resultText, "utf8");
      writeStatus(run);
      run.child?.respond(event.id, JSON.stringify({ version: 1, sender: { kind: "parent", id: run.parentId }, subagentId: run.id, assignmentId: assignment.id, text: "Report recorded." }));
      return true;
    }
    return reject();
  };

  const readSelection = async (child: AssignmentChannel): Promise<{ model?: ModelIdentity; thinking?: string; sessionFile?: string }> => {
    const state = await child.send({ type: "get_state" });
    assertSuccess(state, "get selected subagent model");
    const data = state.data as { model?: ModelIdentity; thinkingLevel?: string; sessionFile?: string } | undefined;
    const model = data?.model;
    return { model: model && typeof model.provider === "string" && typeof model.id === "string" ? { provider: model.provider, id: model.id } : undefined,
      thinking: data?.thinkingLevel, sessionFile: data?.sessionFile };
  };

  /** Selects the next configured model, or throws once every configured model has failed. */
  const useNextModel = async (run: SpawnRun, child: AssignmentChannel, error: Error): Promise<void> => {
    if (!run.fallbackModels.length && !run.modelFailures.length) throw error;
    const failed = run.launch!;
    run.modelFailures.push(`${failed.provider}/${failed.model}: ${error.message}`);
    await run.configuring;
    if (run.launch !== failed) return; // The parent just chose another model.
    while (!run.closing) {
      const next = run.fallbackModels[0];
      if (!next) {
        const failures = run.modelFailures.join("; ");
        throw error instanceof SubagentTerminalError ? new SubagentTerminalError(error.status, failures) : new Error(failures);
      }
      try {
        assertSuccess(await child.send({ operation: "model.set", payload: { provider: next.provider, modelId: next.id } }), "set subagent model");
      } catch (failure) {
        if (run.closing) return; // Stopped, so a manual retry can still use this model.
        run.fallbackModels.shift();
        run.modelFailures.push(`${next.provider}/${next.id}: ${failure instanceof Error ? failure.message : String(failure)}`);
        continue;
      }
      run.fallbackModels.shift();
      // A later manual retry starts from here, not from the failed model.
      run.launch = { ...run.launch!, provider: next.provider, model: next.id };
      run.modelSelection = { ...next, source: "settings" };
      run.progress = `Switched to ${next.provider}/${next.id}`;
      return;
    }
  };

  /** Saved before the reviewer starts, so that merging waits for a pass even if it never does. */
  const requestPrReview = async (run: SpawnRun) => {
    const workspace = run.readonlyReviewer ? workspaceForContext(run.childCwd, run.parentSessionFile) : undefined;
    if (workspace?.kind !== "task" || !workspace.threadBranch?.pr || !sameSessionFile(workspace.sourceSessionFile, run.parentSessionFile)) return;
    const assignmentId = run.assignments.at(-1)!.id;
    await updateWorkspace(workspace.id, (record) => { record.independentReview = { verdict: "pending", runId: run.id, assignmentId }; });
  };

  const startRun = async (run: SpawnRun, params: NonNullable<SpawnRun["launch"]>, retry = false) => {
    if (retired) throw new Error("Cannot launch subagent from a retired runtime");
    run.launch = params;
    if (!ui) throw new Error("Subagents require a ubipi service thread");
    const resourceCwd = runtimeContext && executionCwd(runtimeContext) !== runtimeContext.cwd ? runtimeContext.cwd : undefined;
    const sessionCwd = run.sessionCwd ??= resourceCwd ?? run.childCwd;
    const tools = run.profile?.tools;
    let child: AssignmentChannel;
    try {
      if (!retry) await requestPrReview(run);
      if (run.stopReason) throw new Error(`Subagent aborted before launch: ${run.stopReason}.`);
      if (run.worktree) {
        const record = loadWorkspace(run.worktree.workspaceId);
        if (!record?.retained || isWorkspaceFinalized(record) || record.managedCleanupPending !== run.id) throw new Error("Child workspace is not writable for this revision");
      }
      child = new AssignmentChannel(ui, run.id, run.runtimeId!, event => {
        if (retired || child !== run.child) return;
        if (event.type === "child_exit" || event.type === "extension_error" && event.extensionPath !== "command:spawn-authority") {
          run.error = String(event.error ?? event.message ?? "Subagent disconnected");
          stopRun(run, "process_failure");
        } else if (event.type === "agent_start") {
          // A message woke an idle subagent. Observe that turn like an assignment.
          if (run.execution !== "idle" || !run.resume || run.closing) return;
          run.observing = child.waitForAgentEnd();
          run.execution = "working";
          run.progress = "Working";
          run.armTimeout?.();
          run.resume();
          publishSpawnStatus();
        } else if (event.method === "input") {
          if (!handleSubagentDialog(run, event)) child.respond(String(event.id));
        } else {
          acknowledgeAuthority(run, event);
          cancelSubagentPermission(run, event);
        }
      });
      await child.open({ id: run.id, runtimeId: run.runtimeId, parentRuntimeId, cwd: sessionCwd,
        executionCwd: sessionCwd !== run.childCwd ? run.childCwd : undefined, model: params.model, provider: params.provider,
        accessMode: run.accessMode, workspaceId: run.worktree?.workspaceId ?? "", name: run.slug ?? runLabel(run),
        profile: !!run.agentPromptPath, resume: !!run.childSessionFile,
        tools: tools?.length ? [...new Set([...tools.filter(name => name !== "spawn" && name !== "spawn_control"),
          ...(tools.includes("bash") ? ["bash_control"] : []), ...SUBAGENT_TOOLS])] : undefined });
    } catch (error) {
      run.status = run.stopReason ? "aborted" : "error";
      run.error = `Subagent was not launched: ${error instanceof Error ? error.message : String(error)}`;
      const assignment = run.assignments.at(-1);
      if (assignment?.outcome === "pending") { assignment.outcome = "interrupted"; assignment.endedAt = new Date().toISOString(); }
      run.completedAt = new Date().toISOString();
      try {
        if (run.worktree) await updateWorkspace(run.worktree.workspaceId, (record) => { delete record.managedCleanupPending; });
        writeFileSync(run.resultPath, run.error + "\n", "utf8");
        await prepareWorktreePatch(run);
      } catch (failure) {
        run.cleanupError = failure instanceof Error ? failure.message : String(failure);
      } finally {
        if (run.abortSignal && run.abortListener) run.abortSignal.removeEventListener("abort", run.abortListener);
        run.abortSignal = undefined;
        run.abortListener = undefined;
        run.settled = true;
        run.execution = run.status === "aborted" ? "cancelled" : "failed";
        signalChange(run);
        try {
          writeStatus(run);
          publishSpawnStatus();
        } catch (error) {
          run.cleanupError ??= error instanceof Error ? error.message : String(error);
          throw error;
        } finally { run.resolveFinished(run); }
      }
      return;
    }
    run.child = child;
    run.authorityRevision = undefined;
    // Cancellation can arrive before the child handle exists.
    if (run.stopReason || run.abortSignal?.aborted) stopRun(run, run.stopReason ?? "parent_abort");

    const timeoutMs = Math.max(1, params.timeoutSeconds ?? 1800) * 1000;
    run.armTimeout = () => {
      if (run.timeout) clearTimeout(run.timeout);
      run.timeout = setTimeout(() => stopRun(run, "timeout"), timeoutMs);
    };
    run.armTimeout();

    void (async () => {
      try {
        while (!run.closing) {
          const assignment = run.assignments.at(-1)!;
          let turnEnd = run.observing;
          run.observing = undefined;
          if (!turnEnd) {
            // A newer revision can overtake an in-flight synchronization. Wait
            // for that revision instead of treating a mode race as subagent failure.
            // Configuration can likewise change the expected model meanwhile.
            let launch: NonNullable<SpawnRun["launch"]>;
            do {
              await run.configuring;
              launch = run.launch!;
              await synchronizeAuthority(run);
              if (run.closing) break;
              if (launch.thinking) {
                assertSuccess(await child.send({ operation: "thinking.set", payload: { level: launch.thinking } }), "set subagent thinking level");
                delete launch.thinking;
              }
              const selection = await readSelection(child);
              run.selectedModel = selection.model;
              // Capture before dispatch: stopping a child can close its channel before cleanup.
              if (retry && !sameSessionFile(run.childSessionFile, selection.sessionFile)) throw new Error("Retry opened a different subagent session");
              if (selection.sessionFile) run.childSessionFile = selection.sessionFile;
            } while (!run.closing && (run.authorityRevision !== accessRevision() || run.configuring || launch !== run.launch));
            if (run.closing) break;
            if (!run.selectedModel || run.selectedModel.provider !== launch.provider || run.selectedModel.id !== launch.model) {
              await useNextModel(run, child, new Error(`Subagent model selection mismatch: requested ${launch.provider}/${launch.model}, selected ${run.selectedModel ? `${run.selectedModel.provider}/${run.selectedModel.id}` : "none"}. No assignment was sent.`));
              continue;
            }
            writeStatus(run);
            publishSpawnStatus();
            // A message-started turn may be running; its settlement then
            // also covers this assignment, which joins it between tool calls.
            let task = assignment.prompt;
            const workspace = !retry && run.readonlyReviewer
              ? workspaceForContext(run.childCwd, run.parentSessionFile) : undefined;
            if (workspace?.kind === "task" && (workspace.threadBranch?.pr || getReviewMode() === "required") && sameSessionFile(workspace.sourceSessionFile, run.parentSessionFile)) {
              const capture = await captureWorkspaceReview(workspace.id, assignment.id, run.abortSignal);
              if (run.closing) break;
              if (run.readonlyReviewer) {
                reviewCaptures.set(assignment, capture);
                task += `\n\n## Captured ${capture.pr ? `PR review: ${capture.pr}` : "workspace review"}\nReview the complete change in ${JSON.stringify(capture.root)} between Git commits ${capture.baseline} and ${capture.commit}. Use the pinned commits, not the live worktree.\n`
                  + (capture.ignored.length ? `Also review these selected ignored files (new bytes in ${JSON.stringify(capture.ignoredRoot)}): ${JSON.stringify(capture.ignored.map(({ path }) => path))}.\n` : "")
                  + "After reviewing, set spawn_report verdict to pass only if there are no open Critical or Important findings; otherwise use changes_requested. Report blocked if you could not complete the review.";
              }
            }
            const delivery = retry ? { retry: true } : {
              task,
              prompt: spawnPrompt({ prompt: task, role: run.role, agent: run.profile, accessMode: run.accessMode,
                isolation: run.isolation, lifetime: run.lifetime, briefPath: run.briefPath, agentPromptPath: run.agentPromptPath }),
            };
            retry = false;
            turnEnd = child.waitForAgentEnd();
            await Promise.all([
              child.send({ type: "prompt", message: `/spawn-assignment ${JSON.stringify({ subagentId: run.id, parentId: run.parentId, assignmentId: assignment.id,
                ...delivery,
              })}` }).then((response) => assertSuccess(response, "subagent assignment")), turnEnd,
            ]);
          }
          const terminalEnd = await turnEnd;
          if (run.stopReason) throw new Error(run.stopReason);
          const terminalError = terminalAssistantError(terminalEnd);
          if (terminalError) {
            // Pi's own retries are over. Other aborts are not model failures.
            const modelFailed = terminalError.status === "error" || terminalError.message === NO_MODEL_OUTPUT_ERROR;
            if (!modelFailed || assignment.outcome !== "pending" || run.entering) throw terminalError;
            await useNextModel(run, child, terminalError);
            retry = true;
            continue;
          }
          if (run.entering && assignment.outcome === "pending") {
            run.entering = false;
            run.observing = child.waitForAgentEnd();
            continue;
          }
          // Another turn already started (a message arrived as this one ended).
          if (child.busy) { run.observing = child.waitForAgentEnd(); continue; }
          const finalRun = run.lifetime === "bounded" || !!run.worktree;
          if (assignment.outcome === "pending") {
            const lastAssistant = await child.send({ type: "get_last_assistant_text" });
            assertSuccess(lastAssistant, "get unreported subagent output");
            const text = textFromLastAssistantResponse(lastAssistant) ?? "";
            if (child.busy && !finalRun) { run.observing = child.waitForAgentEnd(); continue; }
            if (finalRun) {
              assignment.outcome = "incomplete";
              assignment.endedAt = new Date().toISOString();
              run.resultText = `Assignment incomplete: turn ended without spawn_report.\n${text}`;
            } else {
              run.resultText = `Subagent is idle and has not reported this assignment yet. Its last reply:\n${text}`;
            }
            writeFileSync(run.resultPath, run.resultText, "utf8");
          }
          const capture = reviewCaptures.get(assignment);
          if (capture && assignment.report) {
            reviewCaptures.delete(assignment);
            const { outcome, verdict } = assignment.report;
            if (outcome === "completed" && verdict) {
              await updateWorkspace(capture.id, (record) => {
                if (run.readonlyReviewer && !run.closing && !run.stopReason) {
                  record.independentReview = { fingerprint: capture.fingerprint, verdict, runId: run.id, assignmentId: assignment.id };
                }
              });
            }
          }
          run.progress = assignment.outcome === "pending" ? "Idle" : `Assignment ${assignment.outcome}`;
          if (finalRun) {
            run.status = assignment.outcome === "completed" ? "completed" : "error";
            if (assignment.outcome !== "completed") run.error = `Assignment ${assignment.outcome}`;
            break;
          }
          // Readonly threads stay live and can receive messages. Writers
          // instead leave this loop and stop their entire managed tree before
          // review. Corrections resume the persisted thread.
          run.execution = "idle";
          if (run.timeout) { clearTimeout(run.timeout); run.timeout = undefined; }
          const next = new Promise<void>((resolve) => { run.resume = resolve; });
          writeStatus(run);
          publishSpawnStatus();
          announceCompletion(run);
          await next;
          run.resume = undefined;
        }
        if (run.stopReason && run.stopReason !== "closed_by_parent") throw new Error(run.stopReason);
        if (run.stopReason === "closed_by_parent") run.status = run.assignments.at(-1)?.outcome === "completed" ? "completed" : "error";
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const assignment = run.assignments.at(-1);
        if (assignment?.outcome === "pending") { assignment.outcome = "interrupted"; assignment.endedAt = new Date().toISOString(); }
        if (run.stopReason) {
          run.status = run.stopReason === "process_failure" ? "error" : "aborted";
          run.error = run.stopReason === "timeout" ? "Subagent timed out."
            : run.stopReason === "process_failure" ? run.error ?? message : `Subagent aborted: ${run.stopReason}.`;
        } else if (error instanceof SubagentTerminalError) {
          run.status = error.status;
          run.error = message;
        } else {
          run.status = "error";
          run.error = message;
        }
        run.resultText = run.error;
        run.progress = compactOneLine(run.error, 160) || run.status;
        writeFileSync(run.resultPath, `${run.error}\n`, "utf8");
      } finally {
        run.execution = "closing";
        if (!retired) publishSpawnStatus();
        for (const [id, wait] of permissionRecords()) {
          if (wait.run !== run) continue;
          wait.cancellation.abort();
          wait.request.state = "cancelled";
          wait.request.resolvedAt = new Date().toISOString();
          permissionWaits.delete(id);
          permissionExecutions.delete(id);
          eventQueue.delete(wait.request.id);
        }
        run.armTimeout = undefined;
        run.observing = undefined;
        run.completedAt = new Date().toISOString();
        if (run.timeout) {
          clearTimeout(run.timeout);
          run.timeout = undefined;
        }
        if (run.abortSignal && run.abortListener) {
          run.abortSignal.removeEventListener("abort", run.abortListener);
        }
        run.abortSignal = undefined;
        run.abortListener = undefined;
        if (run.worktree) {
          try {
            const state = await child.send({ type: "get_state" });
            const data = state.data as { sessionFile?: unknown } | undefined;
            if (typeof data?.sessionFile === "string") {
              const childSessionFile = data.sessionFile;
              run.childSessionFile = childSessionFile;
              await updateWorkspace(run.worktree.workspaceId, (record) => {
                record.targetSessionFile = childSessionFile;
              });
            }
          } catch {
            // A terminated subagent cannot be resumed for corrections without confirmed session identity.
          }
        }
        try {
          // Final patches must include shutdown writes from tracked writers.
          // Unknown escaped processes remain outside the best-effort guarantee.
          try { await child.dispose(); }
          catch (error) { run.cleanupError = error instanceof Error ? error.message : String(error); throw error; }
          run.child = undefined;
          if (run.worktree) await updateWorkspace(run.worktree.workspaceId, (record) => { delete record.managedCleanupPending; });
          await prepareWorktreePatch(run);
        } catch (error) {
          run.cleanupError = error instanceof Error ? error.message : String(error);
          if (run.worktree) {
            run.integrationBlock = { integration: "failed", reason: `managed cleanup/patch failed: ${run.cleanupError}` };
          }
        }
        if (run.worktree && !run.integrationBlock && run.status !== "completed") {
          run.integrationBlock = { integration: "needs_parent", reason: `subagent status is ${run.status}` };
        }
        // dispose was awaited before capture; failed cleanup remains persisted
        // and blocks every later join and shared workspace mutation.
        run.settled = true;
        run.execution = run.cleanupError ? "failed"
          : run.worktree && run.lifetime === "conversational" && !run.stopReason && run.childSessionFile ? "idle"
          : run.status === "completed" || run.stopReason === "closed_by_parent" || (!run.stopReason && run.assignments.at(-1)?.outcome === "blocked")
            ? "closed" : run.status === "aborted" ? "cancelled" : "failed";
        signalChange(run);
        if (run.cleanupError) writeStatus(run);
        // Retired callbacks may finish artifacts but must not overwrite status
        // already restored by a replacement runtime or publish to its UI.
        if (!retired) {
          writeStatus(run);
          publishSpawnStatus();
        }
        run.resolveFinished(run);
        if (!retired) announceCompletion(run);
      }
    })().catch(async (error: unknown) => {
      try { await child.dispose(); }
      catch (cleanup) { run.cleanupError = cleanup instanceof Error ? cleanup.message : String(cleanup); }
      const failure = error instanceof Error ? error : new Error(String(error));
      run.cleanupError ??= failure.message;
      run.settled = true;
      run.execution = "failed";
      signalChange(run);
      try { writeStatus(run); } catch { /* In-memory state still blocks history. */ }
      // A failed status write/send is reported, but must not strand all later
      // joins. Their own writes can retry durable finalization.
      run.resolveFinished(run);
      ui?.notify(`Could not finalize subagent ${run.id}: ${failure.message}`, "error");
    });
  };

  const joinFromCommand = (run: SpawnRun, signal?: AbortSignal) => finalizeJoin([run], signal, "command", (waitedMs) => {
    const text = resultSummary(run);
    emitCommandResult(text, spawnDisplayDetails("join", [outcomeFields(run, waitOutcome(run), text)], waitedMs));
  });

  async function resumeRun(run: SpawnRun, action: "retry" | "followup", assignmentId: string | undefined, message: string | undefined,
    ctx: ExtensionContext, signal?: AbortSignal) {
    const assignment = run.assignments.at(-1)!;
    const restart = run.settled;
    const record = run.worktree && loadWorkspace(run.worktree.workspaceId);
    if (retired || run.accepting || run.cleanupError || assignmentId !== assignment.id
      || (restart && (run.child || !run.childSessionFile || !run.launch))
      || (run.worktree && (!restart || !record?.retained || isWorkspaceFinalized(record) || record.managedCleanupPending))) {
      throw new Error(`${action} requires the current assignment ID, an available session and an unfinalized contribution`);
    }
    if (action === "retry") {
      if (!restart || assignment.outcome !== "interrupted" || run.execution === "closed" || message !== undefined
        || run.stopReason === "session_switch" || run.stopReason === "authority_changed") {
        throw new Error("Retry requires an interrupted assignment after cleanup, without a new message");
      }
      if (run.mode === "background" && backgroundAtCapacity()) throw new Error("Background subagent limit reached; join or stop another subagent before retrying");
      if (run.worktree || run.accessMode !== "readonly") assertCanWrite(run.accessMode, ctx, run);
      consumeEvents(run);
      delegations.delete(assignment);
      assignment.outcome = "pending";
      assignment.endedAt = undefined;
      run.closing = false;
      run.stopReason = undefined;
      run.cancellationRequested = false;
      run.entering = false;
      run.authoritySync = undefined;
      run.progress = "Retrying";
    } else {
      if (run.lifetime !== "conversational" || run.closing || run.stopReason || run.execution !== "idle" || !message?.trim()
        || (!run.worktree && (restart || !run.resume))) throw new Error("Followup requires an idle, unaccepted conversational subagent. Later implementation tasks require a new subagent.");
      if (run.worktree && !allowsWorkspaceWrites()) throw new Error("Corrections require parent edit, auto or full access mode");
      consumeEvents(run);
      run.assignments.push(newAssignment(message));
    }
    run.noticeAttemptId = randomUUID();
    run.execution = "working";
    run.joined = false;
    run.error = undefined;
    run.resultText = undefined;
    run.integrationBlock = undefined;
    if (restart) {
      run.settled = false;
      run.status = "running";
      run.completedAt = undefined;
      run.runtimeId = randomUUID();
      run.finished = new Promise<SpawnRun>((resolve) => { run.resolveFinished = resolve; });
      run.abortSignal = signal;
      run.abortListener = () => stopRun(run, "parent_abort");
      signal?.addEventListener("abort", run.abortListener, { once: true });
      if (signal?.aborted) run.abortListener();
    }
    try {
      if (record) await updateWorkspace(record.id, (record) => { record.managedCleanupPending = run.id; });
      if (action === "followup") await requestPrReview(run);
      writeStatus(run);
      publishSpawnStatus();

      if (restart) await startRun(run, run.launch!, action === "retry");
      else if (!run.closing) { run.armTimeout?.(); run.resume?.(); }
    } catch (error) {
      stopRun(run, "process_failure");
      if (restart && !run.child) {
        run.cleanupError ??= error instanceof Error ? error.message : String(error);
        run.settled = true;
        run.execution = "failed";
        run.resolveFinished(run);
      }
      throw error;
    }
    publishSpawnStatus();
  }

  /** Writing needs parent authority, the single writer slot, and a parent task workspace. */
  const assertCanWrite = (accessMode: AccessMode, ctx: ExtensionContext, self?: SpawnRun, root?: string) => {
    if (accessMode === "full" && getAccessMode() !== "full") {
      throw new Error("full-mode subagents require parent access mode full. Run /ubipi-mode full before delegating unrestricted work.");
    }
    if (!allowsWorkspaceWrites()) {
      throw new Error("Writing or isolated subagents require parent access mode edit, auto or full. Run /ubipi-mode edit before delegating edit work.");
    }
    const writer = [...runs.values()].find(run => run !== self && ownsWriter(run));
    if (writer) throw new Error(`Writer ${writer.id} owns an unresolved contribution. Accept or explicitly discard it before starting another writer. Concurrent writers are unavailable.`);
    if (self && ownsWriter(self)) return;
    const cwd = self?.childCwd ?? root ?? executionCwd(ctx);
    if (!findGitRoot(cwd)) {
      throw new Error("Writing subagents require a Git repository. Use read-only subagents; the parent applies edits directly.");
    }
    // Existing commands may have a writable ancestor (for example /tmp)
    // covering the not-yet-created child tree, despite denying current trees.
    assertRepositoryIdle([...repositoryWriteRoots(cwd), canonicalPath(join(workspaceStorageRoot(), "trees"))]);
    const parentWorkspace = workspaceForContext(cwd, ctx.sessionManager.getSessionFile());
    if (!parentWorkspace) {
      throw new Error("Writing subagents require an active parent task workspace. Call workspace with action=enter first.");
    }
    if (parentWorkspace.kind === "task" && !sameSessionFile(parentWorkspace.sourceSessionFile, ctx.sessionManager.getSessionFile())) {
      throw new Error(`Workspace ${parentWorkspace.id} belongs to another thread; do not spawn writers from a fork of its thread.`);
    }
    if (isWorkspaceFinalized(parentWorkspace)) {
      throw new Error(`Workspace ${parentWorkspace.id} has a finalized contribution and cannot host writing subagents.`);
    }
  };

  /** Change a live subagent in place, or a stopped writer before its next correction. */
  async function configure(run: SpawnRun, params: { model?: string; thinking?: ThinkingLevel; accessMode?: AccessMode }, ctx: ExtensionContext): Promise<string> {
    const { thinking, accessMode } = params;
    if (params.model === undefined && !thinking && !accessMode) throw new Error("configure requires model, thinking or accessMode");
    const child = run.child;
    if (retired || run.closing || run.accepting || run.stopReason || !run.launch
      || (run.settled ? run.execution !== "idle" || !!run.cleanupError : !child)) throw new Error("configure requires a live subagent or an idle unaccepted writer");
    const model = params.model === undefined ? undefined : resolveSubagentModel(ctx, { override: params.model, defaults: {} }).selection;
    if (accessMode && accessMode !== "readonly") {
      if (run.lifetime === "conversational" && accessMode !== "edit") throw new Error("Conversational subagents support readonly or edit access.");
      assertCanWrite(accessMode, ctx, run);
      run.readonlyReviewer = false;
    }
    if (accessMode && accessMode !== run.accessMode) {
      const previous = { accessMode: run.accessMode, protectedRoots: run.protectedRoots };
      // Claim the writer slot before the subagent can use it.
      if (!run.worktree) run.protectedRoots = accessMode === "readonly" ? undefined : repositoryWriteRoots(run.childCwd);
      run.accessMode = accessMode;
      if (!run.settled) {
        try {
          do { await synchronizeAuthority(run); } while (run.authorityRevision !== accessRevision());
        } catch (error) {
          // The subagent stays fenced until a later synchronization succeeds.
          Object.assign(run, previous, { authorityRevision: undefined });
          throw error;
        }
      }
    }
    let effort: string | undefined = thinking;
    if (run.settled) {
      run.launch = { ...run.launch, ...(model && { model: model.id, provider: model.provider }), ...(thinking && { thinking }) };
    } else if (model || thinking) {
      if (model) assertSuccess(await child!.send({ operation: "model.set", payload: { provider: model.provider, modelId: model.id } }), "set subagent model");
      if (model) run.launch = { ...run.launch, model: model.id, provider: model.provider };
      // Setting a model picks a thinking level for it, so an explicit level goes last.
      if (thinking) assertSuccess(await child!.send({ operation: "thinking.set", payload: { level: thinking } }), "set subagent thinking level");
      const selection = await readSelection(child!);
      run.selectedModel = selection.model;
      effort = selection.thinking;
    }
    if (model) {
      run.modelSelection = model;
      run.fallbackModels = []; // The configured order no longer applies.
      if (run.settled) run.selectedModel = undefined;
    }
    return [`Configured ${run.id}${run.settled ? " for its next correction" : ""}.`,
      ...(model ? [`- model: ${model.provider}/${model.id}`] : []),
      ...(effort ? [`- thinking: ${effort}`] : []),
      ...(accessMode ? [`- accessMode: ${accessMode}${accessMode !== "readonly" && !run.worktree ? " (the subagent must call workspace action=enter before editing)" : ""}`] : []),
    ].join("\n");
  }

  registerTeamProtocol(pi);

  for (const operation of ["spawn.join", "spawn.stop"] as const) {
    registerServiceOperation(pi, operation, async ({ id }, ctx) => {
      ui = ctx.ui;
      const run = runs.get(id);
      if (!run || retired) return;
      if (operation === "spawn.join") {
        await joinFromCommand(run, ctx.signal);
      } else {
        const stopRequested = stopRun(run, "stopped_by_parent");
        await run.finished;
        publishSpawnStatus();
        const text = `Stopped ${run.id}: ${run.status}`;
        emitCommandResult(text, spawnDisplayDetails("stop", [stopFields(run, text, stopRequested)]));
      }
      return { changed: true, status: run.status, integration: worktreeInfo(run)?.integration };
    });
  }

  pi.registerCommand("spawn-control", {
    description: "Control spawned subagents: /spawn-control list|status|join|stop <id>",
    handler: async (args, ctx) => {
      ui = ctx.ui;
      const parts = (args || "").trim().split(/\s+/).filter(Boolean);
      const action = parts[0] || "list";
      if (action !== "list" && action !== "status" && action !== "join" && action !== "stop") {
        ui?.notify("Usage: /spawn-control list|status|join|stop <id>", "warning");
        return;
      }
      const id = parts[1];
      try {
        if (action === "list") {
          publishSpawnStatus();
          const allRuns = [...runs.values()];
          emitCommandResult(allRuns.map(formatRunStatus).join("\n\n") || "No spawned subagents in this thread.", spawnDisplayDetails("list", allRuns.map(runDisplayFields)));
          return;
        }
        if (action === "status") {
          const run = getRunById(id);
          emitCommandResult(formatRunStatus(run), spawnDisplayDetails("status", [runDisplayFields(run)]));
          return;
        }
        if (action === "join") {
          const run = getRunById(id);
          await joinFromCommand(run, ctx.signal);
          return;
        }
        if (action === "stop") {
          const run = getRunById(id);
          const stopRequested = stopRun(run, "stopped_by_parent");
          await run.finished;
          publishSpawnStatus();
          const text = `Stopped ${run.id}: ${run.status}${run.error ? ` (${run.error})` : ""}`;
          emitCommandResult(text, spawnDisplayDetails("stop", [stopFields(run, text, stopRequested)]));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ui?.notify(message, "error");
        const run = id ? runs.get(id) : undefined;
        emitCommandResult(`spawn-control ${action} failed: ${message}`, spawnDisplayDetails(action, run ? [runDisplayFields(run)] : []));
      }
    },
  });

  pi.registerTool({
    name: "spawn",
    defaultActive: false,
    label: "Spawn Subagent",
    description: "Spawn a subagent. Assignments default to bounded except isolated edit, which defaults to conversational. Live subagents receive team messages between tool calls. Subagents report each assignment's result once and may message you or request permissions. Foreground/join yield actionable requests without accepting changes. Named profiles and artifacts use existing Pi locations.",
    promptSnippet: "Delegate approved implementation, research, review, or verification to a subagent; inspect and explicitly accept its result.",
    promptGuidelines: [
      "Use the packaged orchestration skill when delegating a task or coordinating an approved project. Keep trivial tasks and discussion in the parent; delegation is not mandatory for every change.",
      "For 'use subagents' or 'orchestrate', choose a lifetime per assignment. For 'use a team', favor conversational where supported. For 'use one-shot subagents', explicitly use bounded. Honor explicit lifetime instructions.",
      "Delegate approved implementation with sufficient context, settled behavior, explicit file ownership, acceptance criteria, and evidence requirements. Keep user decisions and overall scope in the parent.",
      "Give each subagent a concise slug for compact labels and a descriptive title for detail views.",
      "Discover profiles and resolved model identities with spawn_control action=models. Use defaults without asking; obtain user authorization before selecting alternatives unless already authorized for this scope. Never inspect credentials or guess provider IDs. A role's configured models are tried in order, also when one fails during an assignment; other unknown/unavailable selections fail without substitution. Edits to configured defaults apply only to new subagents.",
      "spawn defaults to background. If your response depends on the subagent result, call spawn_control with action=join or join_all before answering.",
      "Prefer researcher for investigation and summarization, reviewer for review, verifier for verification, and worker for self-contained tasks requiring file changes.",
      "Use accessMode=readonly for research, planning, review, and verification. Delegate file changes with accessMode=edit and worktree isolation. One writer owns the slot through input waits, completion and review until acceptance/cleanup or explicit discard resolves it. Parent repository writes and unsandboxed Bash are blocked during ownership; sandboxed read commands remain available. There is no concurrent-writer override.",
      "For implementation tasks in a Git repository, enter the task workspace before spawning any subagents, including read-only researchers.",
      "Writing subagents require an active, non-finalized Git task workspace. They use isolated child worktrees; inspect with spawn_control join/report/diff and explicitly accept to integrate. Outside Git, use read-only subagents and apply edits directly in the parent.",
    ],
    parameters: Type.Object({
      repo: Type.Optional(Type.String({ description: "An open project repository for writing or reviewing a specific task." })),
      prompt: Type.String({ description: "The complete bounded prompt/task for the subagent." }),
      slug: Type.String({ description: "Compact subagent label: 1–4 lowercase words of letters or numbers joined by single hyphens, e.g. backend-review." }),
      title: Type.String({ description: `Descriptive single-line subagent title for detail views, up to ${TITLE_LIMIT} characters.` }),
      agent: Type.Optional(Type.String({ description: "Named bundled, user, or trusted project profile. Discover roles and exact model identities with spawn_control action=models." })),
      role: Type.Optional(Type.String({ description: "Backward-compatible role/instructions label. If it matches a subagent profile and agent is omitted, that profile is loaded." })),
      lifetime: Type.Optional(Type.Union([Type.Literal("bounded"), Type.Literal("conversational")], { description: "Bounded ends after one assignment and is the default except for isolated edit. Conversational supports readonly with no isolation and isolated edit. Isolated edit subagents stop all tracked processes for review and resume that thread only for corrections before acceptance." })),
      mode: Type.Optional(Type.Union([
        Type.Literal("background"),
        Type.Literal("foreground"),
      ], { description: "Execution mode. Defaults to background. Foreground waits until a result, idle subagent or permission request." })),
      accessMode: Type.Optional(Type.Union([
        Type.Literal("readonly"),
        Type.Literal("ask"),
        Type.Literal("edit"),
        Type.Literal("full"),
      ], { description: "Subagent access mode. Defaults to the profile accessMode, otherwise readonly." })),
      isolation: Type.Optional(Type.Union([
        Type.Literal("none"),
        Type.Literal("worktree"),
      ], { description: "Isolation mode. Defaults to worktree for writing access and none for readonly." })),
      model: Type.Optional(Type.String({ description: "User-authorized exact provider/model-id override (or unique exact bare ID). Otherwise: YAML subagents.models role default (one model or an ordered fallback list), profile model, then parent. No fuzzy matching or silent substitution. Change an existing subagent with spawn_control action=configure." })),
      timeoutSeconds: Type.Optional(Type.Number({ description: "Assignment timeout in seconds, including permission waits. Defaults to 1800. Conversational review/idle time does not consume the timeout; each follow-up starts a new deadline." })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (retired) throw new Error("Cannot launch subagent from a retired runtime");
      if (process.env.UBIPI_SERVICE !== "1" || ctx.mode !== "rpc") throw new Error("Subagents require a ubipi service thread");
      if (!validSlug(params.slug)) throw new Error("Invalid spawn slug: use 1–4 lowercase words of letters or numbers joined by single hyphens.");
      const title = typeof params.title === "string" ? cleanTitle(params.title) : "";
      if (!title) throw new Error("Invalid spawn title: provide a non-empty descriptive title.");
      ui = ctx.ui;
      const mode = parseSpawnMode(params.mode);
      if (mode === "background") {
        if (backgroundAtCapacity()) {
          return {
            content: [{ type: "text", text: `The limit of ${MAX_BACKGROUND_RUNS} background subagents has been reached. Use spawn_control list/join/stop before spawning more.` }],
            isError: true,
            details: spawnDisplayDetails("spawn", []),
          };
        }
      }

      const includeProjectAgents = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;
      const profiles = discoverSubagentProfiles(ctx.cwd, includeProjectAgents);
      const subagent = resolveSubagentProfile({ agent: params.agent, role: params.role, profiles });
      const accessMode = (params.accessMode ?? subagent?.accessMode ?? "readonly") as AccessMode;
      if (!ACCESS_MODES.includes(accessMode)) {
        throw new Error(`Invalid accessMode: ${String(params.accessMode)}`);
      }
      const isolation = parseIsolationMode(params.isolation, accessMode);
      const lifetime = params.lifetime ?? (accessMode === "edit" && isolation === "worktree" ? "conversational" : "bounded");
      if (lifetime === "conversational" && !((accessMode === "readonly" && isolation === "none") || (accessMode === "edit" && isolation === "worktree"))) {
        throw new Error("Conversational subagents require readonly/no isolation or edit/worktree isolation.");
      }
      if (accessMode !== "readonly" && isolation !== "worktree") {
        throw new Error("Writing subagents must use worktree isolation");
      }
      const task = params.repo || accessMode !== "readonly" || isolation === "worktree" || subagent?.name === "reviewer" ? projectTask(ctx, params.repo) : undefined;
      if (params.repo && !task) throw new Error("Enter the repository before spawning from it.");
      if (accessMode !== "readonly" || isolation === "worktree") assertCanWrite(accessMode, ctx, undefined, task?.worktreePath);

      const { selection: modelSelection, fallbacks, failures } = resolveSubagentModel(ctx, {
        override: params.model, role: subagent?.name ?? params.role?.trim(), profile: subagent,
        defaults: readExtensionSettings().subagents?.models ?? {},
      });

      const run = createRun({
        prompt: params.prompt,
        slug: params.slug,
        title,
        role: params.role,
        requestedAgent: params.agent,
        profile: subagent,
        modelSelection,
        fallbackModels: fallbacks,
        modelFailures: failures,
        accessMode,
        isolation,
        mode,
        lifetime,
        cwd: task?.worktreePath ?? executionCwd(ctx),
        parentSessionFile: ctx.sessionManager.getSessionFile(),
        signal,
      });

      const noticeAttemptId = run.noticeAttemptId = randomUUID();
      await startRun(run, { model: modelSelection.id, provider: modelSelection.provider, timeoutSeconds: params.timeoutSeconds });

      if (mode === "background") {
        const progress = `${runLabel(run)} ${run.id} started (${accessMode}).`;
        onUpdate?.({ content: [{ type: "text", text: progress }], details: spawnDisplayDetails("spawn", [spawnFields(run, progress)]) });
        const text = formatSpawnStarted(run);
        return { content: [{ type: "text", text }], details: { ...spawnDisplayDetails("spawn", [spawnFields(run, text)]), noticeAttemptId } };
      }

      const progress = `${runLabel(run)} ${run.id} running in foreground (${accessMode}).`;
      onUpdate?.({ content: [{ type: "text", text: progress }], details: spawnDisplayDetails("spawn", [spawnFields(run, progress)]) });
      return finalizeJoin([run], signal, "tool", (waitedMs) => {
        const text = resultSummary(run);
        return { content: [{ type: "text" as const, text }], isError: runHasError(run),
          details: { ...spawnDisplayDetails("spawn", [spawnFields(run, text)], waitedMs), noticeAttemptId } };
      });
    },
  });

  pi.registerTool({
    name: "spawn_control",
    defaultActive: false,
    label: "Control Subagents",
    description: "Discover configured roles and resolved provider/model identities with models. Wait with join/join_all; use list/status/report/diff for inspection, not polling. Join returns when subagents report, go idle without a report, or request permission. A returned permission request requires a response before waiting on that subagent again. Use approve/deny with the live request handle. Approval beyond the parent's current authority requires the existing user approval UI. Answer subagent questions with the team tool. Configure changes a subagent's model, thinking or access without restarting it. Retry continues an interrupted assignment from saved history with id and assignmentId, including bounded subagents. Followup requests corrections from an idle unaccepted conversational edit subagent, or another assignment from a readonly subagent. Close ends the thread; stop cancels but retains writer ownership. Discard disposes a quiescent contribution. Only accept integrates the current explicitly completed, quiescent revision. After acceptance, implementation requires a new subagent and baseline.",
    promptSnippet: "Inspect results and retry interrupted assignments; followup or close conversational subagents; accept changes explicitly.",
    promptGuidelines: [
      "Use models to discover current role defaults, resolved provider/model identities, availability errors, and profile sources without reading credentials. Use configured defaults without asking; alternatives require user authorization for the relevant scope.",
      "Use spawn_control join or join_all before answering if your response depends on background subagent results.",
      "Answer permission requests with approve/deny using the live request handle, and subagent questions with the team tool. Prefer wait=true to continue waiting in the same call unless other subagents or requests need attention. Never poll, infer user consent, or approve from a summary.",
      "Use followup for corrections to an idle unaccepted conversational edit subagent, or further readonly assignments. After acceptance, start a new writer with a fresh workspace. Close ends the thread; stop cancels work but does not release its contribution. Use discard to dispose a quiescent unwanted contribution. accept is the only integration action; inspection never applies a patch.",
      "Use configure to change an existing subagent's model, thinking or access instead of replacing it. A different model needs user authorization. After raising a subagent's access, tell it with followup or team; it enters its own worktree with the workspace tool.",
      "If accept reports integration=needs_parent, inspect the retained patch/worktree before deciding how to resolve it. Acceptance retains existing parent-mode, baseline, cleanup, and conflict safeguards.",
    ],
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("models"),
        Type.Literal("list"),
        Type.Literal("status"),
        Type.Literal("join"),
        Type.Literal("join_all"),
        Type.Literal("stop"),
        Type.Literal("approve"),
        Type.Literal("deny"),
        Type.Literal("retry"),
        Type.Literal("followup"),
        Type.Literal("configure"),
        Type.Literal("close"),
        Type.Literal("report"),
        Type.Literal("diff"),
        Type.Literal("accept"),
        Type.Literal("discard"),
      ], { description: "Lifecycle action to perform." }),
      wait: Type.Optional(Type.Boolean({ description: "After approve, deny, retry or followup, join that subagent until the next request or result. Defaults to false." })),
      request: Type.Optional(Type.String({ minLength: 1, description: "Live permission handle for approve/deny. Do not combine with IDs." })),
      permissionLifetime: Type.Optional(Type.Union([Type.Literal("once"), Type.Literal("assignment")], { description: "Approve only. Default once. Assignment reuses standing parent authority for this subagent/tool and scope: read/write subtree, network scope or exact socket. Never unsandboxed or user allow-once." })),
      assignmentId: Type.Optional(Type.String({ description: "Current assignment for retry/followup/accept/discard or legacy permission address." })),
      requestId: Type.Optional(Type.String({ description: "Legacy permission request ID." })),
      runtimeId: Type.Optional(Type.String({ description: "Legacy permission child runtime ID." })),
      parentRuntimeId: Type.Optional(Type.String({ description: "Legacy permission parent runtime ID." })),
      message: Type.Optional(Type.String({ minLength: 1, description: "Follow-up assignment. Never user consent or permission approval." })),
      model: Type.Optional(Type.String({ description: "Configure only. User-authorized exact provider/model-id, or unique exact bare ID. Takes effect at the subagent's next model request." })),
      thinking: Type.Optional(Type.Union(THINKING_LEVELS.map(level => Type.Literal(level)), { description: "Configure only. Thinking level; clamped to what the model supports." })),
      accessMode: Type.Optional(Type.Union(ACCESS_MODES.map(mode => Type.Literal(mode)), { description: "Configure only. New access limit, still bounded by the parent's mode. Write access claims the single writer slot." })),
      id: Type.Optional(Type.String({ description: "Spawn id for status/join/stop/retry/configure." })),
      ids: Type.Optional(Type.Array(Type.String(), { description: "Optional spawn ids for join_all or stop." })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      ui = ctx.ui;
      const allRuns = Array.from(runs.values());
      if (params.wait !== undefined && !["approve", "deny", "retry", "followup"].includes(params.action)) throw new Error("wait requires approve, deny, retry or followup");
      if (params.permissionLifetime !== undefined && params.action !== "approve") throw new Error("Only approve accepts permissionLifetime");
      if (params.action !== "configure" && (params.model !== undefined || params.thinking !== undefined || params.accessMode !== undefined)) {
        throw new Error("Only configure accepts model, thinking and accessMode");
      }
      if (params.request !== undefined && params.action !== "approve" && params.action !== "deny") throw new Error("Only approve and deny accept a permission handle");
      const joinSubagent = (run: SpawnRun, acknowledgment?: string, decision?: SpawnInteractionDetails & { noticeAttemptId?: string }) =>
        finalizeJoin([run], signal, "tool", (waitedMs) => {
          const text = resultSummary(run);
          return { content: [{ type: "text" as const, text: acknowledgment ? acknowledgment + "\n" + text : text }], isError: runHasError(run),
            details: decision ? { ...decision, waitedMs } : spawnDisplayDetails("join", [outcomeFields(run, waitOutcome(run), text)], waitedMs) };
        }, () => {
          if (run.status === "running") {
            onUpdate?.({ content: [{ type: "text", text: "Waiting for subagent " + run.id + "…" }], details: spawnDisplayDetails("join", [runDisplayFields(run)]) });
          }
        });
      const getRun = (id: string | undefined): SpawnRun => {
        if (!id) {
          throw new Error(`action=${params.action} requires id`);
        }
        const run = runs.get(id);
        if (!run) {
          throw new Error(`Unknown spawn id: ${id}`);
        }
        return run;
      };

      if (params.action === "models") {
        const profiles = discoverSubagentProfiles(ctx.cwd, typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted());
        const defaults = readExtensionSettings().subagents?.models ?? {};
        const roles = [...new Set([...profiles.map(profile => profile.name), ...Object.keys(defaults)])].sort().map(role => {
          const profile = profiles.find(profile => profile.name === role);
          const configuredModels = Object.hasOwn(defaults, role) ? defaults[role] : undefined;
          const description = { role, profile: profile ? { source: profile.source, path: profile.filePath,
            description: profile.description, accessMode: profile.accessMode ?? "readonly", model: profile.model ?? "inherit" } : null,
            configuredModels: configuredModels ?? null };
          try {
            const { selection, fallbacks, failures } = resolveSubagentModel(ctx, { role, profile, defaults });
            return { ...description, resolvedModel: selection, available: true,
              ...(fallbacks.length && { fallbackModels: fallbacks }), ...(failures.length && { skippedModels: failures }) };
          } catch (error) {
            return { ...description, resolvedModel: null, available: false, error: error instanceof Error ? error.message : String(error) };
          }
        });
        const models = { parentModel: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null, roles,
          precedence: ["authorized override", "YAML role default", "profile model", "parent model"], appliesTo: "new subagents only" };
        return { content: [{ type: "text", text: JSON.stringify(models, null, 2) }], details: spawnDisplayDetails("models", []) };
      }

      if (params.action === "list") {
        const text = allRuns.length === 0 ? "No spawned subagents in this thread." : allRuns.map(formatRunStatus).join("\n\n");
        return { content: [{ type: "text", text }], details: spawnDisplayDetails("list", allRuns.map(runDisplayFields)) };
      }

      if (params.action === "status") {
        const run = getRun(params.id);
        return { content: [{ type: "text", text: formatRunStatus(run) }], details: spawnDisplayDetails("status", [runDisplayFields(run)]) };
      }

      if (params.action === "approve" || params.action === "deny") {
        const compact = params.request !== undefined;
        const address = compact ? ["request"] : ["id", "assignmentId", "requestId", "runtimeId", "parentRuntimeId"];
        if (Object.keys(params).some(key => !["action", "wait", "permissionLifetime", ...address].includes(key))) {
          throw new Error("Supply a permission handle or the full legacy address, never both or a modified scope");
        }
        const wait = permissionWaits.get(params.request ?? params.requestId ?? "");
        if (!wait || wait.request.state !== "pending" || wait.deciding || wait.run !== runs.get(wait.request.subagentId)
          || (!compact && (params.id !== wait.request.subagentId || params.assignmentId !== wait.request.assignmentId
            || params.runtimeId !== wait.request.runtimeId || params.parentRuntimeId !== wait.request.parentRuntimeId))) {
          throw new Error("Stale, duplicate, or incorrectly addressed permission decision");
        }
        const run = wait.run;
        permissionCurrent(wait);
        if (params.permissionLifetime === "assignment" && !canDelegate(wait.request)) throw new Error("This permission is single-use only");
        wait.deciding = true;
        const { request } = wait;
        const action = params.action;
        const details = () => {
          const decision = request.decision;
          return spawnDisplayDetails(action, [{
            ...runDisplayFields(run), outcome: decision?.outcome,
            permission: decision && decision.actor !== "subagent" ? {
              tool: request.tool, kind: request.permission.kind, preview: request.preview.text || undefined,
              decidedBy: decision.actor === "user" ? "user" : "parent",
            } : undefined,
          }]);
        };
        try {
          if (params.action === "deny") {
            request.state = "denied";
            request.decision = { actor: "parent", outcome: "denied" };
            permissionWaits.delete(request.id);
            wait.cancellation.abort();
          } else {
            const authorityCwd = request.permission.kind === "unsandboxed" ? request.cwd : executionCwd(ctx);
            const covered = hasPermission(request.permission, authorityCwd);
            const waitForUser = () => {
              run.execution = "waiting_user";
              writeStatus(run);
              publishSpawnStatus();
            };
            const automatic = getAccessMode() === "auto";
            if (!covered && !automatic) waitForUser();
            // Only the existing user picker can add standing authority; auto mode
            // allows single requests. Session grants belong to the parent;
            // children receive a single execution handle.
            wait.authorization = await requestPermission({ ...ctx, cwd: request.cwd,
              signal: AbortSignal.any([runtimeCancellation.signal, wait.cancellation.signal, ...(signal ? [signal] : [])]) },
              request.permission, request.tool, wait.userPreview, () => saveSessionSetting(pi, "access", {
                mode: getAccessMode(), permissions: getSavedGrants(),
              }), request.remember, { authorityCwd, modelPreview: request.preview, onPrompt: automatic ? waitForUser : undefined, provenance: {
                subagentId: run.id, parentId: run.parentId, assignmentId: request.assignmentId, requestId: request.id,
                runtimeId: request.runtimeId, parentRuntimeId, workspaceId: request.workspaceId, directory: request.cwd,
              } });
            if (request.permission.kind === "write") exposeToBash([request.permission.scope]);
            permissionCurrent(wait);
            await wait.authorization.validate();
            permissionCurrent(wait);
            // A session grant advances the parent revision. Acknowledge that
            // revision before releasing its own granting operation, rather
            // than racing its final admission against the authority push.
            await synchronizeAuthority(run);
            permissionCurrent(wait);
            if (run.authorityRevision !== accessRevision()) throw new Error("Subagent authority synchronization changed during approval");
            request.state = "approved";
            request.decision = { actor: covered || wait.authorization.automatic ? "parent" : "user", outcome: "approved" };
            if (params.permissionLifetime === "assignment" && wait.authorization.coveredRevision === accessRevision()) {
              request.decision.lifetime = "assignment";
            }
          }
        } catch (error) {
          const denied = permissionWasDenied(error);
          request.state = denied ? "denied" : "cancelled";
          request.resolvedAt = new Date().toISOString();
          request.decision ??= { actor: denied && !permissionWasAutomatic(error) ? "user" : "parent", outcome: denied ? "denied" : "cancelled", reason: String(error) };
          permissionWaits.delete(request.id);
          if (!run.closing) permissionResponse(wait, false);
          // Match Pi's error result text while retaining the permission decision snapshot.
          return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true, details: details() };
        }
        recordDecision(wait);
        const lifetime = request.decision?.lifetime ?? "once";
        if (lifetime === "assignment") {
          const assignment = run.assignments.at(-1)!;
          const grants = delegations.get(assignment) ?? [];
          grants.push({ source: request, revision: wait.authorization!.coveredRevision!, authorityCwd: executionCwd(ctx) });
          delegations.set(assignment, grants);
        }
        const summary = "Permission " + request.id + ": " + request.state + (request.state === "approved" ? " (" + lifetime + ")" : "") + ".";
        if (params.wait) return joinSubagent(run, summary, details());
        return { content: [{ type: "text", text: summary }], details: details() };
      }

      if (params.action === "configure") {
        const run = getRun(params.id);
        const change = configure(run, params, ctx);
        // The run loop waits for this before it checks the model or assigns work.
        run.configuring = change.then(() => undefined, () => undefined);
        try {
          const text = await change;
          return { content: [{ type: "text", text }], details: spawnDisplayDetails("configure", [runDisplayFields(run)]) };
        } finally {
          run.configuring = undefined;
          writeStatus(run);
          publishSpawnStatus();
        }
      }

      if (params.action === "retry" || params.action === "followup" || params.action === "accept" || params.action === "report"
        || params.action === "diff" || params.action === "close" || params.action === "discard") {
        const run = getRun(params.id);
        const assignment = run.assignments.at(-1)!;
        if (params.action === "retry" || params.action === "followup") {
          const action = params.action;
          await resumeRun(run, action, params.assignmentId, params.message, ctx, signal);
          const { noticeAttemptId } = run;
          if (action === "followup") recordAssignmentPost("parent", run.id, params.message!);
          if (params.wait) return joinSubagent(run, action === "retry" ? "Retry requested." : "Followup sent.",
            { ...spawnDisplayDetails(action, [runDisplayFields(run)]), noticeAttemptId });
          const text = formatSpawnStarted(run);
          return { content: [{ type: "text", text }],
            details: { ...spawnDisplayDetails(action, [outcomeFields(run, waitOutcome(run), text, run.cleanupError ?? run.error)]), noticeAttemptId } };
        }
        if (params.action === "close") {
          if (!run.settled && run.execution !== "idle") throw new Error("Close requires an idle subagent; use stop to cancel active work");
          stopRun(run, "closed_by_parent");
          await run.finished;
          if (!run.cleanupError) { run.closing = true; run.execution = "closed"; writeStatus(run); }
        }
        if (params.action === "discard") {
          await discardContribution(run, params.assignmentId);
        }
        if (params.action === "accept") {
          if (params.assignmentId !== assignment.id || run.accepting) throw new Error("accept requires the current assignment ID and no acceptance in progress");
          run.accepting = true;
          try {
            await applyWorktreeChanges(run, signal);
            const record = run.worktree ? loadWorkspace(run.worktree.workspaceId) : undefined;
            if (record && isWorkspaceFinalized(record)) { run.closing = true; run.execution = "closed"; }
            writeStatus(run);
          } finally { run.accepting = false; }
        }
        if (params.action === "diff") {
          const patch = run.settled && !run.cleanupError ? worktreeInfo(run)?.patchPath : undefined;
          return { content: [{ type: "text", text: patch && existsSync(patch) ? truncateText(readFileSync(patch, "utf8"), 24000) : "No prepared recovery patch. Inspection does not snapshot or integrate live subagents." }], details: spawnDisplayDetails("diff", [runDisplayFields(run)]) };
        }
        const summary = resultSummary(run);
        consumeEvents(run);
        publishSpawnStatus();
        const action = params.action;
        let fields: SpawnInteractionRun = runDisplayFields(run);
        if (action === "accept") {
          const integration = worktreeInfo(run)?.integration ?? "not_applicable";
          const accepted = integration === "applied" || integration === "none" || integration === "not_applicable";
          fields = { ...outcomeFields(run, accepted ? "accepted" : "failed", summary), integration };
        } else if (action === "close") {
          fields = outcomeFields(run, run.cleanupError ? "failed" : "closed", summary);
        } else if (action === "discard") {
          fields.outcome = "discarded";
        }
        return { content: [{ type: "text", text: summary }], details: spawnDisplayDetails(action, [fields]) };
      }

      if (params.action === "stop") {
        const selected = params.ids?.length ? params.ids.map((id: string) => getRun(id)) : [getRun(params.id)];
        const stops = selected.map((run) => ({ run, stopRequested: stopRun(run, "stopped_by_parent") }));
        await Promise.all(selected.map((run) => run.finished));
        const text = selected.map((run) => `Stopped ${run.id}: ${run.status}${run.error ? ` (${run.error})` : ""}`).join("\n");
        return { content: [{ type: "text", text }], details: spawnDisplayDetails("stop", stops.map(({ run, stopRequested }) => stopFields(run, text, stopRequested))) };
      }

      if (params.action === "join") return joinSubagent(getRun(params.id));

      if (params.action === "join_all") {
        const selected = params.ids?.length
          ? params.ids.map((id: string) => getRun(id))
          : allRuns.filter((run) => run.status === "running" || !run.joined);
        if (selected.length === 0) {
          return { content: [{ type: "text", text: "No spawned subagents to join." }], details: spawnDisplayDetails("join_all", [], 0) };
        }
        return finalizeJoin(selected, signal, "tool", (waitedMs) => {
          const summaries = selected.map((run) => ({ run, text: resultSummary(run) }));
          return {
            content: [{ type: "text" as const, text: summaries.map(({ run, text }) => `## ${run.id}\n\n${text}`).join("\n\n---\n\n") }],
            isError: selected.some(runHasError),
            details: spawnDisplayDetails("join_all", summaries.map(({ run, text }) => outcomeFields(run, waitOutcome(run), text)), waitedMs),
          };
        }, () => onUpdate?.({ content: [{ type: "text", text: `Waiting for ${selected.length} subagent(s)…` }],
          details: spawnDisplayDetails("join_all", selected.map(runDisplayFields)) }));
      }

      return { content: [{ type: "text", text: `Unknown action: ${String(params.action)}` }], isError: true, details: undefined };
    },
  });
}
