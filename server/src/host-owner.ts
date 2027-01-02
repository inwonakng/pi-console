import { HISTORY_COMMAND, HISTORY_STATUS, HistoryRead, savedHistoryPreview, type HistoryIdentity, type HistoryKind, type HistoryData } from "./thread-history.js";
import { lstat } from "node:fs/promises";
import { SubagentThread, subagentLaunch } from "./subagent-thread.js";
import { COORDINATOR_DENIAL, PROJECT_MESSAGE, PROJECT_PENDING, TEAM_DELIVER_COMMAND, TEAM_DELIVERY_RESULT, SUBAGENT_REQUEST, recordTeamPost, teamBoardPath, validTeamMessage, type ProjectPost, type TeamDelivery, type ThreadSettings } from "../../pi/extensions/shared/team.mjs";
import { EventEmitter } from "node:events";
import { DESKTOP_NOTIFICATION_STATUS, validDesktopNotification, type DesktopNotification } from "../../pi/extensions/shared/desktop-notification.mjs";
import { hostname, tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { WorkspaceReviews, type ReviewMutation } from "./workspace-reviews.js";
import { repositoryContext } from "./project-repositories.js";
import { fingerprint, readRecentTeamPosts, readResource, completeFiles, completeDirectory, type ResourceContext } from "./resource-reads.js";
import { projectEdit, validMemoryName, validProjectId } from "./project-definition.js";
import { checkHostName, checkRequest, checkTarget, checkTexts, denialReason, projectRequestTarget, type ProjectRequestResponse, type ProjectThreadStop, type ProjectThreadStopResult } from "./project-thread-requests.js";
import { stopWorktrees } from "./project-thread-worktrees.js";
import { ProjectStore, type Project, type ProjectSummary } from "./project-store.js";
import { projectRunContext, publishingThread, threadToolSelection, type ProjectThreadToolSelection } from "./project-context.js";
import { ProjectThreadBranches, type ThreadBranch } from "./project-thread-branches.js";
import { REOPEN_MS, ProjectThreadHost, Undeliverable, type ProjectReply } from "./project-thread-host.js";
import { ProjectDatabase } from "./project-database.js";
import { ProjectThreadStore } from "./project-thread-store.js";
import type { SummaryRequest } from "./project-thread-summaries.js";
import { HubStore } from "./hub-store.js";
import { ProjectHub, type HubProjectFields, type ProjectThread, type StartRequest, type ProjectThreadDetails } from "./project-hub.js";
import { hostCommand, hostFingerprint, hostOrganization, type HostReceipt, type InitialSettings } from "./host-commands.js";
import { inspectEpoch, SIDE_AGENT_LABEL } from "../../pi/scripts/managed-process.mjs";
import { LINUX_SESSION_NETWORK_LABEL } from "../../pi/scripts/linux-session-network.mjs";
import { createHash, randomUUID } from "node:crypto";
import { withSavedThreadHelper, type SavedPreview, type SavedThreadRequest } from "./saved-threads.js";
import { isAbsolute, join } from "node:path";
import type { RpcCommand, RpcExtensionUIResponse, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { PiCommandError, PiProcess, type PiExit, type PiProcessOptions } from "./pi-process.js";
import type { InteractionSnapshot, PendingInteraction } from "./pi-interactions.js";
import { dialogRequest, object, type PiEvent } from "./pi-records.js";
import { PiConversation, assistantText, messageKey, type ConversationChange, type ConversationSnapshot, type ConversationRevisions, type ConversationSections, type FrontendEffect, type FrontendHistory } from "./pi-conversation.js";
import { appendReportText, reportText } from "./project-thread-store.js";
import { ThreadSubscription } from "./thread-subscription.js";
import { CommandError, ThreadControl, commandFingerprint, threadCommand, type CommandReceipt, type Controller,
  type ControlGrant, serverRestarted, type ThreadCommand, validPromptText } from "./thread-commands.js";
import { managementCommand, managementFingerprint, type ManagementCommand } from "./thread-management.js";
import { ThreadCatalog, type CatalogThread, type CatalogSummary } from "./thread-catalog.js";
import { QueueReservations, editableItem, STARTUP_OPERATIONS, validStartupSettings, type StartupSetting, type StartupSettings, type ProjectThreadStartup, type AcceptedQueueItem, type AcceptedQueueSnapshot } from "./thread-queue.js";
import { RENAME_COMMAND, RENAME_RESULT, renameResult, type RenameResult } from "./thread-rename.js";
import { prepareHostResources, type HostResources } from "./host-resources.js";
import { readHostOptions, type HostOptions } from "./host-options.js";
import { HelperUnresolved, runHelper } from "./unsaved-helper.js";
import { isNative, nativeCommand, readCommand, validRead, type NativeOperation } from "./thread-operations.js";
import { isBundled, BASH_TRANSITION_COMMAND, type BashTransitionPayload, BUNDLED_SOURCES, OPERATION_RESULT, operationCommand, operationResult, type BundledOperation, type OperationResult } from "./thread-bundled.js";
import { bashOperation } from "./thread-bash.js";
import { requireNetwork } from "./network.js";
import { forcedRestart } from "./service-paths.js";
import { executePeerBash } from "./peer-bash.js";
import { threadFailure, logThreadFailure, type ThreadFailure } from "./thread-diagnostics.js";

type TrustStatus = { state: "pending" | "ready" | "restart" | "error"; cwd: string; sessionFile: string; error?: string };
type WorkspaceStatus = { cwd: string; sessionFile: string; transitionPending: boolean; transitionError?: string; [key: string]: unknown };
type BundledFlight = {
  threadProcess: PiProcess; revision: number; runtimeId: string; invocationId: string; operation: BundledOperation["operation"];
  message: string; dispatched: boolean; requestId?: string; result?: OperationResult; resultRevision?: number; recipient?: Controller;
  bashJobId?: string; cancelWaitId?: string; cancelled?: boolean;
};
type RuntimeCommands = Extract<RpcResponse, { command: "get_commands"; success: true }>["data"]["commands"];
type HistoryFlight = {
  threadProcess: PiProcess; revision: number; read: HistoryRead; message: string; requestId?: string;
  version?: number; terminalCurrent?: boolean; data?: HistoryData; error?: CommandError;
};
type InterruptFlight = { runtimeId: string; message: string; requestId?: string; result?: OperationResult; team?: { claim: () => TeamDelivery; claimed: boolean } };
type TeamRuntime = { threadProcess: PiProcess; revision: number; check: () => void };
type RenameFlight = {
  threadProcess: PiProcess; revision: number; runtimeId: string; invocationId: string;
  message: string; dispatched: boolean; requestId?: string; result?: RenameResult;
};
type ThreadActivity = {
  status: "Starting" | "Stopping" | "Stopped" | "Error" | "Waiting" | "Compacting" | "Retrying" | "Working" | "Busy" | "Done" | "Idle";
  /** Short label of the thread operation that makes the thread Busy. */
  busyLabel?: string;
  completionSeq: number;
  runningCommands: number;
  unresolvedCommands: number;
  turnOutcome?: ConversationSnapshot["execution"]["outcome"];
  teamMessageable?: boolean;
  subagentRuns: {
    runId: string; status: string; execution?: string; writerOwned: boolean; readyForReview: boolean; quiescent: boolean;
    slug?: string; title?: string; agent?: string; role?: string; accessMode?: string; selectedModel?: { provider: string; id: string }; progress?: string;
    assignment?: { id: string; outcome?: string };
    pendingRequests: { id: string; assignmentId: string; kind: "permission"; tool?: string }[];
    integration?: string; integrationReason?: string; error?: string; cleanupError?: string; hasPatch: boolean;
  }[];
};
export type OwnedThreadState = ThreadActivity & {
  parentThreadId?: string;
  threadId: string;
  serviceEpoch: string;
  runtimeRevision: number;
  phase: "initializing" | "ready" | "stopping" | "stopped" | "failed";
  provisional: boolean;
  handoffId?: string;
  trust?: TrustStatus;
  workspace?: WorkspaceStatus;
  piState?: RpcSessionState;
  interactions: InteractionSnapshot;
  controller?: Controller;
  error?: string;
  /** The chosen model could not be applied. Cleared by the next model change or prompt. */
  settingsError?: string;
  lastFailure?: ThreadFailure;
  exit?: PiExit;
  startupTimings?: { validationMs: number; processMs: number; historyMs: number;
    rpcReadyMs: number; commandDiscoveryMs: number; historyCapabilityMs: number; trustMs: number; workspaceMs: number };
};
export type SnapshotCursor = { threadId: string; serviceEpoch: string; runtimeRevision: number; conversationRevisions: ConversationRevisions; historyDelta?: true };
export type OwnedThreadSnapshot = OwnedThreadState & { sequence: number; preview?: FrontendHistory; conversation: ConversationSnapshot; conversationRevisions: ConversationRevisions; commands: CommandReceipt[]; acceptedQueue: AcceptedQueueSnapshot };
export type OwnedThreadPatch = Omit<OwnedThreadSnapshot, "conversation"> & { conversationSections: ConversationSections };
export type OwnedThreadSummary = Pick<OwnedThreadState, "phase" | "runtimeRevision" | "controller" | keyof ThreadActivity> & {
  sequence: number;
  piState?: Pick<RpcSessionState, "isStreaming" | "isCompacting" | "pendingMessageCount">;
  pendingInteractions: number;
  accessMode?: string; integrationMode?: string; reviewMode?: string; cwd: string; project?: string; editing?: string[];
  model?: { provider: string; id: string }; thinkingLevel?: string;
};
export type HostSummaries = {
  /** `branches`: what a project's thread published. `place`: see ProjectStore.place. */
  threads: (Omit<CatalogSummary, "archived"> & { archived?: true; live?: OwnedThreadSummary; branches?: ThreadBranch[]; place?: { repo?: string }; scheduled?: boolean })[];
  /** Hub only. */
  projects?: (ProjectSummary & HubProjectFields & { coordinatorThreadId?: string })[];
  hostId: string;
  serviceEpoch: string;
};
/** `origin` is set for a thread its project's coordinator started, so each receiver can apply its own default. */
export type OriginNotification = DesktopNotification & { hostId: string; serviceEpoch: string; threadId: string; origin?: "coordinator" };
export type EffectOffer = {
  id: string; policy: "recipient_bound"; source: "owned_pi_stream";
  recipient: { attachmentId: string; grantId: string };
  runtimeId: string; cwd: string; data: FrontendEffect;
};
export type OwnedThreadUpdate = {
  threadId: string;
  serviceEpoch: string;
  runtimeRevision: number;
  sequence: number;
  owner?: OwnedThreadState;
  closeFrontend?: { attachmentId: string; commandId: string };
  conversation?: Exclude<ConversationChange, { type: "history" | "event" | "pi_state" }>
    | { type: "event"; event: { type: Extract<ConversationChange, { type: "event" }>["event"]["type"] } };
  effect?: EffectOffer;
  command?: CommandReceipt;
  acceptedQueue?: AcceptedQueueSnapshot;
};
export type HostOwnerOptions = {
  root?: string;
  binary: string;
  appRoot: string;
  environment?: NodeJS.ProcessEnv;
  systemdUnit?: string;
  provider?: string;
  model?: string;
  /** Only the network service brokers remote Bash for its ordinary threads. */
  remoteBash?: boolean;
};

const HOST_OPTIONS_TTL_MS = 60_000;
// Each thread starts its own Pi process.
const REOPEN_AT_ONCE = 4;
const REOPEN_WAIT_MS = 30_000;
/** Longer than the helper's own limit for its model call. */
const SUMMARY_MS = 3 * 60 * 1000;
const MAX_HOST_OPTIONS = 32;
type CachedHostOptions = { options: HostOptions; expiresAt: number };

/** Private host composition, not a daemon or an authenticated application API. */
export class HostOwner {
  readonly notifications = new EventEmitter<{ notification: [OriginNotification] }>();
  private readonly threads = new Map<string, OwnedThread>();
  private closing = false;
  private readonly openedAt = performance.now();
  private hostAdmission: Promise<void> = Promise.resolve();
  private hostAdmitting = 0;
  private draining = false;
  private readonly hostOptionsCache = new Map<string | undefined, CachedHostOptions>();
  private readonly hostOptionsFlights = new Map<string | undefined, Promise<CachedHostOptions>>();
  private readonly savedMutations = new Set<string>();
  private helperUnresolved?: Error;
  private workspaceCleanup?: Promise<void>;
  private workspaceCleanupRunning = false;
  private description?: { controller: AbortController; task: Promise<unknown> };
  private readonly peerBashLifetime = new AbortController();
  private readonly peerBashRuns = new Set<ReturnType<typeof executePeerBash>>();
  readonly projectThreads: ProjectThreadHost;
  private readonly branches: ProjectThreadBranches;
  private hub?: ProjectHub;
  private transferring = false;
  /** Set after a start as hub until it is known that no other host took over meanwhile. No coordinator starts before that. */
  private unconfirmed?: { done: Promise<void>; resolve: () => void };
  get hubData() { return { catalog: this.catalog, projects: this.projects, database: this.projectDatabase }; }

  /** Resolves once no exchange with a host is running. The caller must always call finishTransfer(), unless it is unknown
   * which hub is active. */
  async freezeHub(): Promise<void> {
    if (!this.mergeHubActive || this.hostAdmitting || this.runningCoordinators().length) {
      throw new CommandError("thread_busy", "Stop the coordinators and let their queued messages finish before moving the hub");
    }
    this.transferring = true;
    this.hub!.close();
    await this.hub!.idle();
  }

  async installMerge(install: () => Promise<void>): Promise<void> {
    const hub = this.hub;
    const resume = !!hub || this.transferring;
    if (hub) {
      this.transferring = true;
      hub.close();
      await hub.idle();
      this.hub = undefined;
    }
    // Leave the hub paused if durable installation has not finished; the next retry resumes it.
    await install();
    if (resume) {
      this.transferring = false;
      if (this.shutdownStarted) return;
      if (this.projectHub) this.startHub();
      else await this.promote(); // It was held back since the start.
    }
  }

  get mergeHubActive(): boolean { return !!this.hub && !this.transferring && !this.shutdownStarted; }
  get mergeHubConfirmed(): boolean { return !this.unconfirmed; }
  runningCoordinators(): string[] {
    return this.catalog.listSummaries().flatMap(row => row.role && (this.lookup(row.id) || this.catalog.get(row.id).acceptedQueue?.length) ? [row.projectId!] : []);
  }

  confirmHub(): void {
    this.unconfirmed?.resolve();
    this.unconfirmed = undefined;
    this.hub?.wake();
  }

  /** Not in the admission lane, which would keep the hub from stepping down. */
  private async hubConfirmed(): Promise<void> {
    if (!this.unconfirmed) return;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CommandError("thread_busy",
      "Still checking whether another host became the hub. Try again in a moment")), 15000); });
    try { await Promise.race([this.unconfirmed.done, late]); } finally { clearTimeout(timer); }
  }

  finishTransfer(committed: boolean): void {
    this.hub = undefined;
    if (committed) this.projects.disableHub();
    else this.startHub();
    this.transferring = false;
  }

  private constructor(private readonly catalog: ThreadCatalog, private readonly options: HostOwnerOptions & { environment: NodeJS.ProcessEnv }, private readonly resources: HostResources,
    private readonly projects: ProjectStore, private readonly projectDatabase: ProjectDatabase) {
    this.branches = new ProjectThreadBranches(join(catalog.root, "workspaces"));
    this.projectThreads = new ProjectThreadHost(new ProjectThreadStore(projectDatabase), projects, catalog, { hostId: catalog.hostId, lookup: (id) => this.lookup(id),
      resume: (id) => this.resume(id), admit: (run) => this.admitThread(run), stop: (scope, validate, interrupt) => this.stopProjectThread(scope, validate, interrupt),
      putAway: (id) => this.putAwayCheck(id), summarize: (request, signal) => this.summarizeThread(request, signal) });
    void catalog.whenFailed.then((error) => {
      for (const thread of this.threads.values()) thread.storageFailed(error);
    });
  }

  static async open(options: HostOwnerOptions): Promise<HostOwner> {
    if (!isAbsolute(options.binary) || !isAbsolute(options.appRoot)) throw new Error("Service launch paths must be absolute");
    if (options.provider && !options.model) throw new Error("Selecting a Pi provider also requires a model");
    const resources = await prepareHostResources(options);
    const pinned = { ...options, root: resources.root, binary: resources.binary, appRoot: resources.appRoot, environment: { ...resources.environment } };
    const catalog = await ThreadCatalog.open(pinned);
    try {
      pinned.environment.UBIPI_PROCESS_REGISTRY = catalog.processRegistry;
      pinned.environment.UBIPI_OWNER_EPOCH = catalog.epoch;
      return new HostOwner(catalog, pinned, resources, new ProjectStore(catalog.root), await ProjectDatabase.open(catalog.root));
    } catch (error) { await catalog.close(); throw error; }
  }

  get shutdownStarted(): boolean { return this.closing; }

  async runPeerBash(command: string, timeout: number, signal: AbortSignal): ReturnType<typeof executePeerBash> {
    this.assertOpen();
    this.assertAdmission();
    this.catalog.assertExecutionAllowed();
    const task = executePeerBash(command, timeout, AbortSignal.any([signal, this.peerBashLifetime.signal]), this.options.environment);
    this.peerBashRuns.add(task);
    try { return await task; }
    finally { this.peerBashRuns.delete(task); }
  }

  private async closePeerBash(): Promise<void> {
    this.peerBashLifetime.abort();
    await Promise.allSettled(this.peerBashRuns);
    // Catalog close refuses to release ownership if managed cleanup is unproven.
  }
  get hostId(): string { return this.catalog.hostId; }
  get serviceEpoch(): string { return this.catalog.epoch; }
  list(): (CatalogThread & { live?: OwnedThreadSummary })[] {
    // Old catalog JSON can still contain a group. Keep it on disk but off the wire.
    return this.catalog.list().map(({ group: _, threadBoard: _board, ...record }: CatalogThread & { group?: unknown }) => {
      const live = this.lookup(record.id)?.summary();
      return { ...record, ...this.place(record, live), ...(live ? { live } : {}) };
    });
  }

  private place({ role, cwd }: Pick<CatalogThread, "role" | "cwd">, live?: OwnedThreadSummary): { place?: { repo?: string } } {
    const place = role ? undefined : this.projects.place(live?.project ?? cwd);
    return place ? { place } : {};
  }

  /** Owner-local display projection only; never subscribes to subagents or other hosts. */
  summaries(): HostSummaries {
    const records = this.catalog.listSummaries().filter(row => !row.role || this.projectHub && this.projects.exists(row.projectId!));
    const projects = this.projects.hub ? this.projects.summaries().map((project) => {
      const coordinator = records.find((record) => record.role === "coordinator" && record.projectId === project.id);
      return { ...project, ...(coordinator ? { coordinatorThreadId: coordinator.id } : {}), ...this.hub?.projectFields(project.id) };
    }) : undefined;
    const published = this.branches.read(), scheduled = this.catalog.schedules.threads();
    return { threads: records.map(({ archived, ...record }) => {
      const thread = this.lookup(record.id);
      const branches = record.projectId ? published.get(record.id) : undefined;
      const live = thread?.summary();
      return { ...record, name: thread?.name || record.name, ...(archived === true ? { archived: true as const } : {}), ...(branches ? { branches } : {}), ...this.place(record, live),
        ...(record.projectId && !record.role ? { scheduled: scheduled.has(record.id) } : {}), ...(live ? { live } : {}) };
    }), ...(projects ? { projects } : {}), hostId: this.hostId, serviceEpoch: this.serviceEpoch };
  }

  get projectHub(): boolean { return this.projects.hub; }
  forwardProjectProposal?: (input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  refreshProjects(): Promise<void> { return this.projects.refresh(); }

  async checkoutProject(projectId: unknown, repo: unknown): Promise<{ path: string }> {
    this.assertOpen();
    if (!validProjectId(projectId) || typeof repo !== "string") throw new CommandError("invalid_command", "Invalid project or repository");
    return { path: await this.projects.directory(projectId, repo) };
  }

  /** A new directory for one thread that the user starts in a project. */
  async projectWorkspace(projectId: unknown): Promise<{ path: string }> {
    this.assertOpen();
    if (!validProjectId(projectId)) throw new CommandError("invalid_command", "Invalid project ID");
    return { path: await this.projects.workspace(projectId) };
  }

  /** The calling thread's own checkout of a project repository, named by its remote or a unique end of it. */
  private async threadRepository(caller: OwnedThread, name: unknown): Promise<{ path: string }> {
    const { threadId, projectId, name: threadName, repos, repoNames } = await this.projectThread(caller);
    if (typeof name !== "string" || !name.trim()) throw new CommandError("invalid_command", "Name one of the project's repositories");
    const plain = (remote: string) => remote.replace(/\/+$/, "").replace(/\.git$/, "").replaceAll(":", "/").toLowerCase();
    const wanted = plain(name.trim());
    const alias = name.trim().toLowerCase();
    const matches = repos.includes(name) ? [name] : Object.hasOwn(repoNames, alias) ? [repoNames[alias]] : repos.filter((repo) => `/${plain(repo)}`.endsWith(`/${wanted}`));
    if (matches.length !== 1) {
      throw new CommandError("resource_unavailable", `${matches.length ? "Several repositories match" : "No project repository matches"} ${JSON.stringify(name)}. Use one of: ${repos.join(", ") || "(the project has none)"}`);
    }
    const remote = matches[0]!;
    // A handoff continues the work, so it continues in the checkout of the session before it.
    const previous: string[] = [];
    for (let id = this.catalog.getMetadata(threadId).previousSession; id;) {
      const thread: CatalogThread | undefined = this.catalog.find(id);
      if (thread?.projectId !== projectId) break;
      previous.push(id);
      id = thread.previousSession;
    }
    return { path: await this.projects.directory(projectId, remote, threadId, undefined, threadName, previous) };
  }

  async projectStorage(projectId: unknown): Promise<{ bytes: number }> {
    this.assertOpen();
    if (!validProjectId(projectId)) throw new CommandError("invalid_command", "Invalid project ID");
    return { bytes: await this.projects.repositories.storage(projectId) };
  }

  async readProject(projectId: unknown, memory: unknown): Promise<Project | { projectId: string; name: string; content: string }> {
    if (!validProjectId(projectId) || memory !== undefined && !validMemoryName(memory)) throw new CommandError("invalid_command", "Invalid project or memory name");
    this.assertOpen();
    return memory === undefined ? this.projects.read(projectId) : this.projects.readMemory(projectId, memory);
  }

  async editProject(input: Record<string, unknown>, admission: () => void): Promise<Project> {
    if (this.transferring) throw new Error("Hub transfer in progress");
    const edit = projectEdit(input);
    this.assertOpen();
    this.hostAdmitting++;
    try {
      const project = await this.projects.edit(edit, () => { this.assertOpen(); admission(); });
      this.hub?.changed();
      return project;
    } finally { this.hostAdmitting--; }
  }

  /** Hub endpoint for the Pi proposal tool and its authenticated member-host relay. */
  async projectProposal({ projectId, action, change, revision, save }: Record<string, unknown>, admission: () => void): Promise<unknown> {
    const check = () => {
      this.assertOpen();
      if (!this.projectHub || this.transferring || this.unconfirmed) throw new CommandError("resource_unavailable", "Project proposals require the active hub");
      admission();
    };
    check();
    if (!validProjectId(projectId) || (action !== "instructions" && action !== "update")
      || (save !== undefined && save !== true) || (save && change === undefined)) {
      throw new CommandError("invalid_command", "Invalid project proposal");
    }
    if (change === undefined) return this.projects.previewEdit(projectId, action);
    let fields: Record<string, unknown>;
    if (action === "instructions") fields = { instructions: change };
    else {
      if (!object(change) || !Object.keys(change).length || ["action", "projectId", "expectedRevision"].some(key => Object.hasOwn(change, key))) {
        throw new CommandError("invalid_command", "Specify only the project settings to change");
      }
      fields = change;
    }
    const input = { ...fields, action, projectId, expectedRevision: revision };
    if (save) {
      const { revision: next } = await this.editProject(input, check);
      return { revision: next };
    }
    const edit = projectEdit(input);
    if (edit.action !== "instructions" && edit.action !== "update") throw new Error("Invalid project proposal action");
    return this.projects.previewEdit(projectId, action, edit);
  }

  private scheduleTimer?: NodeJS.Timeout;
  private readonly waking = new Set<string>();

  private startHub(): void {
    this.hub = new ProjectHub(new HubStore(this.projectDatabase), this.projects, this.catalog, { hostId: this.hostId, projectThreads: this.projectThreads,
        lookup: (id) => this.lookup(id), openCoordinator: (id) => this.openCoordinator(id, () => undefined), summaries: () => this.summaries(),
        confirmed: () => !this.unconfirmed });
    this.hub.open();
  }

  async promote(): Promise<void> {
    await this.projects.enableHub();
    // Also after a crash in Leave, and at the first start of a former member.
    const inactive = new Set(this.projects.inactive);
    if (inactive.size) await this.catalog.leaveProjects((id) => inactive.has(id));
    this.startHub();
  }

  /** `unconfirmed`: another host may have taken over; confirmHub() follows. `installing`: the hub waits for installMerge(). */
  async openProjects(hub: boolean, unconfirmed: boolean, installing: boolean): Promise<void> {
    if (hub && unconfirmed) {
      let resolve!: () => void;
      const done = new Promise<void>((settle) => { resolve = settle; });
      this.unconfirmed = { done, resolve };
    }
    this.projectThreads.open();
    if (installing) this.transferring = true;
    else if (hub) await this.promote();
    this.scheduleTimer ??= setInterval(() => {
      if (this.draining || this.closing) return;
      for (const id of this.catalog.schedules.due()) {
        if (this.waking.has(id)) continue;
        // A coordinator's schedules run on the hub only. Rows left on a former hub, or with an inactive copy, wait.
        const record = this.catalog.find(id);
        if (record?.role && (!this.projectHub || this.transferring || this.unconfirmed || this.projects.inactive.includes(record.projectId!))) continue;
        this.waking.add(id);
        // Admit opening a subagent alongside other host operations. Never hold the lane for a check or dialog.
        void this.wakeThread(id).catch(error => {
          if (!this.closing && !this.draining) console.error("Schedule delivery failed", id, error);
        }).finally(() => this.waking.delete(id));
      }
    }, 1000);
  }

  /** Reopen the threads that were live when the last service stopped. They come back idle: nothing is prompted or replayed.
   * Resolves without waiting for coordinators, which must wait until no other host can be the hub. */
  async reopenThreads(): Promise<void> {
    const records = this.catalog.list().filter((record) => this.reopens(record));
    await this.reopenEach(records.filter(({ role }) => !role));
    const coordinators = records.filter(({ role }) => role);
    if (!coordinators.length || !this.projectHub) return;
    void (async () => {
      await this.unconfirmed?.done;
      if (this.projectHub && !this.transferring) await this.reopenEach(coordinators);
    })();
  }

  private reopens(record: CatalogThread): boolean {
    return !!record.reopenOnStart && record.stopReason === "service_shutdown" && !record.archived && !record.deleted
      && !record.parentThreadId && !record.check && !record.provisional;
  }

  private async reopenEach(records: CatalogThread[]): Promise<void> {
    await Promise.all(Array.from({ length: REOPEN_AT_ONCE }, async () => {
      for (let record; !this.draining && !this.closing && (record = records.shift());) {
        const { id, projectId } = record;
        try {
          const thread = await this.admitThread(async () => {
            if (projectId && this.projects.hub) await this.projects.requireActive(projectId);
            // Someone may have opened, stopped or archived it meanwhile.
            return this.reopens(this.catalog.getMetadata(id)) ? this.resume(id) : undefined;
          });
          const deadline = performance.now() + REOPEN_WAIT_MS;
          while (thread?.summary().phase === "initializing" && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
        } catch (error) {
          if (!this.closing && !this.draining) console.error("Could not reopen thread", id, error);
        }
      }
    }));
  }

  private async wakeThread(id: string): Promise<void> {
    const thread = await this.admitThread(async () => {
      const record = this.catalog.getMetadata(id);
      if (record.archived || record.deleted || record.parentThreadId || record.check || record.stopReason === "user") {
        this.catalog.schedules.pauseThread(id, record.deleted);
        return;
      }
      if (!this.lookup(id) && record.stopReason === "error" && record.lastFailure?.phase === "initializing") {
        this.catalog.schedules.pauseThread(id, false, "Could not start thread; check process diagnostics");
        return;
      }
      if (record.projectId && this.projects.hub) await this.projects.requireActive(record.projectId);
      return this.lookup(id) ?? this.resume(id);
    });
    if (thread && !this.draining && !this.closing) await thread.wakeSchedule();
  }

  /** Stop the hub's connections. The threads on this host continue. */
  closeHub(): void { this.hub?.close(); }

  private requireHub(): ProjectHub {
    if (!this.hub || this.transferring) throw new CommandError("unsupported_command", "Threads are managed on the hub");
    this.assertOpen();
    return this.hub;
  }

  /** For clients: cancel a start no host has accepted, or dismiss a failed one. */
  cancelThreadStart(input: unknown): void { this.requireHub().cancel(input, true); }

  // For a coordinator's tools. The project is always the calling thread's own. `requestId` names one
  // call, so repeating it with the same arguments does nothing more.

  async projectBoard(projectId: unknown, messages: boolean) {
    if (!validProjectId(projectId)) throw new CommandError("invalid_command", "Invalid project ID");
    await this.projects.read(projectId);
    return this.requireHub().boardView(projectId, messages);
  }

  async startThread(callerId: string, requestId: string, request: StartRequest): Promise<{ threadId: string; hostId: string; hostAlias: string }> {
    return this.requireHub().start(this.coordinatorProject(callerId), requestUuid(callerId, "start", requestId), request);
  }

  async messageThread(callerId: string, requestId: string, request: { threadId: string; text: string }): Promise<{ messageId: string }> {
    return this.requireHub().message(this.coordinatorProject(callerId), requestUuid(callerId, "message", requestId), request);
  }

  listThreads(callerId: string): ProjectThread[] { return this.requireHub().list(this.coordinatorProject(callerId)); }

  async readThread(callerId: string, threadId: string): Promise<ProjectThreadDetails> { return this.requireHub().read(this.coordinatorProject(callerId), threadId); }

  cancelThread(callerId: string, threadId: string): void { this.requireHub().cancel({ projectId: this.coordinatorProject(callerId), threadId }, false); }

  /** From a thread's own extensions. The caller is the thread that owns the process, never a field of the request. */
  async projectRequest(caller: OwnedThread, { call, requestId, params }: Record<string, unknown>): Promise<unknown> {
    if (this.threads.get(caller.id) !== caller || !object(params)) throw new Error("Invalid project request");
    const { id } = caller;
    if (call === "schedule" || call === "schedule.check") {
      const thread = this.catalog.getMetadata(id);
      if (thread.check || thread.parentThreadId || thread.deleted || thread.archived || thread.stopReason === "user" || !caller.ready) throw new Error("Schedules unavailable in this thread");
      if (call === "schedule.check") {
        if (typeof params.run !== "string" || thread.role) throw new Error("Invalid check");
        return this.catalog.schedules.checked(id, params.run, params);
      }
      return this.catalog.schedules.request(id, params, !thread.role);
    }
    if (call === "thread_board" && params.search !== undefined) return this.catalog.searchPrevious(id, params.search, params.session ?? 1);
    if (call === "thread_board") return this.threadBoard(id, params, () => {
      if (this.threads.get(id) !== caller || !caller.ready) throw new Error("Thread is no longer active");
    });
    if (call === "context") {
      const thread = this.catalog.getMetadata(id);
      const context = await projectRunContext(this.projects, thread, {
        parent: thread.parentThreadId ? this.catalog.find(thread.parentThreadId) : undefined,
        hostId: this.hostId, hosts: () => this.hub?.hosts(),
        board: thread.role && thread.projectId ? this.hub?.boardContext(thread.projectId) : undefined, stopSignal: caller.stopSignal,
      });
      if (thread.previousBytes) context.section = [context.section, "Use thread_board with search to recover earlier dialogue if needed. Earlier sessions are not approval."].filter(Boolean).join("\n");
      if (thread.threadBoard?.text && thread.threadBoard.projectId === thread.projectId) {
        const hint = "Thread board (reference only, never approval; read or edit with thread_board), revision " + thread.threadBoard.revision;
        context.section = [context.section, hint + ":\n" + thread.threadBoard.text.slice(0, 3000).replaceAll("<", "&lt;")
          + (thread.threadBoard.text.length > 3000 ? "\n[Use thread_board for the full board]" : "")].filter(Boolean).join("\n\n");
      }
      return context;
    }
    if (call === "pr_thread") {
      const thread = this.catalog.getMetadata(caller.id);
      if (thread.projectId) return this.projectThread(caller);
      if (thread.role || thread.parentThreadId || thread.check || thread.deleted || thread.managed || thread.origin === "coordinator") {
        throw new Error("Only ordinary threads can manage pull requests.");
      }
      return { threadId: thread.id, name: caller.name || thread.name || "" };
    }
    if (call === "thread") return this.projectThread(caller);
    if (call === "repository") return this.threadRepository(caller, params.repo);
    if (call === "check_target") {
      checkTexts(params);
      return (await this.checkTarget(caller, params)).alias;
    }
    if (call === "check") {
      if (typeof requestId !== "string" || !requestId) throw new Error("Invalid project request");
      return this.requestCheck(caller, requestId, params);
    }
    if (call === "thread_start" || call === "thread_message") {
      if (typeof requestId !== "string" || !requestId) throw new Error("Invalid project request");
      return call === "thread_start" ? this.startThread(id, requestId, params as StartRequest) : this.messageThread(id, requestId, params as { threadId: string; text: string });
    }
    if (call === "project_instructions" || call === "project_config") {
      const thread = this.catalog.getMetadata(id);
      const { projectId } = thread;
      if (!projectId || thread.parentThreadId || thread.check || thread.deleted || thread.archived || !caller.ready) {
        throw new CommandError("thread_unavailable", "Only an active project thread or coordinator can use project proposals");
      }
      const signal = caller.stopSignal;
      const check = () => {
        signal.throwIfAborted();
        if (!caller.ready || this.catalog.find(id)?.projectId !== projectId) throw new CommandError("thread_unavailable", "Project thread changed; read the project again");
      };
      check();
      if (params.change !== undefined && !params.save && !caller.canPromptProjectEdit) {
        throw new CommandError("thread_unavailable", "Open this conversation in Neovim or web to approve project changes");
      }
      const input = { projectId, action: call === "project_config" ? "update" : "instructions", change: params.change, revision: params.revision, save: params.save };
      if (this.projectHub) return this.projectProposal(input, check);
      if (!this.forwardProjectProposal) throw new CommandError("resource_unavailable", "Project proposals require a connection to the hub");
      return this.forwardProjectProposal(input, signal);
    }
    const projectId = this.coordinatorProject(id);
    switch (call) {
      case "thread_list": return this.listThreads(id);
      case "thread_read": return this.readThread(id, String(params.threadId));
      case "thread_request": return this.requireHub().inspectPending(projectId, projectRequestTarget(params));
      case "thread_request.read": {
        const { name, host, kind, request } = await this.requireHub().preparePending(projectId, projectRequestTarget(params));
        return { name, host, kind, request };
      }
      case "thread_request.deny": {
        const { reason, ...target } = params;
        const deny = denialReason(reason), pending = await this.requireHub().preparePending(projectId, projectRequestTarget(target));
        if (pending.kind !== "permission") throw new CommandError("permission_denied", "Only the user can answer this request; escalate it");
        return pending.deny(deny);
      }
      case "thread_request.begin": {
        const hub = this.requireHub(), revision = caller.currentRuntimeRevision;
        const target = await hub.preparePending(projectId, projectRequestTarget(params));
        const check = () => {
          if (!caller.ready || this.threads.get(id) !== caller || this.coordinatorProject(id) !== projectId) {
            throw new CommandError("thread_unavailable", "The coordinator is no longer active in this project");
          }
        };
        check();
        return { name: target.name, host: target.host, kind: target.kind, request: target.request,
          escalation: caller.beginProjectEscalation(revision, check, target.read, target.respond) };
      }
      case "thread_request.alive": return caller.projectEscalationAlive(params.escalation);
      case "thread_request.finish": return caller.finishProjectEscalation(params.escalation);
      case "thread_stop": return this.requireHub().stop(projectId, params);
      case "thread_configure": return this.requireHub().configure(projectId, params);
      case "thread_cancel": return this.cancelThread(id, String(params.threadId));
      case "project_merge":
        if (params.action !== "status" && caller.summary().accessMode === "readonly") {
          throw new CommandError("permission_denied", "Readonly coordinators can only inspect delivery status");
        }
        return this.requireHub().merge(projectId, params, caller.stopSignal, () => caller.summary());
      case "project_board": return this.requireHub().boardRequest(projectId, params);
      case "project_memory": return this.projectMemory(projectId, params);
      default: throw new Error("Unknown project request");
    }
  }

  private async projectMemory(projectId: string, { action, name, content }: Record<string, unknown>): Promise<string> {
    if (typeof name !== "string") throw new CommandError("invalid_command", "Name the memory");
    if (action === "read") return (await this.projects.readMemory(projectId, name)).content;
    if (action === "write") {
      if (typeof content !== "string") throw new CommandError("invalid_command", "Writing a memory needs its content");
      await this.projects.writeMemory(projectId, name, content);
    } else if (action === "delete") await this.projects.deleteMemory(projectId, name);
    else throw new CommandError("invalid_command", "Unknown memory action");
    this.hub?.changed();
    return action === "write" ? `Saved memory ${name}.` : `Deleted memory ${name}.`;
  }

  private projectThread(caller: OwnedThread): ReturnType<typeof publishingThread> {
    return publishingThread(this.projects, this.catalog.getMetadata(caller.id), caller.name);
  }

  /** The host a check would run on. Resolved here: the name can mean another host once the hub collects the request. */
  private async checkTarget(caller: OwnedThread, { repo, host }: Record<string, unknown>): Promise<{ hostId: string; alias: string }> {
    if (typeof repo !== "string") throw new CommandError("invalid_command", "Name a project repository");
    const check = { repo, host: checkHostName(host) };
    const { projectId } = await this.projectThread(caller);
    const { repos } = await this.projects.requireActive(projectId);
    if (this.hub) return this.hub.checkHost(repos, check, this.hostId);
    const { members } = requireNetwork(this.catalog.root).registry;
    return checkTarget(repos, check, this.hostId, (wanted) => {
      const member = members.find(({ hostId, alias }) => hostId === wanted || alias === wanted);
      if (!member || member.enabled === false) throw new CommandError("resource_unavailable", `The host ${JSON.stringify(wanted)} is ${member ? "disabled in Hosts" : "not a member of the network"}`);
      return member;
    });
  }

  /** Store a thread's request for a check, for the hub to collect. */
  private async requestCheck(caller: OwnedThread, requestId: string, params: Record<string, unknown>): Promise<void> {
    const { threadId, projectId, name } = await this.projectThread(caller);
    const check = checkRequest({ ...params, name: name.trim().slice(0, 200) || "Unnamed thread" });
    check.host = (await this.checkTarget(caller, check)).hostId;
    this.projectThreads.requestCheck({ id: requestUuid(caller.id, "check", requestId), projectId, threadId, time: new Date().toISOString(), check });
    this.hub?.changed();
  }

  threadTools(id: string): Promise<ProjectThreadToolSelection | undefined> {
    return threadToolSelection(this.projects, this.catalog.getMetadata(id));
  }

  private async stopProjectThread({ threadId, force }: ProjectThreadStop, validate: () => string[], interrupt: () => { interrupted: string[]; warnings: string[] }): Promise<ProjectThreadStopResult> {
    const { result, finished } = await this.admitThread(async () => {
      const live = this.lookup(threadId);
      let schedules: string[] = [];
      const check = (): string[] => {
        this.assertOpen();
        const projectWork = validate();
        const candidate = this.threads.get(threadId);
        if (candidate?.viewed || [...this.threads.values()].some((thread) => thread.parentThreadId === threadId && thread.viewed)) {
          throw new CommandError("thread_busy", "The thread or one of its subagents is open or was recently viewed");
        }
        // Clients that had it open before a service restart may still be reconnecting.
        if (performance.now() - this.openedAt < REOPEN_MS) {
          throw new CommandError("thread_busy", "This host's service started less than a minute ago, so it does not know yet who has the thread open; retry in a minute");
        }
        if (this.lookup(threadId) !== live || live?.lifecycleInProgress) {
          throw new CommandError("thread_busy", "The thread lifecycle is already changing; inspect it and retry");
        }
        schedules = this.catalog.schedules.pending(threadId);
        return [...live?.projectStopReasons() ?? [], ...projectWork, ...schedules,
          ...this.catalog.queue(threadId).some((item) => item.status !== "failed") ? ["accepted user prompts"] : []];
      };
      const requireForce = (reasons: string[]) => {
        if (reasons.length && force !== true) throw new CommandError("thread_busy", `Cannot stop: ${reasons.join("; ")}. Use force: true to interrupt or leave this work in place.`);
      };
      requireForce(check());
      const revision = live?.projectStopRevision;
      const threadIds = new Set([threadId, ...this.catalog.listSummaries().filter((row) => row.parentThreadId === threadId).map((row) => row.id)]);
      const worktrees = await stopWorktrees(this.catalog.root, this.catalog.get(threadId).cwd, threadIds);
      let interrupted: string[] = [];
      let workspaceWarning = worktrees.risk;
      await this.catalog.stopProjectThread(threadId, !!live, () => {
        interrupted = check();
        if (live?.projectStopRevision !== revision) workspaceWarning ??= "thread activity changed during the worktree check; inspect unpublished work before relying on it";
        requireForce([...interrupted, ...(workspaceWarning ? [workspaceWarning] : [])]);
      });
      // Request process shutdown even if recording interrupted deliveries fails after the durable stop intent.
      const finished = live?.stop(true).catch((error: unknown) => asError(error));
      const warnings = [workspaceWarning,
        worktrees.cleanup || workspaceWarning ? "No worktree was discarded by this stop. Normal workspace retention cleanup still applies; publish anything you need to keep." : undefined,
        schedules.length ? "Its schedules are now paused and stay paused when the thread is resumed. Message the thread to resume them." : undefined]
        .filter((warning): warning is string => warning !== undefined);
      try {
        const work = interrupt();
        interrupted.push(...work.interrupted);
        warnings.push(...work.warnings);
      } catch {
        warnings.push("Could not record interrupted project requests; check the thread for deferred reports or retries.");
      }
      const result: ProjectThreadStopResult = { threadId, status: "stopped", interrupted, warnings };
      return { result, finished };
    });
    const error = await finished;
    if (error) throw new CommandError("resource_conflict", `Couldn't confirm that thread stopped: ${error.message}. Worktrees were not discarded.`);
    return result;
  }

  /** Stop a finished check, remove its worktree and archive it. False while someone has it open or it is busy. Its edits stay
   * in the workspace's recovery patch. */
  private putAwayCheck(id: string): Promise<boolean> {
    return this.admitThread(async () => {
      const live = this.lookup(id);
      if (live?.viewed || live?.stopBlockReason()) return false;
      // The worktree cannot be removed while another thread is starting or switching workspaces, which can wait for the user.
      for (const thread of this.threads.values()) {
        if (thread !== live && !thread.finished && (thread.summary().phase !== "ready" || thread.workspaceTransitionPending)) return false;
      }
      await live?.stop();
      this.savedMutations.add(id);
      try {
        await this.withSavedHelper(async (request) => {
          const { helperVersion } = await this.savedPreview(id, request);
          const result = await request({ action: "discard", threadId: id, expectedVersion: helperVersion });
          if (!result.success) throw new Error(result.error);
        });
        await this.catalog.archiveCheck(id);
      } finally { this.savedMutations.delete(id); }
      return true;
    });
  }

  private coordinatorProject(callerId: string): string {
    const caller = this.catalog.find(callerId);
    if (!caller || caller.deleted || caller.role !== "coordinator" || !caller.projectId) throw new CommandError("thread_unavailable", "Only a project's coordinator manages its threads");
    return caller.projectId;
  }

  /** A thread's history holds a project message: a report for a coordinator, or a request for a thread. */
  projectMessageHeld(thread: OwnedThread, messageId: string, stopped: boolean): void {
    if (thread.role === "coordinator") this.hub?.held(messageId);
    else this.projectThreads.held(thread.id, messageId, stopped);
  }

  projectPendingHeld(id: string): void { this.hub?.pendingHeld(id); }

  threadReady(): void { this.projectThreads.wake(); this.hub?.wake(); }

  /** Lookup and creation share the host admission lane, so concurrent callers get one thread. */
  async openCoordinator(projectId: unknown, admission: () => void): Promise<{ threadId: string }> {
    await this.hubConfirmed();
    if (!validProjectId(projectId)) throw new CommandError("invalid_command", "Invalid project ID");
    if (!this.projects.hub || this.transferring) throw new CommandError("unsupported_command", "Coordinators run on the hub");
    this.assertOpen();
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      await this.projects.requireActive(projectId);
      const check = () => { this.assertOpen(); admission(); };
      check();
      this.catalog.assertExecutionAllowed();
      const directory = await this.projects.coordinatorDirectory(projectId); // The thread cannot start without it.
      // With a name, Pi asks no model for a title.
      const record = this.catalog.coordinator(projectId)
        ?? await this.catalog.create(directory, undefined, check, { projectId, role: "coordinator", name: "Coordinator" });
      if (record.archived) await this.catalog.unarchiveCoordinator(record.id, check);
      return { threadId: this.resume(record.id).id };
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  private admitThread<T>(run: () => Promise<T>): Promise<T> {
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(() => {
      this.assertOpen();
      this.catalog.assertExecutionAllowed();
      return run();
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  /** Other hosts may not have the project yet, so only the hub can refuse an unknown one. */
  private async checkProject(projectId: string | null | undefined): Promise<void> {
    if (projectId && this.projects.hub) await this.projects.requireActive(projectId);
  }

  /** Outside the admission lane, which a slow model must not hold. Shutdown stops it through `threads.close()`. */
  private async summarizeThread(request: SummaryRequest, signal: AbortSignal): Promise<unknown> {
    const run = (cwd?: string) => {
      this.assertOpen();
      this.catalog.assertExecutionAllowed();
      return runHelper(this.resources, this.options.environment, { name: "thread-report", argument: JSON.stringify({ ...request, check: cwd === undefined }), deadlineMs: SUMMARY_MS,
        cwd, ignoreProject: cwd === undefined, sessionFile: request.file, signal, assertExecutionAllowed: () => this.catalog.assertExecutionAllowed() });
    };
    // Pi installs missing project packages before any extension could prevent it, and its offline mode is visible to the
    // project's extensions. So the first start checks from outside the project, and the second one has the thread's environment.
    const checked = await run();
    return object(checked) && checked.status === "ready" && typeof checked.cwd === "string" ? run(checked.cwd) : checked;
  }

  threadBoard(id: string, params: Record<string, unknown>, admission: () => void) {
    this.assertOpen();
    return this.catalog.threadBoard(id, params, () => { this.assertOpen(); admission(); });
  }

  organize(input: unknown, admission: () => void): Promise<void> {
    const command = hostOrganization(input);
    if (command.serviceEpoch !== this.serviceEpoch) throw serverRestarted();
    this.assertOpen();
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      if (command.action === "project" || command.action === "manage" && command.managed) await this.checkProject(command.projectId);
      await this.catalog.organize(command, () => {
        this.assertOpen();
        admission();
        if (command.action === "manage" && command.managed && this.lookup(command.threadId)?.summary().accessMode === "full") {
          throw new CommandError("permission_denied", "Switch out of full access before assigning work");
        }
      }, () => this.projectThreads.assertCanMove(command.threadId));
      if (command.action === "manage") this.projectThreads.managementChanged(command.threadId, command.managed, command.instructions);
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  async describeRepo(path: unknown, url: unknown): Promise<{ description: string }> {
    this.assertOpen();
    this.assertAdmission();
    if (this.description) throw new CommandError("thread_busy", "Already generating a repository description");
    const controller = new AbortController();
    const task = this.draftDescription(path, url, controller.signal);
    this.description = { controller, task };
    try { return await task; }
    finally { this.description = undefined; }
  }

  private async draftDescription(path: unknown, url: unknown, signal: AbortSignal): Promise<{ description: string }> {
    const check = () => { this.assertOpen(); this.catalog.assertExecutionAllowed(); signal.throwIfAborted(); };
    const page = await completeDirectory({ path, origin: true }, check);
    if (!page.origin || page.origin !== url) throw new CommandError("invalid_command", "Choose a checkout with this repository's origin");
    const context = await repositoryContext(page.path, signal);
    check();
    const description = await runHelper(this.resources, this.options.environment, { name: "repo-description", argument: JSON.stringify(context),
      provider: this.options.provider, model: this.options.model, deadlineMs: 75_000, ignoreProject: true, signal, assertExecutionAllowed: check });
    if (typeof description !== "string" || !description.trim() || description.length > 512 || /[\p{Cc}\p{Cs}]/u.test(description)) {
      throw new CommandError("resource_unavailable", "The title model could not draft a description. Enter one manually or try again.");
    }
    return { description };
  }

  async directories(query: Record<string, unknown>, check: () => void): Promise<unknown> {
    this.assertOpen();
    return completeDirectory(query, () => { this.assertOpen(); check(); });
  }

  async completeForHost(cwd: unknown, input: unknown, check: () => void): Promise<unknown> {
    this.assertOpen();
    check();
    if (typeof cwd !== "string" || !isAbsolute(cwd) || Buffer.byteLength(cwd) > 4096
      || /[\u0000-\u001f\u007f]/.test(cwd) || cwd.split(/[\\/]/).includes("..")) {
      throw new CommandError("invalid_command", "Host file completion requires an absolute selected directory");
    }
    return completeFiles({ cwd, workspaceRoot: cwd, check: () => { this.assertOpen(); check(); } }, input);
  }

  /** Cache display metadata only; thread startup still initializes and checks trust normally. */
  async optionsForHost(cwd: unknown, check: () => void, refresh: unknown = false): Promise<HostOptions & { cacheTtlMs: number }> {
    if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd) || Buffer.byteLength(cwd) > 4096
      || /[\u0000-\u001f\u007f]/.test(cwd))) throw new CommandError("invalid_command", "Invalid host options directory");
    if (typeof refresh !== "boolean") throw new CommandError("invalid_command", "Invalid host options refresh");
    this.assertOpen(); check();
    this.catalog.assertExecutionAllowed();
    const key = cwd as string | undefined;
    const cached = this.hostOptionsCache.get(key);
    this.hostOptionsCache.delete(key);
    if (!refresh && cached && cached.expiresAt > performance.now()) {
      this.hostOptionsCache.set(key, cached); // Least-recently-used entries are evicted first.
      return { ...cached.options, cacheTtlMs: Math.max(0, Math.floor(cached.expiresAt - performance.now())) };
    }
    this.assertAdmission();
    this.hostAdmitting++;
    try {
      let task = this.hostOptionsFlights.get(key);
      if (!task) {
        task = this.hostAdmission.then(async () => {
          this.assertOpen();
          this.catalog.assertExecutionAllowed();
          try {
            // Discovery belongs to the owner, not the first reader's connection.
            const options = await readHostOptions(this.resources, this.options.environment,
              { cwd: key, provider: this.options.provider, model: this.options.model },
              () => { this.assertOpen(); this.catalog.assertExecutionAllowed(); });
            this.assertOpen();
            this.catalog.assertExecutionAllowed();
            const entry = { options, expiresAt: performance.now() + HOST_OPTIONS_TTL_MS };
            this.hostOptionsCache.set(key, entry);
            while (this.hostOptionsCache.size > MAX_HOST_OPTIONS) {
              this.hostOptionsCache.delete(this.hostOptionsCache.keys().next().value);
            }
            return entry;
          } catch (error) {
            if (error instanceof HelperUnresolved) {
              this.helperUnresolved = error;
              for (const thread of this.threads.values()) thread.storageFailed(error);
            }
            throw error;
          }
        }).finally(() => { this.hostOptionsFlights.delete(key); });
        this.hostOptionsFlights.set(key, task);
        this.hostAdmission = task.then(() => undefined, () => undefined);
      }
      // A refresh joins discovery already running for this directory, but never reuses a cached result.
      const entry = await task;
      this.assertOpen(); check();
      this.catalog.assertExecutionAllowed();
      return { ...entry.options, cacheTtlMs: Math.max(0, Math.floor(entry.expiresAt - performance.now())) };
    } finally { this.hostAdmitting--; }
  }

  /** Lookup never starts a process or repeats trust/workspace initialization. */
  lookup(id: string): OwnedThread | undefined {
    const thread = this.threads.get(id);
    return thread && (!thread.finished || thread.parentThreadId) ? thread : undefined;
  }

  /** Attach saved subagents without launching Pi or reviving assignment authority. */
  attachmentTarget(id: string): OwnedThread | undefined {
    const live = this.lookup(id);
    if (live) return live;
    const record = this.catalog.get(id);
    if (!record.parentThreadId || record.deleted || record.ownerEpoch) return;
    const parent = this.catalog.getMetadata(record.parentThreadId);
    if (parent.deleted || parent.archived) return;
    const saved = new OwnedThread(this.catalog, record, this.options, 0);
    this.threads.set(id, saved);
    return saved;
  }

  private savedRecord(id: string): CatalogThread {
    const record = this.catalog.get(id);
    if (record.parentThreadId) throw new CommandError("thread_unavailable", "Manage the parent thread instead");
    if (record.deleted) throw new CommandError("thread_unavailable", "Thread was deleted; receipts and workspace recovery data remain available");
    if (record.ownerEpoch || this.threads.get(id) && !this.threads.get(id)!.finished) {
      throw new CommandError("thread_busy", "Open threads are protected. Use current control to explicitly stop the thread before archiving/deleting it.");
    }
    return record;
  }

  private async withSavedHelper<T>(run: (request: SavedThreadRequest) => Promise<T>): Promise<T> {
    this.catalog.assertExecutionAllowed();
    try {
      return await withSavedThreadHelper(this.catalog.root, { binary: this.options.binary, appRoot: this.options.appRoot,
        sessionDirectory: join(this.catalog.root, "sessions"), workspaceRoot: join(this.catalog.root, "workspaces"),
        environment: this.options.environment, assertExecutionAllowed: () => this.catalog.assertExecutionAllowed() }, run);
    } catch (error) {
      if (error instanceof HelperUnresolved) {
        this.helperUnresolved = error;
        for (const thread of this.threads.values()) thread.storageFailed(error);
      }
      throw error;
    }
  }

  private async savedPreview(id: string, request: SavedThreadRequest): Promise<SavedPreview & { helperVersion: string; archived: boolean }> {
    const record = this.savedRecord(id);
    const result = await request({ action: "preview", threadId: id });
    if (!result.success) throw new CommandError("resource_conflict", result.error);
    if (!("version" in result)) throw new Error("Missing saved thread preview");
    return this.validateSavedPreview(record, result);
  }

  /** What archiving or deleting a thread leaves on a remote. */
  private remoteBranches(id: string): ThreadBranch[] { return (this.branches.read().get(id) ?? []).filter(({ deleted }) => !deleted); }

  private validateSavedPreview(record: CatalogThread, result: SavedPreview): SavedPreview & { helperVersion: string; archived: boolean } {
    if (JSON.stringify(record) !== JSON.stringify(this.savedRecord(record.id))) throw new CommandError("resource_conflict", "Saved thread changed during preview");
    const ids = result.workspaces.map(workspace => workspace.id);
    for (const thread of this.threads.values()) {
      if (thread.finished) continue;
      const state = thread.snapshot();
      if (state.phase !== "ready" || thread.workspaceTransitionPending || ids.includes(String(state.workspace?.id))
        || result.workspaces.some(workspace => state.interactions.runtime?.cwd === workspace.worktreePath
          || state.interactions.runtime?.cwd.startsWith(workspace.worktreePath + "/"))) {
        throw new CommandError("thread_busy", "A linked workspace is in use or another thread is transitioning; thread/workspaces kept");
      }
    }
    const branches = this.remoteBranches(record.id);
    return { ...result, ...(branches.length ? { branches } : {}), helperVersion: result.version, archived: record.archived === true,
      version: createHash("sha256").update(JSON.stringify([record, result.version])).digest("hex") };
  }

  /** Catalog history is readable without attaching to or resuming a process. */
  history(id: string, query: { offset?: unknown; version?: unknown }, admission: () => void): Promise<unknown> {
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      this.assertOpen(); admission();
      const record = this.catalog.get(id);
      const check = () => {
        this.assertOpen(); admission();
        const current = this.catalog.get(id);
        if (current.deleted || current.piSessionId !== record.piSessionId || current.lifecycleRevision !== record.lifecycleRevision) {
          throw new CommandError("resource_conflict", "Thread history context changed; select the thread again");
        }
      };
      check();
      await this.catalog.validateSessionFile(id);
      check();
      return readResource({ sessionFile: this.catalog.sessionFile(id), cwd: record.cwd, workspaceRoot: record.cwd,
        workspacesRoot: join(this.catalog.root, "workspaces"), tempRoot: tmpdir(), skillPaths: [], liveOutputPaths: [], check },
        { ...query, kind: "history" });
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  /** Read preview shares the lifecycle admission lane; no runtime is resumed. */
  saved(ids: string | string[], check: () => void): Promise<unknown> {
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      this.assertOpen(); check();
      const selected = typeof ids === "string" ? [ids] : ids;
      const records = new Map<string, CatalogThread>();
      const threads: { threadId: string; preview?: SavedPreview & { archived: boolean }; error?: { code: CommandError["code"]; message: string } }[] = [];
      const failure = (threadId: string, error: unknown) => ({ threadId, error: {
        code: error instanceof CommandError ? error.code : "resource_conflict" as const, message: asError(error).message } });
      for (const id of selected) {
        try { records.set(id, this.savedRecord(id)); }
        catch (error) { threads.push(failure(id, error)); }
        this.savedMutations.add(id);
      }
      try {
        if (records.size) {
          const result = await this.withSavedHelper(request => request({ action: "previews", threadIds: [...records.keys()] }));
          if (!result.success) throw new CommandError("resource_conflict", result.error);
          for (const entry of result.threads) {
            try {
              if (!entry.result.success) throw new CommandError("resource_conflict", entry.result.error);
              const { helperVersion: _helperVersion, ...preview } = this.validateSavedPreview(records.get(entry.threadId)!, entry.result);
              threads.push({ threadId: entry.threadId, preview });
            } catch (error) { threads.push(failure(entry.threadId, error)); }
          }
        }
        check(); this.assertOpen();
        if (typeof ids !== "string") return { threads };
        const entry = threads[0];
        if (entry.error) throw new CommandError(entry.error.code, entry.error.message);
        return entry.preview;
      } finally { for (const id of selected) this.savedMutations.delete(id); }
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  /** Register synchronously, before any file checks, commits or child startup. */
  resume(id: string, recoverOnly = false): OwnedThread {
    return this.openThread(id, recoverOnly);
  }

  private openThread(id: string, recoverOnly: boolean, assignment?: SubagentThread): OwnedThread {
    this.assertOpen();
    if (this.workspaceCleanupRunning) throw new CommandError("thread_busy", "Workspace cleanup in progress; retry opening the thread");
    this.catalog.assertExecutionAllowed();
    if (this.savedMutations.has(id)) throw new CommandError("thread_busy", "Saved-thread operation in progress; resume explicitly after inspecting its outcome");
    const record = this.catalog.get(id);
    if (record.role && (!this.projectHub || this.transferring)) throw new Error("Coordinators run on the active hub");
    if (record.role && this.unconfirmed) throw new CommandError("thread_busy", "Checking whether another host became the hub. Try again in a moment");
    if (record.archived || record.deleted) throw new CommandError("thread_unavailable", "Explicitly unarchive before resuming; deleted threads cannot resume");
    const previous = this.threads.get(id);
    if (record.parentThreadId && !assignment) {
      throw new CommandError("thread_unavailable", "Only the parent thread can start a subagent");
    }
    if (previous && !previous.finished) {
      if (assignment) throw new Error("Subagent already running");
      if (recoverOnly && (record.stopReason === "user" || !previous.recoverable)) throw new CommandError("thread_unavailable", "Thread is stopping or failed; explicitly reopen it after cleanup");
      return previous;
    }
    if (record.ownerEpoch) throw new Error(`This thread didn't shut down cleanly. To reopen it, ${forcedRestart(this.catalog.root)}`);
    if (recoverOnly && record.stopReason !== "service_shutdown") throw new CommandError("thread_unavailable", "Thread was not stopped by service shutdown; explicitly reopen it first");
    if (assignment && previous) {
      previous.resumeSubagent(assignment);
      return previous;
    }
    const previousState = previous?.snapshot();
    const thread = new OwnedThread(this.catalog, record, this.options, previousState?.runtimeRevision ?? 0, previousState?.sequence ?? 0, () => {
      if (this.savedMutations.size || this.workspaceCleanupRunning) throw new CommandError("thread_busy", "Saved-thread operation or workspace cleanup in progress; retry workspace changes explicitly after inspecting its outcome");
    }, (notification) => {
      if (this.closing) return;
      // Read now: moving the thread between projects makes it the user's.
      const record = this.catalog.find(id);
      const coordinated = record?.managed ?? record?.origin === "coordinator";
      this.notifications.emit("notification", { ...notification, hostId: this.hostId, serviceEpoch: this.serviceEpoch, threadId: id,
        ...(coordinated ? { origin: "coordinator" as const } : {}) });
    }, previous?.retainedTranscript(), this, assignment);
    if (previous) thread.keepViewed(previous);
    this.threads.set(id, thread);
    return thread;
  }

  async subagentRequest(parent: OwnedThread, process: PiProcess, input: Record<string, unknown>): Promise<unknown> {
    if (this.threads.get(parent.id) !== parent || parent.parentThreadId || parent.role) throw new Error("Invalid subagent owner");
    if (input.action === "open") {
      const launch = subagentLaunch(input.launch);
      const runtime = parent.teamRuntime(process);
      const check = () => {
        if (this.threads.get(parent.id) !== parent || this.closing) throw new CommandError("thread_unavailable", "Parent thread is closing");
        runtime.check();
      };
      check();
      const record = launch.resume ? this.catalog.get(launch.id) : await this.catalog.create(launch.cwd, undefined, check,
        { id: launch.id, parentThreadId: parent.id, name: launch.name });
      check();
      if (record.parentThreadId !== parent.id) throw new Error("Subagent belongs to another parent thread");
      const link = new SubagentThread(parent.id, launch, check);
      const thread = this.openThread(record.id, false, link);
      try { await link.ready; } catch (error) { await thread.stop(); throw error; }
      return;
    }
    const thread = typeof input.threadId === "string" ? this.threads.get(input.threadId) : undefined;
    if (!thread?.assignment || thread.assignment.parentId !== parent.id || thread.assignment.launch.runtimeId !== input.runtimeId)
      throw new Error("Unknown subagent or stale assignment runtime");
    return thread.subagentRequest(input);
  }

  // The same live membership check gates tool delivery, direct user delivery,
  // subagent control and the availability shown on the subagent's owner stream.
  teamMember(parent: OwnedThread, child: OwnedThread | undefined) {
    const link = child?.assignment;
    if (!child || !link || child.parentThreadId !== parent.id || link.parentId !== parent.id || this.threads.get(child.id) !== child) {
      throw new CommandError("thread_unavailable", "Subagent is unavailable");
    }
    const runtime = child.teamRuntime();
    const assignmentId = link.assignmentId(runtime.threadProcess);
    const check = () => {
      runtime.check();
      link.checkParentRuntime();
      if (child.assignment !== link || link.assignmentId(runtime.threadProcess) !== assignmentId || !assignmentId) {
        throw new CommandError("stale_runtime", "Subagent assignment changed");
      }
      const run = parent.currentTeamRun(link, assignmentId);
      if (!run) throw new CommandError("thread_unavailable", "Subagent is unavailable");
      return run;
    };
    return { runtime, assignmentId, run: check(), check };
  }

  teamMessageable(child: OwnedThread): boolean {
    const parent = child.parentThreadId && this.threads.get(child.parentThreadId);
    if (!parent) return false;
    try { this.teamMember(parent, child); return true; }
    catch { return false; }
  }

  refreshTeamAvailability(parent: OwnedThread): void {
    for (const child of this.threads.values()) {
      if (child.parentThreadId === parent.id) child.refreshTeamAvailability();
    }
  }

  private teamParent(parent: OwnedThread | undefined, process?: PiProcess) {
    if (this.closing || !parent || parent.parentThreadId || this.threads.get(parent.id) !== parent) {
      throw new CommandError("thread_unavailable", "Team is closed");
    }
    return parent.teamRuntime(process);
  }

  async teamRequest(sender: OwnedThread, process: PiProcess, input: Record<string, unknown>): Promise<string> {
    const { assignmentId, request } = input;
    if (Object.keys(input).some(key => !["action", "assignmentId", "request"].includes(key)) || !object(request)
      || Object.keys(request).some(key => !["to", "message", "board"].includes(key))
      || request.board !== undefined && typeof request.board !== "boolean") throw new Error("Invalid team request");
    const parent = sender.parentThreadId ? this.threads.get(sender.parentThreadId) : sender;
    const runtime = this.teamParent(parent, sender === parent ? process : undefined);
    const owner = parent!;
    const member = sender === parent ? undefined : this.teamMember(owner, sender);
    if (member ? member.runtime.threadProcess !== process || assignmentId !== member.assignmentId : assignmentId !== undefined) {
      throw new CommandError("stale_runtime", "Team request targets a replaced assignment or runtime");
    }
    const check = () => { runtime.check(); member?.check(); };
    const { to, message, board } = request;
    const from = member ? sender.id : "parent";
    const root = join(this.catalog.root, "workspaces");
    const path = teamBoardPath(root, this.catalog.sessionFile(owner.id));
    if (board) {
      if (member || to !== undefined || message !== undefined) throw new Error("Only the parent thread can inspect the board");
      return readRecentTeamPosts(root, path, check);
    }
    if (to === undefined && message === undefined) {
      const subagents = [...this.threads.values()].filter(child => child.parentThreadId === owner.id).flatMap(child => {
        try {
          const { run: { slug, title, execution } } = this.teamMember(owner, child);
          return [{ id: child.id, slug: slug ?? null, title: title ?? null, execution }];
        } catch (error) {
          if (error instanceof CommandError) return [];
          throw error;
        }
      });
      return JSON.stringify({ self: from, parent: "parent", subagents });
    }
    if (typeof to !== "string" || to === from || to === owner.id || !validTeamMessage(message)) {
      throw new Error("Specify another team member and a nonempty message up to 16 KiB");
    }
    const target = to === "parent" ? owner : this.threads.get(to);
    const recipient = target === owner ? undefined : this.teamMember(owner, target);
    // Delivery doesn't enter either thread's public mutation/join lane.
    await target!.deliverTeamMessage(recipient?.runtime ?? runtime, () => { check(); recipient?.check(); },
      () => ({ assignmentId: recipient?.assignmentId, post: recordTeamPost(path, from, to, message) }));
    return "Message accepted";
  }

  prepareUserTeamMessage(child: OwnedThread, command: ThreadCommand & { operation: "team.message" }, authorize: () => void): () => Promise<void> {
    const parent = child.parentThreadId ? this.threads.get(child.parentThreadId) : undefined;
    const parentRuntime = this.teamParent(parent);
    const target = this.teamMember(parent!, child);
    const check = () => { authorize(); parentRuntime.check(); target.check(); };
    const path = teamBoardPath(join(this.catalog.root, "workspaces"), this.catalog.sessionFile(parent!.id));
    return () => child.deliverTeamMessage(target.runtime, check, () => ({ assignmentId: target.assignmentId,
      post: recordTeamPost(path, "user", child.id, command.payload.message) }));
  }

  async stopSubagents(parent: OwnedThread): Promise<void> {
    await Promise.all([...this.threads.values()].filter(child => child.assignment?.parentId === parent.id).map(child => child.stop()));
  }

  hostStatus(epoch: string, id: string): HostReceipt | { status: "unknown" } {
    const receipt = this.catalog.hostRecord(epoch, id)?.receipt;
    return receipt && ["host.create", "host.resume", "host.recover", "host.archive", "host.delete"].includes(receipt.operation) ? receipt : { status: "unknown" };
  }

  manage(input: unknown, admission?: () => void): Promise<CommandReceipt> {
    const command = managementCommand(input);
    if (command.serviceEpoch !== this.serviceEpoch) throw serverRestarted();
    this.assertOpen();
    const previous = this.catalog.commandRecord(command.serviceEpoch, command.id);
    if (previous) {
      if (previous.fingerprint !== managementFingerprint(command)) throw new CommandError("command_conflict", "Command ID was used for another mutation");
      return Promise.resolve(previous.receipt);
    }
    const thread = this.lookup(command.threadId);
    if (!thread) throw new CommandError("thread_unavailable", "Thread is not live; management never resumes it");
    return thread.manage(command, admission);
  }

  managementStatus(epoch: string, id: string, threadId: string): CommandReceipt | { status: "unknown" } {
    const receipt = this.catalog.commandRecord(epoch, id)?.receipt;
    return receipt?.authority === "management" && receipt.threadId === threadId ? receipt : { status: "unknown" };
  }

  /** Host IDs are disk identities, not connection IDs. Duplicate lookups never
   * resume a now-stopped process or repeat initialization. */
  command(input: unknown, admission?: () => void, opened?: (thread: OwnedThread) => void): Promise<HostReceipt> {
    const command = hostCommand(input);
    if (command.operation === "host.create" && command.payload.provisional && !opened) {
      throw new CommandError("invalid_command", "Provisional threads require a window attachment");
    }
    if (command.serviceEpoch !== this.serviceEpoch) throw serverRestarted();
    this.assertOpen();
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      admission?.();
      this.assertOpen();
      this.catalog.assertExecutionAllowed();
      const fingerprint = hostFingerprint(command);
      const previous = this.catalog.hostRecord(command.serviceEpoch, command.id);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new CommandError("command_conflict", "Command ID was used for another mutation");
        if (opened && previous.receipt.result) {
          const thread = this.lookup(previous.receipt.result.threadId);
          if (!thread) throw new CommandError("thread_unavailable", "Allocated window is no longer live; inspect its original outcome");
          opened(thread);
        }
        return previous.receipt;
      }
      const receipt: HostReceipt = { id: command.id, serviceEpoch: this.serviceEpoch, operation: command.operation, status: "accepted" };
      let threadId: string;
      if (command.operation === "host.create") {
        const { cwd, provisional, projectId, settings } = command.payload;
        await this.checkProject(projectId);
        // The checkout's branch ends with this ID. Only its first thread gets it.
        const taskId = projectId ? await this.projects.repositories.userTaskId(projectId, cwd) : undefined;
        const record = await this.catalog.create(cwd, { fingerprint, receipt, provisional }, provisional ? undefined : admission,
          projectId === undefined ? undefined : { projectId, origin: "user", ...(taskId && !this.catalog.find(taskId) ? { id: taskId } : {}) });
        threadId = record.id;
        // Subscribe in this turn, before startup or a close can run. The caller
        // immediately closes the subscription if allocation outlived its window.
        const thread = this.resume(threadId);
        if (settings) thread.startWith(settings);
        opened?.(thread);
        return this.catalog.hostRecord(command.serviceEpoch, command.id)!.receipt;
      }
      if (command.operation === "host.archive" || command.operation === "host.delete") {
        const id = command.payload.threadId;
        this.savedMutations.add(id);
        try {
          if (command.operation === "host.archive") {
            const preview = await this.withSavedHelper(request => this.savedPreview(id, request));
            if (preview.version !== command.payload.expectedVersion) throw new CommandError("resource_conflict", "Saved thread or linked workspaces changed while confirming; select it again");
            if (preview.archiveBlocked) throw new CommandError("thread_busy", "Retained source/child workspace protects this thread from archival; finish its workspace lifecycle first");
            await this.catalog.reserveHost(fingerprint, receipt, admission);
            receipt.status = "completed";
            receipt.result = { threadId: id, archived: command.payload.archived };
            await this.catalog.finishHost(receipt, { threadId: id, archived: command.payload.archived });
          } else {
            let reserved = false;
            try {
              const result = await this.withSavedHelper(async request => {
                const preview = await this.savedPreview(id, request);
                if (preview.version !== command.payload.expectedVersion) throw new CommandError("resource_conflict", "Saved thread or linked workspaces changed while confirming; select it again");
                if (preview.mode !== command.payload.mode) throw new CommandError("resource_conflict", "Host trash availability changed; confirm the new deletion mode");
                await this.catalog.reserveHost(fingerprint, receipt, admission);
                reserved = true;
                return request({ action: "delete", threadId: id, expectedVersion: preview.helperVersion, mode: command.payload.mode, confirmed: true });
              });
              if (!result.success) {
                receipt.status = result.mutated ? "uncertain" : "failed";
                // Host outcomes retain their existing 4-KiB reservation. Bound
                // diagnostics only; workspace recovery patches/records stay intact.
                receipt.error = { code: result.mutated ? "cleanup_incomplete" : "resource_conflict", message: result.error.slice(0, 512) };
              } else if (!("deleted" in result) || !result.deleted) throw new Error("Missing deletion outcome");
              else {
                receipt.status = "completed";
                // Within the receipt's 4-KiB reservation; the preview lists all of them.
                const branches = this.remoteBranches(id).filter((_branch, index, all) => Buffer.byteLength(JSON.stringify(all.slice(0, index + 1))) <= 3072);
                receipt.result = { threadId: id, deleted: true, mode: result.mode, ...(branches.length ? { branches } : {}) };
              }
            } catch (error) {
              if (!reserved) throw error;
              receipt.status = "uncertain";
              receipt.error = { code: "outcome_uncertain", message: asError(error).message.slice(0, 512) };
            }
            await this.catalog.finishHost(receipt, receipt.result?.deleted ? { threadId: id, deleted: true } : undefined);
          }
          return receipt;
        } finally { this.savedMutations.delete(id); }
      }
      this.catalog.get(command.payload.threadId);
      await this.catalog.reserveHost(fingerprint, receipt, admission);
      try {
        threadId = this.resume(command.payload.threadId, command.operation === "host.recover").id;
        receipt.status = "completed";
        receipt.result = { threadId };
      } catch (error) {
        receipt.status = "failed";
        receipt.error = { code: "thread_unavailable", message: asError(error).message };
      }
      await this.catalog.finishHost(receipt);
      return receipt;
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  /** Background maintenance uses the same admission lane as saved-thread deletion. */
  cleanupWorkspaces(): Promise<void> {
    if (this.workspaceCleanup) return this.workspaceCleanup;
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      this.assertOpen();
      this.catalog.assertExecutionAllowed();
      if (inspectEpoch(this.catalog.processRegistry, this.serviceEpoch).some(job => job.status === "unresolved")) return;
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const protectedThreads = new Set<string>();
      const protectedCwds: string[] = [];
      for (const record of this.catalog.list()) {
        const live = this.threads.get(record.id);
        if (live && !live.finished) {
          if (live.summary().phase !== "ready" || live.workspaceTransitionPending) return;
          protectedCwds.push(live.summary().cwd);
        }
        if (live && !live.finished || Date.parse(record.lastActivityAt ?? record.createdAt) >= cutoff
          || record.acceptedQueue?.some(item => item.status !== "failed")) protectedThreads.add(this.catalog.sessionFile(record.id));
      }
      this.workspaceCleanupRunning = true;
      try {
        const result = await this.withSavedHelper(request =>
          request({ action: "cleanup", cutoff, protectedThreads: [...protectedThreads], protectedCwds }));
        if (!result.success) throw new Error("Workspace cleanup did not complete");
        console.error(JSON.stringify({ type: "workspace_cleanup", timestamp: new Date().toISOString(),
          workspaces: result.workspaces, runs: result.runs, failed: result.failed }));
      } finally {
        this.workspaceCleanupRunning = false;
      }
    });
    this.workspaceCleanup = task.finally(() => { this.hostAdmitting--; this.workspaceCleanup = undefined; });
    this.hostAdmission = this.workspaceCleanup.then(() => undefined, () => undefined);
    return this.workspaceCleanup;
  }

  /** `recovery` is added when only a forced restart can clear the block. */
  checkShutdown(force = false, recovery = ""): void {
    // Only a forced stop can recover from an unresolved helper, so it must not refuse one.
    if (!(force && this.helperUnresolved && !this.closing)) this.assertOpen();
    if (this.hostAdmitting > (this.workspaceCleanup ? 1 : 0)) throw new CommandError("thread_busy", "The server is opening or changing a thread. Try again in a moment.");
    if (!force) {
      for (const thread of this.threads.values()) {
        const reason = thread.stopBlockReason();
        if (reason) throw new CommandError("thread_busy", reason);
      }
      if (this.catalog.list().some((thread) => thread.acceptedQueue?.some((item) => item.status !== "failed"))) {
        throw new CommandError("thread_busy", "Some threads still have queued messages");
      }
      // The thread-local network keeper and side chat Pi are stopped by normal
      // thread cleanup. A generating side chat blocks via stopBlockReason;
      // unresolved processes and their descendants still block shutdown.
      const jobs = new Map(inspectEpoch(this.catalog.processRegistry, this.serviceEpoch).map((job) => [job.id, job]));
      const blocking = [...jobs.values()].filter((job) => job.parent !== null
        && !["done", "cancelled", "interrupted"].includes(job.status)
        && !((job.label === LINUX_SESSION_NETWORK_LABEL || job.label === SIDE_AGENT_LABEL) && job.status === "running"));
      if (blocking.length) {
        const roots = new Set(blocking.map((job) => {
          while (job.parent !== null) job = jobs.get(job.parent)!;
          return job.id;
        }));
        const threads = [...this.threads.values()].filter((thread) => thread.processJobId && roots.has(thread.processJobId));
        const source = threads.length ? ` from thread${threads.length > 1 ? "s" : ""} ${threadNames(threads)}` : " started by ubipi";
        throw new CommandError("thread_busy", `Commands${source} may still be running.${recovery}`);
      }
    }
  }

  /** Before a shutdown that cannot be refused: stop background project work, which starts threads without
   * any client asking, admit nothing new and let admitted work finish. What is left continues after a restart. */
  async drain(): Promise<void> {
    this.draining = true;
    this.closeHub();
    await this.projectThreads.close();
    while (this.hostAdmitting > (this.workspaceCleanup ? 1 : 0)) await this.hostAdmission;
  }

  private assertAdmission(): void {
    if (this.draining) throw new CommandError("thread_unavailable", "The server is stopping");
    if (this.hostAdmitting >= 128) throw new CommandError("command_limit", "The server is handling too many requests. Try again in a moment.");
  }

  /** Administrative local shutdown. Fence all admissions synchronously after
   * preflight, before awaiting any child. No frontend disconnect calls this. */
  async shutdown(force = false): Promise<void> {
    this.checkShutdown(force);
    this.closing = true;
    for (const thread of this.threads.values()) if (thread.parentThreadId) thread.refreshTeamAvailability();
    const releases: (() => Promise<void>)[] = [];
    if (!force) {
      try {
        // A child can admit work after the status preflight. Reserve in each
        // runtime before stopping any owner; a refusal leaves all owners alive.
        for (const thread of this.threads.values()) {
          if (!thread.finished) releases.push(await thread.reserveStopTransition());
        }
      } catch (error) {
        try { await Promise.all(releases.map(release => release())); }
        finally {
          this.closing = false;
          for (const thread of this.threads.values()) if (thread.parentThreadId) thread.refreshTeamAvailability();
        }
        throw error;
      }
    }
    try {
      // Drain maintenance before closing its managed transport or catalog authority.
      if (this.workspaceCleanup) await this.workspaceCleanup.catch(() => undefined);
      const helper = this.projectThreads.close();
      this.description?.controller.abort();
      const description = this.description?.task.catch(() => {});
      const peerBash = this.closePeerBash();
      // stop() revokes runtime execution before its first await.
      const threads = [...this.threads.values()];
      const results = await Promise.allSettled(threads.map((thread) => thread.stop()));
      const failures = results.flatMap((result, index) => result.status === "rejected"
        ? [{ thread: threads[index], error: asError(result.reason) }] : []);
      if (failures.length) {
        const running = failures.some(({ thread }) => thread.commandsUnconfirmed);
        const details = [...new Set(failures.filter(({ thread }) => !thread.commandsUnconfirmed).map(({ error }) => error.message))].join("; ").slice(0, 1024);
        throw new AggregateError(failures.map(({ error }) => error),
          `Couldn't confirm that ${failures.length > 1 ? "these threads" : "this thread"} stopped: ${threadNames(failures.map(({ thread }) => thread))}.`
          + (running ? ` Some of ${failures.length > 1 ? "their" : "its"} commands may still be running.` : "") + (details ? `\nDetails: ${details}` : ""));
      }
      if (this.helperUnresolved) throw new Error("A background ubipi process may still be running.", { cause: this.helperUnresolved });
      await helper;
      await peerBash;
      await description;
      this.closeProjects();
      await this.catalog.close();
    } finally { await Promise.all(releases.map(release => release())); }
  }

  /** Closing a view must not call this or OwnedSession.stop(). */
  async close(): Promise<void> {
    if ([...this.threads.values()].some((thread) => !thread.finished)) {
      throw new Error("Stop threads before closing the host service");
    }
    this.assertOpen();
    this.closing = true;
    if (this.workspaceCleanup) await this.workspaceCleanup.catch(() => undefined);
    if (this.helperUnresolved) throw this.helperUnresolved;
    await this.projectThreads.close();
    await this.closePeerBash();
    this.closeProjects();
    await this.catalog.close();
  }

  private closeProjects(): void {
    clearInterval(this.scheduleTimer);
    this.closeHub();
    this.projectDatabase.close();
  }

  private assertOpen(): void {
    if (this.helperUnresolved) throw this.helperUnresolved;
    if (this.closing) throw new Error("The server is stopping");
  }
}

/** Initializing identity is available before startup completes, including its pending UI.
 * Execution mutations use the private typed admission layer, never raw RPC.
 */
export class OwnedThread {
  private phase: OwnedThreadState["phase"] = "initializing";
  private startupTimings?: OwnedThreadState["startupTimings"];
  private readonly conversation = new PiConversation();
  private preview?: FrontendHistory;
  private retainedHistory?: { version: string; historyRevision: number };
  private projectionBase?: { threadProcess: PiProcess; identity: HistoryIdentity; history: FrontendHistory };
  private previewGeneration = 0;
  private readonly viewers = new Set<ThreadSubscription>();
  private lastViewed = -Infinity;
  private readonly reservations = new QueueReservations(() => this.queueChanged());
  private readonly control = new ThreadControl(() => {
    this.reservations.controlChanged(this.control.snapshot());
    this.changed();
  });
  private queueScheduled = false;
  private queueAgain = false;
  private queueRunPending = false;
  private queueBusyRevision?: number;
  private startupPending = false;
  /** Waiting for the new thread to be ready, then being applied. */
  private initialSettings?: InitialSettings;
  private settingsError?: string;
  private discarding = false;
  private rename?: RenameFlight;
  private nativePending = 0;
  private nativeQueueCommands = new Set<Promise<void>>();
  private bundled?: BundledFlight;
  private bundledInterrupt?: BundledFlight;
  // Observational job operations never occupy the mutation/join lane. Stop and
  // cancel have separate capacity so waiters cannot prevent their own release.
  private readonly bashFlights = new Map<string, BundledFlight>();
  private readonly interrupts = new Map<string, InterruptFlight>();
  /** Handed to the current Pi runtime, which may not have read them yet. */
  private readonly sentProjectMessages = new Set<string>();
  /** Sent before the user pressed Stop: they are only recorded, without starting a turn. */
  private readonly stoppedProjectMessages = new Set<string>();
  private announcedProjectMessage?: string;
  private announcedProjectPending?: string;
  private readonly projectInteractionIds = new Map<string, number | undefined>();
  private projectEscalation?: { id: string; revision: number; check: () => void; read: () => Promise<unknown>;
    respond: (answer: ProjectRequestResponse, admission: () => void) => Promise<void>; dialogId?: string; answering?: boolean; answered?: boolean };
  /** Pi may already be starting a run for a project message that the host cannot see yet. */
  private projectMessageStarting = false;
  /** The coordinator's settled reply, retained through the quiet window and storage retries. */
  private projectReply?: ProjectReply;
  private readonly projectSpawnAttempts = new Set<string>();
  private projectRun: { source?: "request" | "followUp" | "user" | "other"; text?: string; error?: string; stop?: boolean; stopped?: true } = {};
  private settledAt = 0;
  private quietSince = 0;
  // Delivery provenance is ephemeral, separate from durable accepted work. A
  // restart never revives a grant; explicit edits capture their own recipient.
  private readonly queueRecipients = new Map<string, Controller>();
  private queueFlight?: {
    itemId: string; recipient?: Controller; requestId?: string; dispatched: boolean; observedMessage?: string; settled: boolean;
    outcome?: { disposition: "started" | "handled" } | { error: unknown };
  };
  private readonly offers = new Map<string, { revision: number; offer: EffectOffer; bytes: number }>();
  private offerBytes = 0;
  private turnRecipient: Controller | null | undefined;
  private mainEffectsAmbiguous = false;
  private subagentRuns: ThreadActivity["subagentRuns"] = [];
  private teamRunStates = new Map<string, { runtimeId: string; settled: boolean; closing: boolean; accepting: boolean; stopped: boolean }>();
  private teamParentRuntimeId?: string;
  private teamRefreshScheduled = false;
  private publishedTeamMessageable = false;
  private readonly publications: string[] = [];
  private publishing = false;
  private admission: Promise<void> = Promise.resolve();
  private admitting = 0;
  private readonly commands = new Set<Promise<void>>();
  private aborting = 0;
  private turnStop = new AbortController();
  private interruptFlight?: { threadProcess: PiProcess; revision: number; done: Promise<CommandReceipt["result"]> };
  private interruptCommands?: { threadProcess: PiProcess; revision: number; commands: Extract<RpcResponse, { command: "get_commands"; success: true }>["data"]["commands"] };
  private sequence: number;
  private viewedCompletionSeq = 0;
  private refresh?: Promise<void>;
  private refreshAgain = false;
  private readonly historyReads = new Map<string, HistoryFlight>();
  private bundledCommands?: { threadProcess: PiProcess; runtimeId: string; revision: number; discovery: Promise<RuntimeCommands> };
  private readonly captures = new Map<string, { threadProcess: PiProcess; revision: number }>();
  private runtimeRevision: number;
  private processRevision = 0;
  private threadProcess?: PiProcess;
  private trust?: TrustStatus;
  private trustProcessRevision?: number;
  private workspace?: WorkspaceStatus;
  private workspaceProcessRevision?: number;
  private error?: Error;
  private cleanupError?: Error;
  private exit?: PiExit;
  private stopRequested = false;
  private serviceStopping = false;
  private projectStopping = false;
  private restartRequested = false;
  private lifecyclePending = false;
  private lifecycle?: Promise<void>;
  private restartReady?: { resolve: () => void; reject: (error: Error) => void };
  private done = false;
  private wake?: () => void;
  private running: Promise<void>;

  constructor(private readonly catalog: ThreadCatalog, private readonly record: CatalogThread, private readonly options: HostOwnerOptions & { environment: NodeJS.ProcessEnv }, revision: number, sequence = 0, private readonly assertSavedIdle: () => void = () => {},
    private readonly notify: (notification: DesktopNotification) => void = () => {},
    private readonly previousTranscript?: { preview: FrontendHistory; version: string; piSessionId: string },
    private readonly host?: HostOwner, public assignment?: SubagentThread) {
    this.runtimeRevision = revision;
    this.sequence = sequence;
    this.running = Promise.resolve().then(async () => {
      if (!record.parentThreadId || assignment) return this.run();
      await this.loadPreview();
      if (this.preview) this.retain({ type: "history", ...this.preview });
      else this.error = new Error("Saved subagent history is unavailable");
      this.phase = this.error ? "failed" : "stopped";
      this.done = true;
      this.changed();
    });
  }

  /** Settings for a thread created just now. Call before its startup runs. */
  startWith(settings: InitialSettings): void { this.initialSettings = structuredClone(settings); }

  // A quiescent writer has no process. Corrections reuse its thread, including
  // subscribers and history, but never the previous runtime's authority.
  resumeSubagent(assignment: SubagentThread): void {
    if (!this.finished || this.cleanupError || !this.assignment || this.assignment.parentId !== assignment.parentId)
      throw new Error("Subagent is not available for corrections");
    this.assignment = assignment;
    this.control.revoke();
    this.threadProcess = undefined;
    this.processRevision = 0;
    this.runtimeRevision++;
    this.serviceStopping = this.stopRequested = this.done = false;
    this.error = this.exit = undefined;
    this.phase = "initializing";
    this.running = Promise.resolve().then(() => this.run());
    this.changed();
  }

  async subagentRequest(input: Record<string, unknown>): Promise<unknown> {
    if (input.action === "stop") return this.stop();
    if (!this.threadProcess || !this.assignment) throw new Error("Subagent has no runtime");
    return this.assignment.request(input, this.threadProcess, () => this.refreshTeamAvailability());
  }

  private privateEvent(process: PiProcess, event: PiEvent, reply: (value?: string) => void): boolean {
    if (process !== this.threadProcess) return true;
    const host = this.host;
    if (host && event.type === "extension_ui_request" && event.method === "input" && event.title.startsWith(SUBAGENT_REQUEST)) {
      const handle = async () => {
        const input: unknown = JSON.parse(event.title.slice(SUBAGENT_REQUEST.length));
        if (!object(input)) throw new Error("Invalid subagent request");
        if (input.action === "team") return host.teamRequest(this, process, input);
        if (input.action === "project") return host.projectRequest(this, input);
        if (input.action === "team-delivery") {
          const flight = typeof input.invocationId === "string" ? this.interrupts.get(input.invocationId) : undefined;
          if (!flight?.requestId || flight.runtimeId !== process.interactionRuntime()?.id || !flight.team || flight.team.claimed) return;
          flight.team.claimed = true;
          return flight.team.claim();
        }
        return host.subagentRequest(this, process, input);
      };
      void handle().then(result => reply(JSON.stringify({ result })), error => reply(JSON.stringify({ error: String(error) })));
      return true;
    }
    return this.assignment?.event(event, reply) ?? false;
  }

  teamRuntime(threadProcess = this.threadProcess): TeamRuntime {
    const revision = this.runtimeRevision;
    const check = () => {
      this.commandRuntime(revision, threadProcess);
      if (this.phase !== "ready" || !this.usableWorkspace() || this.aborting || this.workspaceTransitionPending
        || this.bundled?.operation === "thread.handoff") throw new CommandError("thread_unavailable", "Team runtime is unavailable");
    };
    check();
    return { threadProcess: threadProcess!, revision, check };
  }

  currentTeamRun(link: SubagentThread, assignmentId: string): ThreadActivity["subagentRuns"][number] | undefined {
    const { id, runtimeId, parentRuntimeId } = link.launch;
    const state = this.teamRunStates.get(id);
    if (!state || runtimeId !== state.runtimeId || parentRuntimeId !== this.teamParentRuntimeId
      || state.settled || state.closing || state.accepting || state.stopped) return;
    return this.subagentRuns.find(run => run.runId === id && run.execution !== "closing" && !run.quiescent && run.assignment?.id === assignmentId);
  }

  async deliverTeamMessage(runtime: TeamRuntime, check: () => void, claim: () => TeamDelivery): Promise<void> {
    await this.interruptOperation(runtime.revision, runtime.threadProcess, "team-deliver", "spawn.ts", {}, { check, claim });
  }

  /** Pass a message to Pi without taking control. True once the thread holds it; until then, repeat the call. */
  async deliverProjectMessage(post: ProjectPost, startup?: ProjectThreadStartup): Promise<boolean> {
    const membership = post.from === "coordinator" ? this.catalog.getMetadata(this.id).membershipId : undefined;
    const repeated = this.sentProjectMessages.has(post.id), stopped = this.stoppedProjectMessages.has(post.id);
    if (post.from === "pending" && (!this.conversation.settled || this.nativePending || this.catalog.queue(this.id).some(({ status }) => status === "queued"))) return false;
    // Sent messages wait in Pi's queue until the run reads them. Only a settled run can have left one behind,
    // and text the user queued there must be read first.
    if (repeated && (!this.conversation.settled || this.nativePending || Date.now() - this.settledAt < 1000)) return false;
    if (startup && !repeated) {
      this.startupPending = true;
      try {
        await this.applyStartup(post.id, startup);
        if (this.conversation.status("ubipi-model-readiness") === "unavailable") throw new Undeliverable("The model is unavailable on this host");
      } finally { this.startupPending = false; this.scheduleQueue(); }
    }
    const runtime = this.teamRuntime();
    if (repeated && post.from !== "pending") {
      // Stop empties Pi's queue, other aborts do not. A copy left there would be read together with this one.
      await runtime.threadProcess.request({ type: "clear_queue" }, () => {
        runtime.check();
        if (!this.conversation.settled || this.nativePending) throw new CommandError("thread_busy", "Queued messages must be read first");
      });
    }
    const check = () => {
      runtime.check();
      if (post.from === "coordinator") {
        if (this.summary().accessMode === "full") throw new Undeliverable("Switch this thread out of full access before assigning work");
        const record = this.catalog.getMetadata(this.id);
        if (!(record.managed ?? record.origin === "coordinator") || record.membershipId !== membership) throw new Undeliverable("Management changed");
      }
      // Pi refuses a prompt when another run starts while it is being prepared.
      if ((this.queueFlight?.dispatched || this.queueRunPending) && this.conversation.executionSettled) throw new CommandError("thread_busy", "A prompt is starting");
      this.projectMessageStarting = !stopped;
    };
    try {
      const result = await this.interruptOperation(runtime.revision, runtime.threadProcess, "team-deliver", "spawn.ts", {},
        { check, claim: () => ({ project: post, startTurn: !stopped }) });
      this.sentProjectMessages.add(post.id);
      if (result?.status !== "held") return false;
      this.projectMessageStarting = false;
      return true;
    } catch (error) { this.projectMessageStarting = false; throw error; }
    finally { this.scheduleQueue(); }
  }

  /** Change the settings of an idle thread. A busy one is refused, not interrupted. */
  async configure(settings: ThreadSettings, authorize: () => void): Promise<{ model: string; thinking: string }> {
    if (this.threadProcess?.interactionCount) throw new CommandError("thread_busy", "The thread waits for an approval or an answer");
    if (!this.ready || !this.queueCanDispatch() || this.midTurn || this.waitingForSubagents
      || this.catalog.queue(this.id).some((item) => item.status !== "failed")) throw new CommandError("thread_busy", "The thread is busy");
    const { check: current, ...runtime } = this.teamRuntime();
    const check = () => {
      authorize();
      current();
      if (this.midTurn) throw new CommandError("thread_busy", "The thread is busy");
    };
    this.startupPending = true;
    try {
      const result = await this.interruptOperation(runtime.revision, runtime.threadProcess, "team-deliver", "spawn.ts", {}, { check, claim: () => ({ settings }) });
      if (result?.status !== "done") throw new CommandError("thread_unavailable", result?.status ?? "The settings were not confirmed");
      await runtime.threadProcess.request({ type: "get_state" }, current);
      if (settings.model) this.scheduleRefresh();
      const { model, thinkingLevel } = this.conversation.threadState ?? {};
      return { model: model ? `${model.provider}/${model.id}` : "an unknown model", thinking: thinkingLevel ?? "unknown" };
    } finally { this.startupPending = false; this.scheduleQueue(); }
  }

  /** Continue the failed turn from the history. `take` runs just before Pi gets the request. False if Pi refused it. */
  async retryTurn(id: string, authorize: () => void, take: () => void): Promise<boolean> {
    const runtime = this.teamRuntime(), stop = this.stopSignal;
    let failed: ProjectReply | undefined;
    const check = () => {
      authorize();
      runtime.check();
      if (stop.aborted || !this.queueCanDispatch() || this.midTurn) throw new CommandError("thread_busy", "The turn was not retried: something else started in the thread");
    };
    try {
      const result = await this.interruptOperation(runtime.revision, runtime.threadProcess, "team-deliver", "spawn.ts", {}, { check, claim: () => {
        take();
        // The retry replaces a failure that is not reported yet; its outcome would stick to the new reply.
        if (this.projectReply && this.projectReply.outcome !== "completed") { failed = this.projectReply; this.projectReply = undefined; }
        this.projectMessageStarting = true;
        this.sentProjectMessages.add(id);
        return { retry: id };
      } });
      if (result?.status === "sent") return true;
      this.projectMessageStarting = false;
      this.projectReply ??= failed;
      return false;
    } catch (error) { this.projectMessageStarting = false; throw error; }
    finally { this.scheduleQueue(); }
  }

  private scheduledRun?: string;
  private scheduledMessageSeen = false;

  async wakeSchedule(): Promise<void> {
    if (!this.ready || !this.queueCanDispatch() || this.midTurn || this.admitting || this.scheduledRun
      || this.catalog.queue(this.id).some(item => item.status !== "failed")) return;
    const runtime = this.teamRuntime();
    const schedules = this.catalog.schedules;
    const schedule = schedules.claim(this.id);
    if (!schedule) return;
    const run = schedule.run;
    this.scheduledRun = run;
    this.scheduledMessageSeen = false;
    this.projectMessageStarting = true;
    const check = () => {
      runtime.check();
      if (!schedules.current(this.id, run)) throw new Error("Schedule cancelled");
    };
    try {
      const result = await this.interruptOperation(runtime.revision, runtime.threadProcess, "team-deliver", "spawn.ts", {},
        { check, claim: () => ({ schedule }) });
      if (result?.status === "sent") return;
      schedules.settle(this.id, run, result?.status === "held" ? "completed" : result?.status ?? "Delivery was not confirmed");
    } catch (error) {
      // A dead process leaves the checkpoint for recovery. Do not replay uncertain checks.
      if (this.ready && !this.serviceStopping && !this.host?.shutdownStarted && !this.scheduledMessageSeen) {
        schedules.settle(this.id, run, asError(error).message);
      }
    } finally {
      if (!this.scheduledMessageSeen && this.scheduledRun === run && !schedules.current(this.id, run)) this.scheduledRun = undefined;
      if (!this.scheduledRun) { this.projectMessageStarting = false; this.scheduleQueue(); }
    }
  }

  /** It can take a project message now. */
  get ready(): boolean {
    return this.phase === "ready" && !this.stopRequested && !this.error && !this.aborting && this.usableWorkspace()
      && !this.workspaceTransitionPending && this.bundled?.operation !== "thread.handoff";
  }

  get canPromptProjectEdit(): boolean { return this.viewers.size > 0 && !!this.control.current(); }

  /** Its turn is not over, it waits for an answer, or something is about to start a turn. */
  get midTurn(): boolean {
    return !this.done && !this.error && (this.phase !== "ready" || !this.conversation.settled || this.nativePending > 0 || this.aborting > 0
      || !!this.bundled || !!this.queueFlight || this.queueRunPending || this.projectMessageStarting || (this.threadProcess?.pendingInteractionCount ?? 0) > 0);
  }

  get busyForProjectMove(): boolean {
    return !this.done && (this.midTurn || this.startupPending || this.stopRequested || this.workspaceTransitionPending
      || this.admitting > 0 || this.commands.size > 0 || this.waitingForSubagents || this.activity().runningCommands > 0 || this.sideRunning());
  }

  get waitingForSubagents(): boolean { return this.activeSubagents > 0; }

  private get activeSubagents(): number {
    return this.subagentRuns.filter((run) => ["working", "waiting_parent", "waiting_user", "closing"].includes(run.execution ?? "")).length;
  }

  /** Undefined while the work for the coordinator continues. Without a `reply`, only the history can tell:
   * nothing ran for the coordinator since this runtime was opened. */
  projectTurn(): { reply?: ProjectReply; runningCommands: number; quietMs: number } | undefined {
    // A finished subagent or command starts a follow-up turn just after its status changes.
    if (!this.ready || !this.conversation.executionSettled || this.projectMessageStarting || this.activeSubagents
      || Date.now() - this.quietSince < 1000) return;
    return { reply: this.projectReply, runningCommands: this.activity().runningCommands, quietMs: Date.now() - this.settledAt };
  }

  projectReported(reply: ProjectReply): void {
    if (this.projectReply !== reply) return;
    this.projectReply = undefined;
    this.projectSpawnAttempts.clear();
  }

  /** Attribute live replies without reading past this run into the user's conversation. */
  private trackProjectRun(event: PiEvent): void {
    if (event.type === "agent_start") {
      this.projectMessageStarting = false;
      if (!this.conversation.awaitingSettlement && !this.conversation.continuationPending) this.projectRun = {};
      return;
    }
    const run = this.projectRun;
    if (event.type === "tool_execution_end" && (run.source === "request" || run.source === "followUp")
      && (event.toolName === "spawn" || event.toolName === "spawn_control")
      && object(event.result) && object(event.result.details) && typeof event.result.details.noticeAttemptId === "string") {
      this.projectSpawnAttempts.add(event.result.details.noticeAttemptId);
    }
    if (event.type !== "message_end") return;
    const { message } = event;
    if (message.role === "user") {
      if (run.source === "request" && !this.projectReply) {
        this.projectReply = run.stop && run.text ? { outcome: "completed", text: reportText(run.text) }
          : { outcome: "aborted", text: "The coordinator's turn was interrupted by a user message." };
      }
      run.source = "user";
      // The coordinator's settled reply need not wait for the user's run.
      if (!this.activeSubagents && !this.activity().runningCommands) this.host?.projectThreads.answered(this.id, this.projectReply);
    } else if (message.role === "custom" && object(message.details)) {
      const { details } = message;
      if (message.customType === PROJECT_MESSAGE && typeof details.id === "string" && !this.stoppedProjectMessages.has(details.id)) {
        if (run.source === "user") this.projectReply ??= { outcome: "aborted", text: "The coordinator's message arrived during a user turn." };
        else this.projectRun = { source: "request", stopped: run.stopped };
      } else if ((message.customType === "spawn_event" || this.record.check && message.customType === "ubipi-bash-completion") && !run.source) {
        // A check has no other work, so whatever follows from its commands and subagents belongs to its result.
        const attributable = this.projectReply && (this.record.check || typeof details.noticeAttemptId === "string" && this.projectSpawnAttempts.has(details.noticeAttemptId));
        run.source = attributable ? "followUp" : "other";
      }
    } else if (message.role === "assistant" && (run.source === "request" || run.source === "followUp")) {
      const text = assistantText(message.content);
      if (text) { run.text = text; run.error = undefined; }
      run.stop = message.stopReason === "stop";
      run.error ??= message.errorMessage;
    }
  }

  private finishProjectRun(): void {
    const { source, text, error, stopped } = this.projectRun, outcome = this.conversation.turnOutcome;
    if (!outcome || (source !== "request" && source !== "followUp")) return;
    const ending = outcome === "aborted" && stopped ? `The user stopped the thread before it ${text ? "finished" : "answered"}.` : error && `Error: ${error}`;
    const result = [text, ending].filter(Boolean).join("\n\n");
    if (this.projectReply) this.projectReply = { ...this.projectReply, text: appendReportText(this.projectReply.text, result) };
    else if (source === "request") this.projectReply = { outcome, text: reportText(result) };
  }

  /** Aborts at the user's next Stop. */
  get stopSignal(): AbortSignal { return this.turnStop.signal; }

  get id(): string { return this.record.id; }
  get parentThreadId(): string | undefined { return this.record.parentThreadId; }
  get role(): CatalogThread["role"] { return this.record.role; }
  get name(): string | undefined { return this.conversation.threadState?.sessionName; }
  get processJobId(): string | undefined { return this.threadProcess?.jobId; }
  get commandsUnconfirmed(): boolean { return this.exit?.descendantsUnresolved === true; }
  get finished(): boolean { return this.done && !this.lifecyclePending; }
  /** A client shows it, or did until a moment ago and may only have lost its connection. */
  get viewed(): boolean { return this.viewers.size > 0 || performance.now() - this.lastViewed < REOPEN_MS; }
  /** Reopening the thread must not hide that a client just had it open. */
  keepViewed(previous: OwnedThread): void { this.lastViewed = previous.viewers.size ? performance.now() : previous.lastViewed; }
  get recoverable(): boolean { return !this.stopRequested && !this.error && !this.done; }

  snapshot(): OwnedThreadSnapshot {
    return { ...this.ownerState(), sequence: this.sequence, preview: structuredClone(this.preview), conversation: this.conversation.snapshot(), conversationRevisions: this.conversation.sectionRevisions(),
      commands: this.catalog.recentCommands(this.id), acceptedQueue: this.queueSnapshot() };
  }

  snapshotSince(known?: SnapshotCursor): OwnedThreadSnapshot | OwnedThreadPatch {
    // Never reuse sections across a service or runtime replacement.
    if (!known || known.threadId !== this.id || known.serviceEpoch !== this.catalog.epoch || known.runtimeRevision !== this.runtimeRevision) return this.snapshot();
    return { ...this.ownerState(), sequence: this.sequence, preview: structuredClone(this.preview), conversationSections: this.conversation.changedSections(known.conversationRevisions, known.historyDelta === true),
      conversationRevisions: this.conversation.sectionRevisions(), commands: this.catalog.recentCommands(this.id), acceptedQueue: this.queueSnapshot() };
  }

  /** Only a file-stable, authoritative history baseline may cross owner replacement. */
  retainedTranscript(): { preview: FrontendHistory; version: string; piSessionId: string } | undefined {
    if (!this.finished || !this.retainedHistory) return;
    const { messages, messageKeys, omittedMessages, historyRevision } = this.conversation.snapshot();
    if (historyRevision !== this.retainedHistory.historyRevision) return;
    return { preview: { messages, messageKeys, omittedMessages }, version: this.retainedHistory.version, piSessionId: this.record.piSessionId };
  }

  private async loadPreview(): Promise<void> {
    const generation = this.previewGeneration;
    const check = () => {
      const record = this.catalog.get(this.id);
      if (generation !== this.previewGeneration || this.phase !== "initializing" || this.conversation.hydrated
        || record.deleted || record.archived || record.piSessionId !== this.record.piSessionId) {
        throw new CommandError("stale_runtime", "Preview context changed");
      }
    };
    try {
      check();
      await this.catalog.validateSessionFile(this.id);
      const sessionFile = this.catalog.sessionFile(this.id);
      const version = fingerprint(await lstat(sessionFile, { bigint: true }));
      check();
      const retained = this.previousTranscript;
      const preview = retained?.piSessionId === this.record.piSessionId && retained.version === version ? retained.preview
        : await savedHistoryPreview({ sessionFile, cwd: this.record.cwd, workspaceRoot: this.record.cwd,
          workspacesRoot: join(this.catalog.root, "workspaces"), tempRoot: tmpdir(), skillPaths: [], liveOutputPaths: [], check }, !!this.parentThreadId);
      if (!preview || fingerprint(await lstat(sessionFile, { bigint: true })) !== version) return;
      check();
      this.preview = preview;
      this.changed();
    } catch { /* Preview failure never changes startup, authority or its outcome. */ }
  }

  /** No thread, queued text, interaction contents or control secrets. */
  summary(): OwnedThreadSummary {
    const state = this.conversation.threadState;
    const pendingInteractions = this.threadProcess?.pendingInteractionCount ?? 0;
    const model = this.conversation.status("ubipi-model-readiness") === "unavailable" ? undefined : state?.model;
    return { ...this.activity(pendingInteractions > 0), sequence: this.sequence, phase: this.phase, runtimeRevision: this.runtimeRevision, controller: this.control.snapshot(), pendingInteractions,
      accessMode: this.conversation.status("ubipi-access-mode")?.match(/^Mode: (\w+)$/)?.[1],
      integrationMode: this.conversation.status("ubipi-merge-mode")?.match(/^Merge: ([\w-]+)$/)?.[1],
      reviewMode: this.conversation.status("ubipi-review-mode")?.match(/^Review: (\w+)$/)?.[1],
      cwd: this.workspace?.cwd ?? this.record.cwd,
      editing: Array.isArray(this.workspace?.repositories) ? this.workspace.repositories.flatMap(r =>
        object(r) && typeof r.id === "string" && typeof r.name === "string" ? [r.name] : []) : undefined,
      project: typeof this.workspace?.project === "string" ? this.workspace.project : undefined,
      ...(model ? { model: { provider: model.provider, id: model.id }, thinkingLevel: state?.thinkingLevel } : {}),
      ...(state ? { piState: { isStreaming: state.isStreaming, isCompacting: state.isCompacting, pendingMessageCount: state.pendingMessageCount } } : {}) };
  }

  /** Capture and registration run in one synchronous turn with event reduction.
   * No cursor replay: effects before this watermark are deliberately absent.
   */
  subscribe(label = "Interface", known?: SnapshotCursor): ThreadSubscription {
    if (this.discarding) throw new CommandError("thread_unavailable", "Unused window is closing");
    if (this.viewers.size >= 32) throw new Error("Thread viewer limit exceeded");
    if (typeof label !== "string" || !label.trim() || Buffer.byteLength(label) > 256) throw new CommandError("invalid_command", "Invalid attachment label");
    const id = randomUUID();
    const initial = this.snapshotSince(known);
    if (!this.viewers.size && initial.teamMessageable !== undefined) this.publishedTeamMessageable = initial.teamMessageable;
    const subscription = new ThreadSubscription(id, initial, () => {
      this.viewers.delete(subscription);
      this.lastViewed = performance.now();
      this.control.detach(id);
      this.discardIfUnused();
    }, (update) => {
      if (update.effect && !this.validOffer(id, update)) delete update.effect;
      if (update.closeFrontend?.attachmentId !== id) delete update.closeFrontend;
      return update;
    });
    this.viewers.add(subscription);
    this.control.attach(id, label);
    return subscription;
  }

  private discardIfUnused(): void {
    if (this.host?.shutdownStarted || this.serviceStopping || this.viewers.size || this.discarding || !this.catalog.get(this.id).provisional) return;
    const decision = this.admission.then(() => {
      if (this.serviceStopping || this.viewers.size || this.discarding || !this.catalog.get(this.id).provisional) return false;
      // The same admission lane owns acceptance and this irreversible fence.
      this.discarding = true;
      this.requestStop();
      return true;
    });
    this.admission = decision.then(() => undefined, () => undefined);
    const cleanup = decision.then(async (discard) => {
      if (!discard) return;
      this.lifecyclePending = true;
      this.lifecycle = cleanup;
      try {
        await this.running;
        if (this.cleanupError || this.exit?.descendantsUnresolved) throw this.cleanupError ?? new Error("Some of its processes may still be running");
        await this.catalog.discardUnused(this.id);
      } finally { this.lifecyclePending = false; }
    }).catch((error: unknown) => this.commandFailure(error));
  }

  /** Recheck after any async delay. Returns live recipient-bound data, never
   * authority to overwrite a draft. The frontend must also recheck local context. */
  inspectEffect(attachmentId: string, token: string, update: OwnedThreadUpdate): FrontendEffect | undefined {
    if (!this.validOffer(attachmentId, update, token)) return;
    return structuredClone(this.offers.get(update.effect!.id)!.offer.data);
  }

  private validOffer(attachmentId: string, update: OwnedThreadUpdate, token?: string): boolean {
    const effect = update.effect;
    if (!effect || update.threadId !== this.id || update.serviceEpoch !== this.catalog.epoch
      || update.runtimeRevision !== this.runtimeRevision) return false;
    const stored = this.offers.get(effect.id);
    if (!stored || stored.revision !== this.runtimeRevision || stored.offer.recipient.attachmentId !== attachmentId
      || !this.control.matches(attachmentId, stored.offer.recipient.grantId, token)) return false;
    try {
      this.catalog.assertExecutionAllowed();
      this.checkIdentity();
      const runtime = this.threadProcess?.interactionRuntime();
      const notification = stored.offer.data.type === "notification";
      return (this.phase === "ready" || notification && this.phase === "initializing") && !this.stopRequested && !this.exit
        && (notification || this.usableWorkspace()) && runtime?.active === true && runtime.id === stored.offer.runtimeId && runtime.cwd === stored.offer.cwd;
    } catch { return false; }
  }

  private offerEffect(data: FrontendEffect): void {
    // Delayed operation effects belong to its initiator, not whoever took over
    // while a confirmation/summary was pending. Never retarget them to a viewer.
    const active = this.bundled ?? this.bundledInterrupt;
    // History restores input through its correlated completion receipt only.
    if (active?.operation === "history.navigate" && data.type === "editor_text") return;
    const recipient = active ? active.recipient : this.turnRecipient !== undefined ? this.turnRecipient ?? undefined : this.control.current();
    // Native input can be transformed/handled or consumed inside Pi's existing
    // run without an attributed dispatch. Never guess which grant owns its
    // uncorrelated effects, even while an unrelated bundled operation is active.
    if (this.mainEffectsAmbiguous) return;
    if (active && (data.type === "notification" || data.type === "editor_text") && this.turnRecipient !== undefined
      && active.recipient?.grantId !== this.turnRecipient?.grantId && (!this.conversation.executionSettled || this.queueFlight?.dispatched)) return;
    const runtime = this.threadProcess?.interactionRuntime();
    if (!recipient || !runtime?.active) return;
    const offer: EffectOffer = { id: randomUUID(), policy: "recipient_bound", source: "owned_pi_stream",
      recipient: { attachmentId: recipient.attachmentId, grantId: recipient.grantId }, runtimeId: runtime.id, cwd: runtime.cwd, data };
    const bytes = Buffer.byteLength(JSON.stringify(offer));
    if (bytes > 2 * 1024 * 1024) return;
    while (this.offers.size >= 128 || this.offerBytes + bytes > 4 * 1024 * 1024) {
      const oldest = this.offers.keys().next().value!;
      this.offerBytes -= this.offers.get(oldest)!.bytes;
      this.offers.delete(oldest);
    }
    this.offers.set(offer.id, { revision: this.runtimeRevision, offer, bytes });
    this.offerBytes += bytes;
    const update = { threadId: this.id, serviceEpoch: this.catalog.epoch, runtimeRevision: this.runtimeRevision, sequence: this.sequence + 1, effect: offer };
    if (this.validOffer(recipient.attachmentId, update)) this.publish({ effect: offer });
  }

  /** Secrets are returned only to the holding attachment, never in events. */
  controlGrant(attachmentId: string): ControlGrant | undefined { return this.control.grantFor(attachmentId); }

  /** Connection liveness only: never a durable command or a grant acquisition. */
  heartbeat(attachmentId: string, controlToken: string, reservationId?: string): { reservationCurrent: boolean } {
    this.control.heartbeat(attachmentId, controlToken);
    if (reservationId) {
      try { this.reservations.renew(reservationId, this.control.current()!); }
      catch (error) {
        if (error instanceof CommandError && error.code === "reservation_expired") return { reservationCurrent: false };
        throw error;
      }
    }
    return { reservationCurrent: true };
  }

  /** Viewing is runtime-local, monotonic, and authorized by the current controller. */
  responseViewed(attachmentId: string, token: string, serviceEpoch: string, runtimeRevision: number, completionSeq: number): void {
    if (serviceEpoch !== this.catalog.epoch) throw serverRestarted();
    if (runtimeRevision !== this.runtimeRevision) throw new CommandError("stale_runtime", "Thread runtime changed");
    const controller = this.control.current();
    if (!controller || !this.control.matches(attachmentId, controller.grantId, token)) {
      throw new CommandError("control_revoked", "Viewing acknowledgement requires current thread control");
    }
    if (!Number.isSafeInteger(completionSeq) || completionSeq < 1 || completionSeq > this.conversation.completedTurns) {
      throw new CommandError("invalid_command", "Invalid viewed completion");
    }
    if (completionSeq <= this.viewedCompletionSeq) return;
    this.viewedCompletionSeq = completionSeq;
    this.changed();
  }

  commandStatus(serviceEpoch: string, id: string): CommandReceipt | { status: "unknown" } {
    const receipt = this.catalog.commandStatus(serviceEpoch, id);
    return receipt?.threadId === this.id ? receipt : { status: "unknown" };
  }

  /** Only the connection that allocated this window may submit before startup.
   * Acceptance owns the text/settings even if that connection immediately leaves. */
  submitWindow(input: Record<string, unknown>, attachmentId: string): Promise<CommandReceipt> {
    if (input.serviceEpoch !== this.catalog.epoch) throw serverRestarted();
    if (!validPromptText(input.text) || !validStartupSettings(input.settings)) throw new CommandError("invalid_command", "Invalid window submission");
    if (this.admitting >= 128) throw new CommandError("command_limit", "This thread has too many pending requests. Try again in a moment.");
    const text = input.text.trim(), settings = structuredClone(input.settings);
    const fingerprint = createHash("sha256").update(JSON.stringify([this.id, this.catalog.epoch, "window.submit", text,
      STARTUP_OPERATIONS.map((operation) => settings[operation] ?? null)])).digest("hex");
    this.admitting++;
    const task = this.admission.then(async () => {
      const existing = this.catalog.commandRecord(this.catalog.epoch, String(input.id));
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new CommandError("command_conflict", "Command ID was used for another mutation");
        return existing.receipt;
      }
      this.control.attached(attachmentId);
      const controller = this.control.current();
      if (controller && controller.attachmentId !== attachmentId) throw new CommandError("control_claimed", "Another attachment controls this window");
      this.checkRunning();
      this.assertPromptAllowed();
      if (!this.catalog.get(this.id).provisional) throw new CommandError("thread_busy", "Window already accepted work; review before submitting again");
      const item: AcceptedQueueItem = { id: randomUUID(), revision: 1, serviceEpoch: this.catalog.epoch,
        runtimeRevision: this.runtimeRevision, text, status: "queued", startup: settings, timeline: { afterMessage: null } };
      const receipt: CommandReceipt = { id: String(input.id), threadId: this.id, serviceEpoch: this.catalog.epoch,
        runtimeRevision: this.runtimeRevision, operation: "prompt.submit", status: "completed",
        result: { queueItemId: item.id, queueItemRevision: 1, queueItemText: text } };
      // No liveness recheck after commitment: a close ordered behind acceptance
      // must retain the thread, not retract already accepted text.
      await this.catalog.reserveCommand({ fingerprint, receipt }, [...this.catalog.queue(this.id), item], () => this.assertPromptAllowed());
      if (controller) this.queueRecipients.set(item.id, controller);
      this.publish({ command: receipt });
      this.queueChanged();
      return structuredClone(receipt);
    });
    this.admission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.admitting--; });
  }

  /** Resolve acceptance independently from eventual outcome. The short admission
   * lane serializes authorization/reservation, not a blocking abort or dialog.
   */
  async command(input: ThreadCommand, admission?: () => void): Promise<CommandReceipt> {
    const command = threadCommand(input);
    if (this.parentThreadId && !command.operation.startsWith("control.") && command.operation !== "team.message")
      throw new CommandError("thread_unavailable", "Subagent threads accept only directed messages");
    if (command.threadId !== this.id) return Promise.reject(new CommandError("invalid_command", "Command targets another thread"));
    if (command.serviceEpoch !== this.catalog.epoch) return Promise.reject(serverRestarted());
    if (command.operation === "team.message") {
      if (!this.parentThreadId || command.payload.id !== this.id) throw new CommandError("invalid_command", "Message must address the attached subagent");
      return this.admitCommand(command, admission);
    }
    if (this.parentThreadId) {
      const parent = this.host?.lookup(this.parentThreadId);
      if (!parent) throw new CommandError("thread_unavailable", "Parent thread is unavailable");
      return parent.admitCommand(command, admission, this);
    }
    return this.admitCommand(command, admission);
  }

  // Serialize a subagent intervention with other operations on the parent thread.
  // The viewer grant, command identity and receipt still belong to the subagent.
  private admitCommand(command: ThreadCommand, admission?: () => void, sender: OwnedThread = this): Promise<CommandReceipt> {
    if (this.admitting >= 128) return Promise.reject(new CommandError("command_limit", "This thread has too many pending requests. Try again in a moment."));
    this.admitting++;
    const task = this.admission.then(async () => {
      admission?.();
      sender.control.attached(command.attachmentId);
      const fingerprint = commandFingerprint(command);
      const existing = this.catalog.commandRecord(command.serviceEpoch, command.id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new CommandError("command_conflict", "Command ID was used for a different mutation");
        return existing.receipt;
      }
      sender.control.authorize(command);
      const recipient = sender.control.snapshot();
      let checkSubagent: (() => unknown) | undefined;
      if (sender !== this) {
        if (command.runtimeRevision !== sender.runtimeRevision) throw new CommandError("stale_runtime", "Subagent runtime changed");
        if (command.operation !== "control.release") checkSubagent = this.host!.teamMember(this, sender).check;
      }
      const revision = sender === this ? command.runtimeRevision : this.runtimeRevision;
      const threadProcess = this.commandRuntime(revision);
      const authorizeTeam = () => {
        admission?.();
        sender.control.authorize(command);
        this.commandRuntime(revision, threadProcess);
      };
      const teamDelivery = command.operation === "team.message" ? this.host?.prepareUserTeamMessage(this, command, authorizeTeam) : undefined;
      if (command.operation === "team.message" && !teamDelivery) throw new CommandError("thread_unavailable", "Team is unavailable");
      if (this.bundled?.operation === "thread.handoff" && !command.operation.startsWith("control.")
        && !command.operation.startsWith("interaction.")
        && !["turn.abort", "thread.kill", "queue.release"].includes(command.operation)) {
        throw new CommandError("thread_busy", "Handoff in progress; retry after it finishes", "not_sent");
      }
      if (command.operation === "prompt.submit") this.assertPromptAllowed();
      // Side chats would otherwise turn an unused window into accepted work.
      if (command.operation.startsWith("side.") && this.catalog.get(this.id).provisional) {
        throw new CommandError("thread_busy", "Side chat is available after the first main message", "not_sent");
      }
      if ((this.startupPending || this.catalog.queue(this.id).some((item) => item.status === "queued" && item.startup !== undefined))
        && !command.operation.startsWith("control.") && !command.operation.startsWith("interaction.")
        // Prompts for a new thread queue until its settings are applied.
        && !(command.operation === "prompt.submit" && this.initialSettings)
        && !["turn.abort", "thread.kill"].includes(command.operation)) throw new CommandError("thread_busy", "First prompt settings are being applied; retry after startup");
      const rename = command.operation === "thread.rename" ? this.prepareRename(command, threadProcess) : undefined;
      if (this.bundled && contextOperation(this.bundled.operation) && ["prompt.submit", "queue.edit"].includes(command.operation)) throw new CommandError("thread_busy", "History transition pending; retain text and review after arrival");
      if (isNative(command)) this.assertNativeReady();
      const bundled = isBundled(command) ? this.prepareBundled({ ...command, runtimeRevision: revision }, threadProcess) : undefined;
      if (command.operation === "thread.restart") this.assertBashIdle();
      if ((command.operation === "thread.restart" || command.operation === "thread.kill") && this.lifecyclePending) throw new CommandError("thread_busy", "Thread lifecycle operation pending");
      if (command.operation === "interaction.respond" || command.operation === "interaction.cancel") this.interactionResponse(command);
      const receipt: CommandReceipt = { id: command.id, threadId: sender.id, serviceEpoch: this.catalog.epoch,
        runtimeRevision: command.runtimeRevision, operation: command.operation, status: "accepted" };
      if (isNative(command)) {
        if ("text" in command.payload) receipt.result = { submittedText: command.payload.text };
      }
      if (command.operation === "side.prompt") receipt.result = { submittedText: command.payload.text };
      if (bundled?.operation === "bash.join") receipt.result = { waitId: bundled.invocationId };
      const queue = this.prepareQueueCommand(command, receipt);
      try {
        await this.catalog.reserveCommand({ fingerprint, receipt }, queue, () => {
          if (teamDelivery) authorizeTeam();
          else admission?.();
          checkSubagent?.();
          if (command.operation === "prompt.submit") this.assertPromptAllowed();
          if (isNative(command)) this.assertNativeTransitionAllowed();
        });
      } catch (error) {
        if (!(error instanceof CommandError)) this.commandFailure(error);
        throw error;
      }
      // Install only after the queue mutation committed. Capture authority before
      // that await: detach/expiry during persistence must not rebind accepted work.
      const itemId = receipt.result?.queueItemId;
      if (itemId && (command.operation === "prompt.submit" || command.operation === "queue.edit") && recipient) this.queueRecipients.set(itemId, recipient);
      if (itemId && command.operation === "queue.remove") this.queueRecipients.delete(itemId);
      if (this.settingsError && ["prompt.submit", "model.set"].includes(command.operation)) {
        this.settingsError = undefined;
        this.changed();
      }
      if (rename) this.rename = rename;
      if (bundled) {
        if (bashOperation(bundled.operation)) this.bashFlights.set(bundled.invocationId, bundled);
        else if (this.bundled) this.bundledInterrupt = bundled;
        else this.bundled = bundled;
      }
      sender.publish({ command: receipt, ...(this.bundled === bundled && busyOperation(bundled) ? { owner: sender.ownerState() } : {}) });
      // Control effects are ordered before the next admission. A lost takeover
      // acknowledgment can never cause a duplicate to steal control again.
      if (command.operation.startsWith("control.")) {
        let error: unknown;
        try { this.commandRuntime(revision); checkSubagent?.(); sender.control.apply(command); }
        catch (failure) { error = failure; }
        this.trackCommand(sender.finishCommand(receipt, error));
      } else if (command.operation === "prompt.submit" || command.operation.startsWith("queue.")) {
        let error: unknown;
        try {
          if (queue) {
            if (command.operation === "queue.remove") this.reservations.releaseItem(command.payload.itemId);
            this.queueChanged();
          } else {
            // Reservations are ephemeral authority, unlike already accepted text.
            // A detach during the durable admission must not resurrect a pause.
            this.commandRuntime(command.runtimeRevision);
            this.control.authorize(command);
            if (command.operation === "queue.reserve") {
              const reservation = this.reservations.reserve(command.payload.itemId, this.control.snapshot()!);
              receipt.result = { reservationId: reservation.id };
            } else if (command.operation === "queue.release") {
              this.reservations.assertCurrent(command.payload.reservationId);
              this.reservations.clear();
            }
          }
        } catch (failure) { error = failure; }
        this.trackCommand(this.finishCommand(receipt, error));
      } else if (command.operation === "thread.kill" || command.operation === "thread.restart") {
        this.lifecyclePending = true;
        // Not in commands: stop drains that set, so awaiting stop inside it
        // would wait for itself. The lifecycle receipt is finalized afterward.
        this.lifecycle = this.executeLifecycle(command, receipt).catch((error: unknown) => this.commandFailure(error));
      } else if (teamDelivery) {
        this.trackCommand(teamDelivery().then(() => { receipt.result = { changed: true }; return this.finishCommand(receipt); },
          error => this.finishCommand(receipt, error)));
      } else if (command.operation === "workspace.review.save" || command.operation === "workspace.review.stage"
        || command.operation === "workspace.review.unstage" || command.operation === "workspace.review.restore") this.trackCommand(this.editReview(command, receipt, admission));
      else if (bundled) this.trackCommand(this.executeBundled(receipt, bundled, sender));
      else if (isNative(command)) {
        this.nativePending++;
        const task = this.executeNative(command, receipt);
        if (command.operation === "followUp.submit") this.nativeQueueCommands.add(task);
        this.trackCommand(task.finally(() => this.nativeQueueCommands.delete(task)));
      } else if (rename) this.trackCommand(this.executeRename(receipt, rename));
      else this.trackCommand(this.executeCommand(command, receipt));
      return structuredClone(receipt);
    });
    this.admission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.admitting--; });
  }

  /** Management admission shares ordering and receipts, but never touches controller grants. */
  manage(input: ManagementCommand, admission?: () => void): Promise<CommandReceipt> {
    if (this.parentThreadId) throw new CommandError("thread_unavailable", "Manage this subagent through its parent thread");
    const command = managementCommand(input);
    if (command.threadId !== this.id) throw new CommandError("invalid_command", "Management targets another thread");
    if (command.serviceEpoch !== this.catalog.epoch) throw serverRestarted();
    if (this.admitting >= 128) throw new CommandError("command_limit", "This thread has too many pending requests. Try again in a moment.");
    this.admitting++;
    const task = this.admission.then(async () => {
      admission?.();
      const fingerprint = managementFingerprint(command);
      const existing = this.catalog.commandRecord(command.serviceEpoch, command.id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new CommandError("command_conflict", "Command ID was used for another mutation");
        return existing.receipt;
      }
      const threadProcess = this.commandRuntime(command.runtimeRevision);
      if ((this.startupPending || this.catalog.queue(this.id).some((item) => item.status === "queued" && item.startup !== undefined))
        && command.operation !== "thread.kill" && command.operation !== "turn.abort") throw new CommandError("thread_busy", "First prompt settings are being applied; retry after startup");
      if (this.lifecyclePending) throw new CommandError("thread_busy", "Thread lifecycle operation pending");
      const bundled = command.operation !== "thread.kill" && command.operation !== "turn.abort" ? this.prepareBundled(command, threadProcess) : undefined;
      const receipt: CommandReceipt = { id: command.id, threadId: this.id, serviceEpoch: this.catalog.epoch,
        runtimeRevision: command.runtimeRevision, operation: command.operation, authority: "management", status: "accepted" };
      let closeAttachment: string | undefined;
      try {
        await this.catalog.reserveCommand({ fingerprint, receipt }, undefined, () => {
          admission?.();
          if (command.operation === "thread.kill") closeAttachment = this.control.current()?.attachmentId;
        });
      } catch (error) { if (!(error instanceof CommandError)) this.commandFailure(error); throw error; }
      if (bundled) this.bundled = bundled;
      this.publish({ command: receipt, ...(busyOperation(bundled) ? { owner: this.ownerState() } : {}) });
      if (command.operation === "thread.kill") {
        this.lifecyclePending = true;
        this.lifecycle = this.executeLifecycle(command, receipt, closeAttachment).catch((error: unknown) => this.commandFailure(error));
      } else if (command.operation === "turn.abort") this.trackCommand(this.executeCommand(command, receipt));
      else if (bundled) this.trackCommand(this.executeBundled(receipt, bundled));
      return structuredClone(receipt);
    });
    this.admission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.admitting--; });
  }

  private queueSnapshot(): AcceptedQueueSnapshot {
    const items = this.catalog.queue(this.id);
    const flight = this.queueFlight;
    const item = flight && items.find((item) => item.id === flight.itemId);
    if (item?.timeline && flight?.observedMessage) item.timeline.observedMessage = flight.observedMessage;
    return { items, reservation: this.reservations.snapshot() };
  }

  private queueChanged(): void {
    const snapshot = this.queueSnapshot();
    const pending = new Set(snapshot.items.filter(item => item.status !== "failed"
      && item.serviceEpoch === this.catalog.epoch).map(item => item.id));
    for (const id of this.queueRecipients.keys()) if (!pending.has(id)) this.queueRecipients.delete(id);
    this.publish({ acceptedQueue: snapshot, owner: this.ownerState() });
    this.scheduleQueue();
  }

  /** Queue mutation and ID reservation share one catalog commit. The receipt
   * completes ownership/editing, not delivery to Pi or an agent turn. */
  private prepareQueueCommand(command: ThreadCommand, receipt: CommandReceipt): AcceptedQueueItem[] | undefined {
    const items = this.catalog.queue(this.id);
    if (command.operation === "prompt.submit") {
      const item: AcceptedQueueItem = { id: randomUUID(), revision: 1, serviceEpoch: this.catalog.epoch,
        runtimeRevision: command.runtimeRevision, text: command.payload.text.trim(), status: "queued",
        timeline: this.conversation.timelineAnchor };
      items.push(item);
      // Pi publishes message_end before appending history. Keep a recoverable
      // copy after live queue handoff; receipt data never authorizes replay.
      receipt.result = { queueItemId: item.id, queueItemRevision: item.revision, queueItemText: item.text };
      return items;
    }
    if (command.operation === "queue.edit" || command.operation === "queue.remove" || command.operation === "queue.reserve") {
      const item = editableItem(items, command.payload.itemId, command.payload.expectedRevision);
      if (command.operation === "queue.reserve") return;
      if (command.operation === "queue.remove") items.splice(items.indexOf(item), 1);
      else if (command.operation === "queue.edit") {
        item.text = command.payload.text.trim();
        if (!item.timeline || item.serviceEpoch !== this.catalog.epoch || item.runtimeRevision !== command.runtimeRevision || item.timeline.observedMessage) {
          item.timeline = this.conversation.timelineAnchor;
        }
        item.status = "queued";
        delete item.startup;
        item.error = undefined;
        item.serviceEpoch = this.catalog.epoch;
        item.runtimeRevision = command.runtimeRevision;
        item.revision++;
      }
      receipt.result = { queueItemId: item.id, queueItemRevision: item.revision,
        ...(command.operation === "queue.edit" ? { queueItemText: item.text } : {}) };
      return items;
    }
    if (command.operation === "queue.release") this.reservations.assertCurrent(command.payload.reservationId);
  }

  private scheduleQueue(): void {
    if (this.done) return;
    if (this.queueScheduled) { this.queueAgain = true; return; }
    this.queueScheduled = true;
    // Same lane as edit/remove admission. Do not hold it across a Pi response:
    // extension input hooks may wait on an interaction or control transfer.
    const task = this.admission.then(() => this.pumpQueue());
    this.admission = task.then(() => undefined, () => undefined);
    void task.catch((error: unknown) => this.commandFailure(error)).finally(() => {
      this.queueScheduled = false;
      if (this.queueAgain) { this.queueAgain = false; this.scheduleQueue(); }
    });
  }

  private assertPromptAllowed(): void {
    if (this.threadProcess?.interactionCount) {
      throw new CommandError("thread_busy", "Resolve the pending action before sending a message; text was not sent", "not_sent");
    }
  }

  private queueCanDispatch(): boolean {
    return !this.threadProcess?.interactionCount && !this.stopRequested && !this.error && !this.exit && this.phase === "ready" && this.usableWorkspace()
      && !this.bashTransitionToken && !this.lifecyclePending
      && !this.startupPending && !this.projectMessageStarting && !this.aborting && !this.rename && !this.nativePending && !this.bundled && !this.bundledInterrupt && !this.queueRunPending
      && this.queueBusyRevision !== this.runtimeRevision && !this.conversation.continuationPending && this.conversation.executionSettled;
  }

  private async pumpQueue(): Promise<void> {
    if (this.stopRequested || this.error || this.exit) return;
    const items = this.catalog.queue(this.id);
    const flight = this.queueFlight;
    if (flight) {
      const item = items.find((item) => item.id === flight.itemId);
      if (!item || item.status !== "sending") throw new Error("Accepted queue lost its sending item");
      const stale = item.runtimeRevision !== this.runtimeRevision;
      const outcome = flight.outcome;
      // A slash handler can publish a new context before acknowledging handling.
      if (item.text.startsWith("/") && !outcome) return;
      if (!stale && (!outcome || !("error" in outcome) && outcome.disposition !== "handled" && !flight.observedMessage && !flight.settled)) return;
      if (item.timeline && flight.observedMessage) item.timeline.observedMessage = flight.observedMessage;
      if (outcome && !("error" in outcome) && outcome.disposition === "handled") {
        // A command may intentionally change runtime/history without a user message.
        items.splice(items.indexOf(item), 1);
        this.queueRunPending = false;
      } else if (stale) {
        item.status = "failed"; item.revision++;
        item.error = { code: "stale_runtime", message: "Runtime changed during prompt delivery; inspect the thread before editing/resubmitting" };
        this.queueRunPending = false;
      } else if (outcome && "error" in outcome) {
        const error = outcome.error;
        // Pi can start a continuation before we see agent_start. Only this explicit
        // preflight rejection confirms that a dispatched prompt wasn't accepted.
        const busy = error instanceof PiCommandError && error.outcome === "rejected"
          && error.message === "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.";
        if (busy) {
          // Don't immediately resend against the same idle snapshot. Refresh in
          // case agent_settled already arrived while the rejection was in flight.
          this.queueBusyRevision = this.runtimeRevision;
          this.scheduleRefresh();
        }
        const deferred = busy || error instanceof QueueDeferred;
        item.status = deferred ? "queued" : "failed";
        item.revision++;
        item.error = deferred ? undefined : queueError(error);
      } else if (outcome && outcome.disposition === "started" && !flight.observedMessage) {
        item.status = "failed"; item.revision++;
        item.error = { code: "delivery_uncertain", message: "Pi settled without an observed user message; review before editing/resubmitting" };
      } else items.splice(items.indexOf(item), 1);
      await this.catalog.replaceQueue(this.id, items);
      this.queueFlight = undefined;
      this.queueChanged();
    }
    // Pending prompts belong to the live thread, but never replay across service restarts.
    let changed = false;
    for (const item of items) {
      if (item.status !== "queued" || item.serviceEpoch === this.catalog.epoch) continue;
      item.status = "failed"; item.revision++;
      item.error = { code: "stale_runtime", message: "Accepted prompt targets a replaced context; review before editing/resubmitting" };
      this.reservations.releaseItem(item.id);
      changed = true;
    }
    if (changed) { await this.catalog.replaceQueue(this.id, items); this.queueChanged(); }
    if (!this.queueCanDispatch() || items.some((item) => item.status === "sending")) return;
    const item = items.find((item) => item.status === "queued");
    if (!item || this.reservations.blocks(item.id)) return;
    if (item.startup !== undefined) {
      this.startupPending = true;
      this.trackCommand(this.prepareWindowPrompt(item).finally(() => { this.startupPending = false; this.scheduleQueue(); }));
      return;
    }
    item.runtimeRevision = this.runtimeRevision;
    const threadProcess = this.commandRuntime(item.runtimeRevision);
    item.status = "sending"; item.revision++;
    await this.catalog.replaceQueue(this.id, items);
    const next: NonNullable<OwnedThread["queueFlight"]> = { itemId: item.id, recipient: this.queueRecipients.get(item.id),
      dispatched: false, settled: false };
    this.queueFlight = next;
    this.queueChanged();
    this.trackCommand((async () => {
      try {
        const response = await threadProcess.request({ type: "prompt", message: item.text }, () => {
          this.commandRuntime(item.runtimeRevision, threadProcess);
          // Readiness/execution can change during fsync or stdin backpressure.
          // A temporary busy gate defers, without retrying a possibly sent write.
          if (!this.queueCanDispatch()) throw new QueueDeferred();
          this.assertReady(item.runtimeRevision);
          next.dispatched = true;
          this.queueRunPending = true;
        });
        if (response.command !== "prompt" || !["started", "handled"].includes(response.data.disposition)) throw new Error("Unexpected accepted queue disposition");
        next.outcome = { disposition: response.data.disposition as "started" | "handled" };
        if (response.data.disposition === "handled" && this.queueFlight === next) this.queueRunPending = false;
      } catch (error) {
        next.outcome = { error };
        if (this.queueFlight === next) this.queueRunPending = false;
      }
      this.scheduleQueue();
    })());
  }

  /** Apply a first message's settings before it is sent. */
  private async applyStartup(sourceId: string, settings: ProjectThreadStartup): Promise<void> {
    // Model first: auto access checks a classifier for the model's provider.
    // STARTUP_OPERATIONS keeps its order for fingerprints; notifications.set is no longer a thread setting.
    for (const operation of ["model.set", "thinking.set", "access.set", "integration.set", "review.set", "workspace.checkout"] as const) {
      const payload = settings[operation];
      if (!payload) continue;
      const setting = { operation, payload } as StartupSetting | Extract<BundledOperation, { operation: "workspace.checkout" }>;
      const revision = this.runtimeRevision, threadProcess = this.commandRuntime(revision);
      const receipt: CommandReceipt = { id: randomUUID(), threadId: this.id, serviceEpoch: this.catalog.epoch,
        runtimeRevision: revision, operation, status: "accepted" };
      const setup = this.admission.then(async () => {
        this.assertReady(revision);
        const bundled = isBundled(setting) ? this.prepareBundled({ ...setting, runtimeRevision: revision }, threadProcess) : undefined;
        const fingerprint = createHash("sha256").update(JSON.stringify([sourceId, revision, operation, payload])).digest("hex");
        await this.catalog.reserveCommand({ fingerprint, receipt });
        if (bundled) this.bundled = bundled;
        return bundled;
      });
      this.admission = setup.then(() => undefined, () => undefined);
      const bundled = await setup;
      if (bundled) await this.executeBundled(receipt, bundled);
      else if (isNative(setting)) {
        this.nativePending++;
        await this.executeNative({ ...setting, runtimeRevision: revision }, receipt);
      }
      const outcome = this.catalog.commandStatus(this.catalog.epoch, receipt.id);
      if (outcome?.status === "completed") {
        if (operation === "workspace.checkout" && !outcome.result?.changed) throw new Undeliverable(outcome.result?.status ?? "The branch could not be checked out");
        continue;
      }
      const message = `Startup setting ${operation} did not complete; inspect its receipt before resubmitting`;
      // Pi or the extension refused the value itself, so another try would end the same way.
      throw outcome?.error && ["pi_rejected", "not_applied"].includes(outcome.error.code) ? new Undeliverable(message) : new CommandError("thread_unavailable", message);
    }
  }

  private async applyInitialSettings(settings: InitialSettings): Promise<void> {
    try { await this.applyStartup(randomUUID(), settings); }
    catch {
      if (this.stopRequested || this.exit) return;
      const model = settings["model.set"];
      const message = `Could not apply the chosen ${model ? `model (${model.provider}/${model.modelId})` : "thinking level"}. Check the model and thinking level before sending a prompt.`;
      // Prompts accepted meanwhile were meant for the chosen model.
      const interrupted = this.admission.then(() => this.interruptQueue("thread_unavailable", message));
      this.admission = interrupted.then(() => undefined, () => undefined);
      await interrupted;
      this.settingsError = message;
    } finally {
      this.initialSettings = undefined;
      this.startupPending = false;
      this.changed();
    }
  }

  private async prepareWindowPrompt(item: AcceptedQueueItem): Promise<void> {
    let error: unknown;
    try {
      // Settings were authorized with the accepted prompt. They must complete
      // without depending on the creator keeping its control grant or window.
      await this.applyStartup(item.id, item.startup!);
      if (this.conversation.status("ubipi-model-readiness") === "unavailable" && !item.text.startsWith("/")) {
        throw new CommandError("thread_unavailable", "Model unavailable; select the intended model before resubmitting");
      }
    } catch (failure) { error = failure; }
    const completion = this.admission.then(async () => {
      const items = this.catalog.queue(this.id), accepted = items.find((entry) => entry.id === item.id);
      if (!accepted || accepted.revision !== item.revision) return;
      delete accepted.startup;
      accepted.revision++;
      accepted.runtimeRevision = this.runtimeRevision;
      accepted.timeline = this.conversation.timelineAnchor;
      if (error) { accepted.status = "failed"; accepted.error = queueError(error); }
      await this.catalog.replaceQueue(this.id, items);
      this.queueChanged();
    });
    this.admission = completion.then(() => undefined, () => undefined);
    await completion;
  }

  private assertRenameReady(action = "Rename"): void {
    if (this.phase !== "ready" || !this.usableWorkspace()) {
      throw new CommandError("thread_unavailable", `${action} requires ready trust/workspace state`);
    }
    if (this.aborting || this.queueFlight || this.queueRunPending || !this.conversation.settled
      || this.threadProcess?.interactionSnapshot().pending.some((item) => !sideInteraction(item.request.title))) {
      throw new CommandError("thread_busy", `${action} requires settled execution without a pending main interaction`);
    }
  }

  private prepareRename(command: ThreadCommand & { operation: "thread.rename" }, threadProcess: PiProcess): RenameFlight {
    if (this.rename || this.nativePending || this.bundled || this.bundledInterrupt) throw new CommandError("thread_busy", "A thread operation is already pending");
    this.assertRenameReady();
    const runtimeId = threadProcess.interactionRuntime()!.id;
    const invocationId = randomUUID();
    const request = { version: 1, invocationId, runtimeId, sessionId: this.record.piSessionId,
      sessionFile: this.catalog.sessionFile(this.id), title: command.payload.title };
    return { threadProcess, revision: command.runtimeRevision, runtimeId, invocationId,
      message: `/${RENAME_COMMAND} ${JSON.stringify(request)}`, dispatched: false };
  }

  private async executeRename(receipt: CommandReceipt, flight: RenameFlight): Promise<void> {
    const outcome = structuredClone(receipt);
    const guard = () => {
      this.commandRuntime(flight.revision, flight.threadProcess);
      this.assertRenameReady();
    };
    try {
      try {
        guard();
        // Discover each time; runtime replacement invalidates both discovery and
        // dispatch. Refuse collisions instead of guessing a suffixed invocation.
        const discovery = await flight.threadProcess.request({ type: "get_commands" }, guard);
        guard();
        if (discovery.command !== "get_commands" || discovery.data.commands.filter((command) =>
          command.name === RENAME_COMMAND && command.source === "extension"
          && command.sourceInfo?.path === join(this.options.appRoot, "pi", "extensions", "auto-title.ts")).length !== 1) {
          throw new CommandError("unsupported_command", "Bundled managed rename capability is missing or ambiguous");
        }
        const response = await flight.threadProcess.request({ type: "prompt", message: flight.message }, () => {
          guard();
          flight.dispatched = true;
        });
        // The result was consumed synchronously at its stdout position, before
        // this promise resumes. handled alone (including input hooks) proves nothing.
        this.commandRuntime(flight.revision, flight.threadProcess);
        if (response.command !== "prompt" || response.data.disposition !== "handled" || !flight.result) {
          throw new Error("Managed rename did not return a correlated terminal result");
        }
        outcome.status = flight.result.status;
        if (flight.result.status === "completed") outcome.result = { title: flight.result.title };
        else outcome.error = { code: flight.result.code, message: flight.result.status === "failed"
          ? "Rename was refused before mutation; review the title and current thread state"
          : "Rename may be partially applied; inspect thread metadata before taking further action" };
      } catch (error) {
        // Only proven-unsent refusals are failed. Once sent, even a native
        // rejection can mean a missing command fell through to ordinary input.
        outcome.status = !flight.dispatched && (error instanceof CommandError
          || error instanceof PiCommandError && error.outcome === "rejected") ? "failed" : "uncertain";
        outcome.error = { code: outcome.status === "failed" && error instanceof CommandError ? error.code : "rename_uncertain",
          message: outcome.status === "failed" ? "Rename was not dispatched; review thread state before retrying"
            : "Pi couldn't confirm the rename. Reopen the thread and check its title before trying again." };
      }
      // An unproven outcome must not reopen dispatch on handled alone. Stop the
      // child conservatively; accepted text remains recoverable for explicit review.
      if (outcome.status === "uncertain") this.commandFailure(new Error(outcome.error!.message));
      // Serialize the terminal commit and gate release with new admission. A
      // status lookup can observe the persisted receipt before this continuation
      // runs; a new command must not then see a completed-but-still-busy rename.
      const completion = this.admission.then(async () => {
        await this.catalog.updateCommand(outcome);
        if (this.rename === flight) this.rename = undefined;
        this.publish({ command: outcome });
      });
      this.admission = completion.then(() => undefined, () => undefined);
      await completion;
    } catch (error) {
      this.commandFailure(error);
      throw error;
    } finally {
      if (this.rename === flight) this.rename = undefined;
      this.scheduleQueue();
    }
  }

  private consumeRenameResult(text: string | undefined): void {
    const flight = this.rename;
    const result = renameResult(text);
    if (!flight?.dispatched || flight.result || result.invocationId !== flight.invocationId
      || result.runtimeId !== flight.runtimeId || result.sessionId !== this.record.piSessionId
      || result.sessionFile !== this.catalog.sessionFile(this.id)) throw new Error("Unmatched managed rename result");
    this.commandRuntime(flight.revision, flight.threadProcess);
    flight.result = result;
  }

  private bashTransitionToken?: string;
  private bashBlockReason(): string | undefined {
    const raw = this.conversation.status("ubipi-bash-jobs");
    if (!raw) return;
    try {
      const counts: unknown = JSON.parse(raw);
      if (!object(counts) || !Number.isSafeInteger(counts.running) || !Number.isSafeInteger(counts.unresolved)
        || Number(counts.running) < 0 || Number(counts.unresolved) < 0) return "Background job status is unavailable.";
      if (Number(counts.running)) return "Background jobs are still running. Wait for them to finish or stop them first.";
      if (Number(counts.unresolved)) return "A background job may still be running. ubipi couldn't confirm that it stopped. Restarting the ubipi service may clear this.";
    } catch { return "Background job status is unavailable."; }
  }
  private assertBashIdle(): void {
    const reason = this.bashBlockReason();
    if (reason) throw new CommandError("thread_busy", reason);
  }
  get workspaceTransitionPending(): boolean {
    return !!this.bashTransitionToken || this.conversation.workspaceTransitionPending || this.workspacePending()
      || !!this.bundled && contextOperation(this.bundled.operation) || this.lifecyclePending;
  }

  private prepareBundled(command: { runtimeRevision: number } & BundledOperation, threadProcess: PiProcess): BundledFlight {
    const bash = bashOperation(command.operation);
    if (bash) {
      const count = [...this.bashFlights.values()].filter(f => f.operation === command.operation).length;
      if (count >= (command.operation === "bash.join" ? 16 : 4)) throw new CommandError("thread_busy", "Bash operation concurrency limit reached");
    }
    if (this.scheduledRun && !this.scheduledMessageSeen && !bash && command.operation !== "spawn.stop") throw new CommandError("thread_busy", "A scheduled check or delivery is in progress");
    if (!bash && this.workspaceTransitionPending) throw new CommandError("thread_busy", "Workspace transition pending; wait for arrival before changing thread settings");
    if (this.record.check && (detachingOperation(command.operation) || command.operation.startsWith("workspace.") && command.operation !== "workspace.checkout")) {
      throw new CommandError("thread_unavailable", "This thread only runs a check. Its worktree is removed afterwards, and nothing from it can be integrated or continued");
    }
    if (this.record.role && detachingOperation(command.operation)) {
      throw new CommandError("thread_unavailable", "A project has one coordinator; it cannot be cloned, forked or handed off");
    }
    if (this.record.role && /^(?:side|workspace)\./.test(command.operation)) {
      throw new CommandError("thread_unavailable", "A coordinator only manages threads; it has no side chats or workspaces");
    }
    if (contextOperation(command.operation)) this.assertSavedIdle();
    if (contextOperation(command.operation) || command.operation.startsWith("history.") || command.operation === "thread.handoff") this.assertBashIdle();
    const interruptingJoin = command.operation === "spawn.stop" && this.bundled?.operation === "spawn.join" && !this.bundledInterrupt;
    if (!bash && (this.rename || this.bundled && !interruptingJoin || this.bundledInterrupt || this.nativePending || this.aborting)) throw new CommandError("thread_busy", "Another thread operation is pending");
    if (this.phase !== "ready" || !bash && !this.usableWorkspace()) throw new CommandError("thread_unavailable", "Trust/workspace state is not ready");
    if (command.operation === "thread.handoff") {
      const source = this.catalog.getMetadata(this.id);
      if (source.continuedBy || source.check) throw new CommandError("thread_unavailable", "Hand off the current session of an ordinary thread");
      this.assertRenameReady("Handoff");
    }
    else if (command.operation.startsWith("history.") || command.operation.startsWith("workspace.") || command.operation === "title.generate") this.assertRenameReady();
    const runtimeId = threadProcess.interactionRuntime()!.id;
    const invocationId = randomUUID();
    return { threadProcess, revision: command.runtimeRevision, runtimeId, invocationId, operation: command.operation, dispatched: false,
      bashJobId: "jobId" in command.payload ? command.payload.jobId : undefined,
      cancelWaitId: command.operation === "bash.cancel-wait" ? command.payload.invocationId : undefined,
      recipient: this.control.current(), message: `/${operationCommand(command.operation)} ${JSON.stringify({ version: 1, invocationId,
        runtimeId, sessionId: this.record.piSessionId, sessionFile: this.catalog.sessionFile(this.id), payload: command.payload })}` };
  }

  private async executeBundled(receipt: CommandReceipt, flight: BundledFlight, sender: OwnedThread = this): Promise<void> {
    const outcome = structuredClone(receipt);
    const unconfirmed = flight.operation === "history.delete"
      ? "Pi couldn't confirm the deletion. Reopen the thread and check the history tree before trying again."
      : "Pi couldn't confirm whether this action finished. Reopen the thread and check what changed before trying again.";
    let detached: CatalogThread | undefined;
    let historyRefreshed = false;
    try {
      const guard = () => {
        if (flight.cancelled) throw new CommandError("thread_busy", "Handoff cancelled before starting", "not_sent");
        if (!bashOperation(flight.operation) && !contextOperation(flight.operation) && this.workspaceTransitionPending) {
          throw new CommandError("thread_busy", "Workspace transition pending; operation was not dispatched");
        }
        if (contextOperation(flight.operation)) this.assertSavedIdle();
        if (contextOperation(flight.operation) || flight.operation.startsWith("history.") || flight.operation === "thread.handoff") this.assertBashIdle();
        this.commandRuntime(flight.revision, flight.threadProcess);
        if (this.phase !== "ready" || !bashOperation(flight.operation) && !this.usableWorkspace()) throw new CommandError("thread_unavailable", "Trust/workspace state is not ready");
        if (!bashOperation(flight.operation)) this.assertReady(flight.revision);
        if (flight.operation === "thread.handoff") this.assertRenameReady("Handoff");
        else if (flight.operation.startsWith("history.") || flight.operation.startsWith("workspace.") || flight.operation === "title.generate") this.assertRenameReady();
      };
      try {
        await this.ensureBundledCommand(flight.threadProcess, operationCommand(flight.operation), BUNDLED_SOURCES[flight.operation], guard);
        const response = await flight.threadProcess.request({ type: "prompt", message: flight.message }, () => {
          guard();
          flight.dispatched = true;
          if (contextOperation(flight.operation)) {
            // Fence the whole async transition window, not only its later status.
            flight.revision = ++this.runtimeRevision;
            this.changed();
          }
        });
        const result = flight.result;
        if (response.command !== "prompt" || response.data.disposition !== "handled" || !result) throw new Error("No correlated terminal operation result");
        outcome.status = result.status;
        // The stream temporarily represented the handoff branch. Refresh the
        // restored context before removing handoffId, even after a refusal/abort.
        const checkRuntime = () => {
          this.catalog.assertExecutionAllowed();
          const runtime = flight.threadProcess.interactionRuntime();
          if (flight.threadProcess !== this.threadProcess || !runtime?.active || runtime.sessionId !== this.record.piSessionId
            || runtime.sessionFile !== this.catalog.sessionFile(this.id)) throw new Error("Operation changed managed identity");
        };
        if (flight.operation === "thread.handoff" && result.status !== "uncertain") {
          await this.refresh;
          checkRuntime();
          await this.refreshConversation(checkRuntime);
          historyRefreshed = !this.refreshAgain;
        }
        if (result.status === "completed") {
          if (detachingOperation(flight.operation)) {
            if (!result.data?.sessionFile || !result.data.cwd) throw new Error("Detached thread result omitted identity");
            detached = await this.catalog.detachedThreadRecord(result.data.sessionFile, result.data.cwd);
            if (detached.id === this.id) throw new Error("Detached thread reused the source identity");
            const { projectId } = this.catalog.getMetadata(this.id);
            if (projectId) Object.assign(detached, { projectId, origin: "user", projectBaseline: await this.catalog.reportPosition(detached) });
            const destinationId = detached.id;
            if (flight.operation === "thread.handoff" && result.data.workspaceId) {
              const name = "ubipi-op-thread-handoff-finish";
              await this.ensureBundledCommand(flight.threadProcess, name, "service.ts", checkRuntime);
              await this.catalog.withHandoffDestination(detached, async () => {
                // Only the originating runtime can finish its prepared transfer.
                const guard = () => {
                  checkRuntime();
                  if (flight.cancelled || flight.threadProcess.interactionRuntime()?.id !== flight.runtimeId) throw new Error("Handoff context changed");
                };
                flight.result = undefined;
                flight.message = "/" + name + " " + JSON.stringify({ version: 1, invocationId: flight.invocationId,
                  runtimeId: flight.runtimeId, sessionId: this.record.piSessionId, sessionFile: this.catalog.sessionFile(this.id), payload: {} });
                const response = await flight.threadProcess.request({ type: "prompt", message: flight.message }, guard);
                const finished: OperationResult | undefined = (flight as BundledFlight).result;
                if (response.command !== "prompt" || response.data.disposition !== "handled" || finished?.status !== "completed"
                  || finished.data?.changed !== true) throw new Error("Workspace handoff was not confirmed");
              });
              detached = undefined; // Already registered before the transfer.
              historyRefreshed = false;
            }
            outcome.result = { threadId: destinationId, ...(result.data.editorText !== undefined ? { editorText: result.data.editorText } : {}) };
          } else if (flight.operation === "history.navigate" || flight.operation === "history.delete") {
            if (result.data?.changed !== true || flight.operation === "history.delete" && !["applied", "cleanup_incomplete"].includes(result.data.status ?? "")) throw new Error("Missing history completion");
            outcome.result = { changed: true, contextRevision: flight.resultRevision,
              ...(result.data.status !== undefined ? { status: result.data.status } : {}),
              ...(result.data.editorText !== undefined ? { editorText: result.data.editorText } : {}) };
          } else if (flight.operation === "history.prune") {
            if (typeof result.data?.changed !== "boolean") throw new Error("Missing history prune completion");
            outcome.result = { changed: result.data.changed };
          } else if (bashOperation(flight.operation)) {
            const bash = result.data?.bash;
            const expected = flight.operation === "bash.list" ? ["bash_job_list"] : flight.operation === "bash.status" ? ["bash_job_status"]
              : flight.operation === "bash.cancel-wait" ? ["bash_wait_cancelled"] : flight.operation === "bash.join" ? ["bash_job_result", "bash_join_cancelled"] : ["bash_job_result"];
            if (!bash || !expected.includes(bash.kind)
              || "job" in bash && bash.job.jobId !== flight.bashJobId
              || bash.kind === "bash_join_cancelled" && bash.jobId !== flight.bashJobId
              || bash.kind === "bash_wait_cancelled" && bash.invocationId !== flight.cancelWaitId) throw new Error("Missing or mismatched typed Bash completion");
            outcome.result = { ...outcome.result, bash, cancelled: bash.kind === "bash_join_cancelled" };
          } else if (modeOperation(flight.operation)) {
            if (typeof result.data?.mode !== "string") throw new Error("Missing mode completion");
            outcome.result = { mode: result.data.mode };
          } else if (flight.operation === "title.generate") {
            if (typeof result.data?.title !== "string") throw new Error("Missing generated title");
            outcome.result = { title: result.data.title };
          } else if (flight.operation.startsWith("workspace.")) {
            if (typeof result.data?.changed !== "boolean") throw new Error("Missing workspace completion");
            outcome.result = result.data;
          } else if (flight.operation.startsWith("side.")) {
            if (result.data?.disposition !== "accepted") throw new Error("Missing side acceptance");
            outcome.result = { ...outcome.result, disposition: "accepted" };
          } else {
            if (result.data?.changed !== true) throw new Error("Missing subagent completion");
            outcome.result = result.data;
          }
          // State may still name the outgoing runtime. Refresh against the same
          // managed file, then validate identity; never accept a fork on this ID.
          if (flight.operation === "history.navigate") {
            // Drain any pre-navigation capture, then hydrate the completed branch once.
            await this.refresh;
            checkRuntime();
            await this.refreshConversation(checkRuntime);
            historyRefreshed = !this.refreshAgain;
          } else if (flight.operation !== "thread.handoff" && !modeOperation(flight.operation) && !bashOperation(flight.operation)) {
            await flight.threadProcess.request({ type: "get_state" }, checkRuntime);
          }
          // A correlated mode result already proves application. The agent may
          // replace its cwd runtime immediately afterward; a refresh in that gap
          // must not turn a completed settings change into a fatal uncertainty.
          if (!modeOperation(flight.operation) && !bashOperation(flight.operation)) this.checkIdentity();
        } else outcome.error = { code: result.code ?? "operation_failed", message: result.status === "failed"
          ? result.refusal || "Operation was refused/cancelled before application" : unconfirmed };
      } catch (error) {
        outcome.status = !flight.dispatched && error instanceof CommandError ? "failed" : "uncertain";
        console.error(JSON.stringify({ type: "operation_failure", threadId: this.id, operation: flight.operation,
          invocationId: flight.invocationId, runtimeId: flight.runtimeId, dispatched: flight.dispatched,
          status: outcome.status, error: asError(error).stack ?? asError(error).message }));
        outcome.error = { code: outcome.status === "failed" && error instanceof CommandError ? error.code : "operation_uncertain",
          message: flight.cancelled ? "Handoff cancelled before starting" : outcome.status === "failed" ? "Operation was not dispatched" : unconfirmed };
      }
      if (outcome.status === "uncertain") this.commandFailure(new Error(outcome.error!.message));
      const completion = this.admission.then(async () => {
        await this.catalog.updateCommand(outcome, outcome.status === "completed" ? detached : undefined);
        if (outcome.status === "completed" && flight.operation === "thread.handoff" && outcome.result?.threadId) {
          const successor = this.catalog.find(outcome.result.threadId);
          if (successor?.managed) this.host?.projectThreads.managementChanged(successor.id, true, "Continuation of " + this.id + ". Keep its topic and use this new thread ID for follow-ups.");
        }
        const busy = this.bundled === flight && busyOperation(flight);
        if (this.bundled === flight) this.bundled = undefined;
        if (this.bundledInterrupt === flight) this.bundledInterrupt = undefined;
        this.bashFlights.delete(flight.invocationId);
        sender.publish({ command: outcome, ...(busy ? { owner: sender.ownerState() } : {}) });
      });
      this.admission = completion.then(() => undefined, () => undefined);
      await completion;
    } finally {
      if (this.bundled === flight) {
        this.bundled = undefined;
        if (busyOperation(flight)) this.publish({ owner: this.ownerState() });
      }
      if (this.bundledInterrupt === flight) this.bundledInterrupt = undefined;
      this.bashFlights.delete(flight.invocationId);
      this.scheduleQueue();
      if (!bashOperation(flight.operation) && (!historyRefreshed || !this.conversation.hydrated)) this.scheduleRefresh();
    }
  }

  /** Typed reads are attachment-bound by transport and fenced across async work. */
  async read(input: unknown, admission?: () => void): Promise<unknown> {
    if (!validRead(input)) throw new CommandError("invalid_command", "Invalid thread read");
    const threadProcess = this.commandRuntime(input.runtimeRevision);
    const check = () => { admission?.(); this.commandRuntime(input.runtimeRevision, threadProcess); };
    check();
    if (input.kind === "entries" || input.kind === "tree" || input.kind === "treeEntries") {
      const data = await this.readHistory(threadProcess, input.kind, check, input.since);
      check();
      return { runtimeRevision: this.runtimeRevision, data };
    }
    const response = await threadProcess.request(readCommand(input.kind), check);
    check();
    return { runtimeRevision: this.runtimeRevision, data: "data" in response ? response.data : null };
  }

  private readonly reviews = new WorkspaceReviews(() => JSON.stringify([this.catalog.epoch, this.id, this.runtimeRevision]));
  private reviewContext(threadProcess: PiProcess, check: () => void): ResourceContext {
    const runtime = threadProcess.interactionRuntime()!;
    return { sessionFile: this.catalog.sessionFile(this.id), sessionId: this.record.piSessionId, cwd: runtime.cwd,
      workspaceRoot: typeof this.workspace?.path === "string" ? this.workspace.path : runtime.cwd,
      workspaceId: typeof this.workspace?.id === "string" ? this.workspace.id : undefined,
      repositories: Array.isArray(this.workspace?.repositories) ? this.workspace.repositories.flatMap(item =>
        object(item) && typeof item.name === "string" && /^[a-z0-9_][a-z0-9._-]{0,127}$/.test(item.name) && typeof item.path === "string" && isAbsolute(item.path)
          ? [{ name: item.name, path: item.path, id: typeof item.id === "string" ? item.id : undefined }] : []) : undefined,
      workspacesRoot: join(this.catalog.root, "workspaces"), tempRoot: this.options.environment?.TMPDIR ?? tmpdir(),
      skillPaths: [], liveOutputPaths: this.conversation.outputPaths(), check };
  }
  private async editReview(command: ThreadCommand & ReviewMutation, receipt: CommandReceipt, admission?: () => void): Promise<void> {
    let error: unknown;
    let releaseTransition: (() => Promise<void>) | undefined;
    try {
      const threadProcess = this.commandRuntime(command.runtimeRevision);
      const check = () => {
        admission?.(); this.control.authorize(command); this.commandRuntime(command.runtimeRevision, threadProcess);
        if (!this.usableWorkspace()) throw new CommandError("thread_unavailable", "Review context is transitioning");
      };
      check();
      await this.catalog.validateSessionFile(this.id);
      check();
      releaseTransition = await this.acquireBashTransition(command.runtimeRevision, threadProcess);
      check();
      const context = this.reviewContext(threadProcess, check);
      if (command.operation === "workspace.review.save") receipt.result = await this.reviews.save(context, command.payload);
      else {
        const operation = command.operation === "workspace.review.stage" ? "stage" : command.operation === "workspace.review.unstage" ? "unstage" : "restore";
        const result = await this.reviews.mutate(context, operation, command.payload.actionId, async (reviewRecovery) => {
          receipt.result = { reviewRecovery };
          await this.catalog.updateCommand(receipt);
          check();
        });
        receipt.result = { ...receipt.result, ...result };
      }
    } catch (failure) { error = failure; }
    try { await releaseTransition?.(); }
    catch (failure) { error ??= failure; this.commandFailure(failure); }
    await this.finishCommand(receipt, error);
  }
  private resourceReaders = 0;
  async resource(method: "resource.read" | "resource.complete", input: unknown, admission: () => void): Promise<unknown> {
    if (this.resourceReaders >= 4) throw new CommandError("thread_busy", "Too many resource readers");
    this.resourceReaders++;
    try { return await this.resourceRead(method, input, admission); }
    finally { this.resourceReaders--; }
  }
  private async resourceRead(method: "resource.read" | "resource.complete", input: unknown, admission: () => void): Promise<unknown> {
    if (!object(input) || !Number.isSafeInteger(input.runtimeRevision)) throw new CommandError("invalid_command", "Missing resource context");
    const { runtimeRevision, ...payload } = input;
    // Team records and retained logs need no runtime, including during review.
    if (method === "resource.read" && (payload.kind === "team" || payload.kind === "bash-job" && this.done)) {
      const check = () => {
        admission(); this.catalog.assertExecutionAllowed();
        if (Number(runtimeRevision) !== this.runtimeRevision || this.catalog.get(this.id).deleted) throw new CommandError("stale_runtime", "Inspection context changed");
      };
      check();
      const ownerId = payload.kind === "team" ? this.record.parentThreadId ?? this.id : this.id;
      await this.catalog.validateSessionFile(ownerId);
      const data = await readResource({ sessionFile: this.catalog.sessionFile(ownerId), sessionId: this.record.piSessionId, cwd: this.record.cwd, workspaceRoot: this.record.cwd,
        workspacesRoot: join(this.catalog.root, "workspaces"), tempRoot: tmpdir(), skillPaths: [], liveOutputPaths: [], check }, payload);
      return { runtimeRevision, data };
    }
    const revision = Number(runtimeRevision), threadProcess = this.commandRuntime(revision);
    const check = () => {
      admission(); this.commandRuntime(revision, threadProcess);
      if (!this.usableWorkspace()) throw new CommandError("thread_unavailable", "Resource context is transitioning");
    };
    check();
    await this.catalog.validateSessionFile(this.id);
    check();
    const skillPaths: string[] = [];
    if (payload.kind === "skill") {
      const response = await threadProcess.request({ type: "get_commands" }, check);
      check();
      if (response.success && response.command === "get_commands") {
        for (const command of response.data.commands) {
          if (command.source === "skill" && command.sourceInfo?.path) skillPaths.push(command.sourceInfo.path);
        }
      }
    }
    const context: ResourceContext = { ...this.reviewContext(threadProcess, check), skillPaths };
    const review = method === "resource.read" && typeof payload.kind === "string"
      && (payload.kind.startsWith("workspaceReview") || ["workspaceFile", "workspaceStats"].includes(payload.kind));
    const data = await (review ? this.reviews.read(context, payload) : method === "resource.read" ? readResource(context, payload) : completeFiles(context, payload));
    check();
    if (review && Buffer.byteLength(JSON.stringify(data)) > 4 * 1024 * 1024) throw new CommandError("resource_limit", "Review response exceeds 4 MiB");
    return { runtimeRevision: revision, data };
  }

  private assertNativeTransitionAllowed(): void {
    if (this.bashTransitionToken || this.lifecyclePending) {
      throw new CommandError("thread_busy", "Destructive transition pending; native operation was not dispatched");
    }
  }

  private assertNativeReady(): void {
    if (this.phase !== "ready" || !this.usableWorkspace()) throw new CommandError("thread_unavailable", "Trust/workspace state is not ready");
    this.assertNativeTransitionAllowed();
    if (this.rename || this.bundled || this.bundledInterrupt || this.nativePending || this.aborting) throw new CommandError("thread_busy", "Another thread operation is pending");
  }

  private async executeNative(command: { runtimeRevision: number } & NativeOperation, receipt: CommandReceipt): Promise<void> {
    let error: unknown;
    try {
      const threadProcess = this.commandRuntime(command.runtimeRevision);
      const response = await threadProcess.request(nativeCommand(command), () => {
        this.commandRuntime(command.runtimeRevision, threadProcess);
        this.assertNativeTransitionAllowed();
        this.assertReady(command.runtimeRevision);
        if (command.operation === "followUp.submit" && this.aborting) {
          throw new CommandError("thread_busy", "Abort is clearing native queues; text retained in this command receipt");
        }
      });
      this.commandRuntime(command.runtimeRevision, threadProcess);
      if (command.operation === "followUp.submit") {
        if (response.command !== "follow_up" || !["queued", "handled"].includes(response.data.disposition)) throw new Error("Invalid native queue outcome");
        receipt.result = { ...receipt.result, disposition: response.data.disposition as "queued" | "handled" };
      }
      // Native responses positively acknowledge the specific command. Refresh
      // authoritative settings; never optimistically mutate a frontend snapshot.
      if (command.operation.endsWith(".set")) {
        await threadProcess.request({ type: "get_state" }, () => { this.commandRuntime(command.runtimeRevision, threadProcess); });
        // The context limit in the stats belongs to the model.
        if (command.operation === "model.set") this.scheduleRefresh();
      }
    } catch (failure) { error = failure; }
    try { await this.finishCommand(receipt, error); }
    finally { this.nativePending--; this.scheduleQueue(); }
  }

  private async interruptQueue(code: string, message: string): Promise<void> {
    this.queueRecipients.clear();
    this.reservations.clear();
    const items = this.catalog.queue(this.id);
    let changed = false;
    for (const item of items) {
      if (item.status === "failed") continue;
      const sending = item.status === "sending";
      item.status = "failed"; item.revision++;
      item.error = { code: sending ? "delivery_uncertain" : code, message };
      changed = true;
    }
    this.queueFlight = undefined;
    this.queueRunPending = false;
    if (changed) { await this.catalog.replaceQueue(this.id, items); this.queueChanged(); }
  }

  /** Malformed side status counts as running so it cannot authorize stopping its child. */
  private sideRunning(): boolean {
    const raw = this.conversation.status("ubipi-side");
    if (!raw) return false;
    try {
      const value: unknown = JSON.parse(raw);
      if (!object(value)) return true;
      return value.running !== false
        || Array.isArray(value.chats) && value.chats.some((chat) => !object(chat) || chat.running === true);
    } catch { return true; }
  }

  private activity(pending = (this.threadProcess?.pendingInteractionCount ?? 0) > 0): ThreadActivity {
    const busyLabel = this.bundled && BUSY_LABELS[this.bundled.operation];
    const status = this.done ? "Stopped"
      : this.error || this.phase === "failed" ? "Error"
      : this.phase === "stopping" ? "Stopping"
      : pending ? "Waiting"
      : this.phase === "initializing" ? "Starting"
      : this.bundled?.operation === "thread.handoff" ? "Busy"
      : this.conversation.compacting ? "Compacting"
      : this.conversation.retrying ? "Retrying"
      : this.queueRunPending || this.conversation.continuationPending || !this.conversation.executionSettled ? "Working"
      : busyLabel ? "Busy"
      : this.conversation.turnOutcome === "error" ? "Error"
      : this.conversation.turnOutcome === "completed" && this.conversation.completedTurns > this.viewedCompletionSeq ? "Done" : "Idle";
    let runningCommands = 0, unresolvedCommands = 0;
    try {
      const counts: unknown = JSON.parse(this.conversation.status("ubipi-bash-jobs") ?? "null");
      if (object(counts)) {
        if (Number.isSafeInteger(counts.running) && Number(counts.running) >= 0) runningCommands = Number(counts.running);
        if (Number.isSafeInteger(counts.unresolved) && Number(counts.unresolved) >= 0) unresolvedCommands = Number(counts.unresolved);
      }
    } catch { /* Status is never log content or execution authority. */ }
    return { status, ...(status === "Busy" && busyLabel ? { busyLabel } : {}), runningCommands, unresolvedCommands, completionSeq: this.conversation.completedTurns,
      turnOutcome: this.conversation.turnOutcome, subagentRuns: this.subagentRuns,
      teamMessageable: this.parentThreadId ? this.host?.teamMessageable(this) ?? false : undefined };
  }

  private ownerState(): OwnedThreadState {
    const interactions = this.threadProcess?.interactionSnapshot() ?? { revision: 0, pending: [] };
    const { provisional, lastFailure } = this.catalog.getMetadata(this.id);
    return { ...structuredClone({
      ...this.activity(interactions.pending.some((item) => !item.submitted)), threadId: this.id, serviceEpoch: this.catalog.epoch, runtimeRevision: this.runtimeRevision,
      phase: this.phase, parentThreadId: this.record.parentThreadId, provisional: provisional === true,
      handoffId: this.bundled?.operation === "thread.handoff" ? this.bundled.invocationId : undefined,
      trust: this.trust, workspace: this.workspace, piState: this.conversation.threadState,
      controller: this.control.snapshot(), error: this.error?.message, settingsError: this.settingsError, lastFailure,
      exit: this.exit, startupTimings: this.startupTimings,
    }), interactions };
  }

  /** Rechecked at the actual backpressured queue write position. */
  assertReady(runtimeRevision: number): void {
    if (runtimeRevision !== this.runtimeRevision) throw new Error("Stale thread runtime revision");
    if (this.error || this.phase !== "ready" || !this.usableWorkspace()) throw new Error("Thread trust/workspace startup is not ready");
  }

  private commandRuntime(revision: number, threadProcess = this.threadProcess): PiProcess {
    this.catalog.assertExecutionAllowed();
    if (revision !== this.runtimeRevision || threadProcess !== this.threadProcess) throw new CommandError("stale_runtime", "Command targets a replaced runtime");
    if (this.stopRequested || this.error || this.exit || !threadProcess || !threadProcess.interactionRuntime()?.active) {
      throw new CommandError("thread_unavailable", "Thread runtime is unavailable");
    }
    try { this.checkIdentity(); }
    catch { throw new CommandError("thread_unavailable", "Managed thread identity is not ready"); }
    return threadProcess;
  }

  get currentRuntimeRevision(): number { return this.runtimeRevision; }

  /** A run or the start waits for a dialog now. Others belong to a command that the user entered. */
  private interactionBlocks(): boolean {
    return this.phase === "initializing" || this.phase === "ready" && !this.conversation.executionSettled;
  }

  projectInteractions(): PendingInteraction[] {
    if (this.stopRequested || this.aborting || this.error || !this.interactionBlocks()) return [];
    return (this.threadProcess?.interactionSnapshot().pending ?? []).filter(({ request, tag, submitted }) =>
      this.projectInteractionIds.has(request.id) && !submitted && (tag?.deadline ?? this.projectInteractionIds.get(request.id) ?? Infinity) > Date.now());
  }

  async respondToProjectInteraction(requestId: string, runtimeId: string, answer: ProjectRequestResponse, admission: () => void): Promise<void> {
    const revision = this.runtimeRevision, process = this.commandRuntime(revision);
    const command = { runtimeRevision: revision, operation: "interaction.respond" as const, payload: { requestId, answer } };
    await process.respond(this.interactionResponse(command), runtimeId, () => {
      admission();
      this.commandRuntime(revision, process);
      this.interactionResponse(command);
    });
    this.scheduleQueue();
  }

  /** Tells the tool itself that the coordinator decided. Only a permission prompt takes this reply. */
  async denyProjectInteraction(requestId: string, runtimeId: string, reason: string, admission: () => void): Promise<void> {
    const revision = this.runtimeRevision, process = this.commandRuntime(revision);
    await process.respond({ type: "extension_ui_response", id: requestId, value: COORDINATOR_DENIAL + reason }, runtimeId, () => {
      admission();
      this.commandRuntime(revision, process);
    });
    this.scheduleQueue();
  }

  beginProjectEscalation(revision: number, check: () => void, read: () => Promise<unknown>, respond: (answer: ProjectRequestResponse, admission: () => void) => Promise<void>): string {
    this.commandRuntime(revision);
    const id = randomUUID();
    this.projectEscalation = { id, revision, check, read, respond };
    return id;
  }

  async projectEscalationAlive(id: unknown): Promise<boolean> {
    const pending = this.projectEscalation;
    if (!pending || pending.id !== id || pending.revision !== this.runtimeRevision) return false;
    pending.check();
    if (pending.answering) return true;
    try { await pending.read(); return true; }
    catch (error) {
      if (error instanceof CommandError && ["interaction_resolved", "resource_conflict", "thread_unavailable"].includes(error.code)) return false;
      throw error; // A temporarily offline host does not resolve a request.
    }
  }

  finishProjectEscalation(id: unknown): boolean {
    const pending = this.projectEscalation;
    if (!pending || pending.id !== id || pending.revision !== this.runtimeRevision) return false;
    this.projectEscalation = undefined;
    return pending.answered === true;
  }

  private interactionResponse(command: { operation: "interaction.respond"; payload: { requestId: string; answer: ProjectRequestResponse } }
    | { operation: "interaction.cancel"; payload: { requestId: string } }): RpcExtensionUIResponse {
    const pending = this.threadProcess?.interactionSnapshot().pending.find((item) => item.request.id === command.payload.requestId && !item.submitted);
    if (!pending || (pending.tag?.deadline !== undefined && Date.now() >= pending.tag.deadline)) {
      throw new CommandError("interaction_resolved", "Interaction expired, resolved or was already answered");
    }
    if (command.operation === "interaction.cancel") return { type: "extension_ui_response", id: command.payload.requestId, cancelled: true };
    const answer = command.payload.answer;
    if (pending.request.method === "confirm" ? !("confirmed" in answer)
      : !("value" in answer) || (pending.request.method === "select" && !pending.request.options.includes(answer.value))) {
      throw new CommandError("invalid_command", "Answer does not match the pending interaction");
    }
    return { type: "extension_ui_response", id: command.payload.requestId, ...answer };
  }

  private trackCommand(task: Promise<void>): void {
    this.commands.add(task);
    void task.catch((error: unknown) => this.commandFailure(error)).finally(() => this.commands.delete(task));
  }

  private commandFailure(error: unknown): void {
    this.error = asError(error);
    this.control.revoke();
    if (this.threadProcess) void this.threadProcess.stop();
    this.changed();
  }

  private async finishCommand(receipt: CommandReceipt, error?: unknown): Promise<void> {
    const outcome = structuredClone(receipt);
    outcome.status = error ? (error instanceof CommandError || error instanceof PiCommandError && error.outcome === "rejected" ? "failed" : "uncertain") : "completed";
    if (error) outcome.error = error instanceof CommandError ? { code: error.code, message: error.message }
      : outcome.status === "failed" ? { code: "pi_rejected", message: "Pi rejected the request" }
      : { code: "delivery_uncertain", message: receipt.operation === "thread.kill" && this.cleanupError
        ? cleanupUnconfirmed(this.catalog.root) : unconfirmedCommand(receipt.operation) };
    await this.catalog.updateCommand(outcome);
    this.publish({ command: outcome });
  }

  private async acquireBashTransition(revision: number, threadProcess: PiProcess): Promise<() => Promise<void>> {
    this.assertBashIdle();
    if (this.bashTransitionToken) throw new CommandError("thread_busy", "Another destructive transition is pending");
    // Native operations stay pending through response and receipt completion.
    if (this.nativePending) throw new CommandError("thread_busy", "Wait for pending native operations before starting a destructive transition");
    const token = randomUUID();
    const runtimeId = threadProcess.interactionRuntime()!.id;
    this.bashTransitionToken = token; // Fence queue dispatch before the handshake awaits.
    if (this.teamRunStates.size) this.scheduleTeamAvailability();
    const request = (action: BashTransitionPayload["action"]) => this.interruptOperation(revision, threadProcess, "bash-transition", "access-mode.ts", { action, token });
    try { await request("acquire"); }
    catch (error) {
      // A confirmed refusal owns nothing. An unconfirmed acquire may own the
      // fence; retire that runtime rather than leave an invisible reservation.
      if (!(error instanceof CommandError)) this.commandFailure(error);
      if (this.bashTransitionToken === token) this.bashTransitionToken = undefined;
      if (this.teamRunStates.size) this.scheduleTeamAvailability();
      this.scheduleQueue();
      throw error;
    }
    return async () => {
      try {
        // A replacement/shutdown cannot release a newer runtime's reservation.
        const runtime = threadProcess.interactionRuntime();
        if (threadProcess === this.threadProcess && runtime?.active && runtime.id === runtimeId) await request("release");
      } finally {
        if (this.bashTransitionToken === token) this.bashTransitionToken = undefined;
        if (this.teamRunStates.size) this.scheduleTeamAvailability();
        this.scheduleQueue();
      }
    };
  }

  private async executeLifecycle(command: { runtimeRevision: number; operation: "thread.kill" | "thread.restart" }, receipt: CommandReceipt, closeAttachment?: string): Promise<void> {
    let error: unknown;
    let releaseTransition: (() => Promise<void>) | undefined;
    try {
      // No takeover can cancel an already accepted kill/restart. Context and
      // storage still fence it; a new runtime must never be killed by an old ID.
      this.commandRuntime(command.runtimeRevision);
      if (command.operation === "thread.restart") {
        releaseTransition = await this.acquireBashTransition(command.runtimeRevision, this.threadProcess!);
        this.commandRuntime(command.runtimeRevision);
        const ready = new Promise<void>((resolve, reject) => { this.restartReady = { resolve, reject }; });
        this.restartRequested = true;
        this.requestStop();
        await ready;
      } else {
        this.requestStop();
        await this.running;
        if (this.cleanupError) throw this.cleanupError;
      }
    } catch (failure) { error = failure; }
    try { await releaseTransition?.(); } catch (failure) { error ??= failure; }
    try {
      await this.finishCommand(receipt, error);
      if (!error && closeAttachment) this.publish({ closeFrontend: { attachmentId: closeAttachment, commandId: receipt.id } });
    } finally {
      this.lifecyclePending = false;
      if (this.teamRunStates.size) this.scheduleTeamAvailability();
      this.scheduleQueue();
    }
  }

  private requestStop(): void {
    this.stopRequested = true;
    this.phase = "stopping";
    if (this.threadProcess) void this.threadProcess.stop();
    this.control.revoke();
    this.changed();
  }

  private async executeCommand(command: ThreadCommand | Extract<ManagementCommand, { operation: "turn.abort" }>, receipt: CommandReceipt): Promise<void> {
    let error: unknown;
    try {
      const threadProcess = this.commandRuntime(command.runtimeRevision);
      const guard = () => { this.commandRuntime(command.runtimeRevision, threadProcess); };
      if (command.operation === "interaction.respond" || command.operation === "interaction.cancel") {
        const response = this.interactionResponse(command);
        const escalation = this.projectEscalation;
        let failure: unknown;
        const relayed = escalation?.dialogId === response.id;
        if (relayed) {
          const admission = () => {
            guard();
            escalation.check();
            this.interactionResponse(command);
            if (this.projectEscalation !== escalation || escalation.revision !== command.runtimeRevision) {
              throw new CommandError("interaction_resolved", "The coordinator or dialog changed");
            }
          };
          admission();
          if (escalation.answering) throw new CommandError("interaction_resolved", "A response is already being sent");
          escalation.answering = true;
          if (command.operation === "interaction.respond") {
            try {
              // Only an accepted frontend controller command supplies the answer.
              await escalation.respond(command.payload.answer, admission);
              escalation.answered = true;
            } catch (error) { failure = error; }
          }
        }
        // The coordinator's Pi is only waiting for closure, not the user's answer.
        await threadProcess.respond(relayed ? { type: "extension_ui_response", id: response.id, cancelled: true } : response,
          threadProcess.interactionRuntime()!.id, () => { guard(); this.interactionResponse(command); });
        if (failure) throw failure;
        receipt.result = { delivery: "flushed" };
      } else if (command.operation === "turn.abort") {
        await this.abortTurn(command.runtimeRevision, threadProcess, receipt);
      }
    } catch (failure) { error = failure; }
    await this.finishCommand(receipt, error);
    if (command.operation === "interaction.respond" || command.operation === "interaction.cancel") this.scheduleQueue();
  }

  private async abortTurn(revision: number, threadProcess: PiProcess, receipt: CommandReceipt): Promise<void> {
    const previous = this.interruptFlight;
    if (previous?.threadProcess === threadProcess && previous.revision === revision) {
      receipt.result = structuredClone(await previous.done);
      return;
    }
    const done = this.interruptTurn(revision, threadProcess, receipt);
    const flight = { threadProcess, revision, done };
    this.interruptFlight = flight;
    try { await done; }
    finally { if (this.interruptFlight === flight) this.interruptFlight = undefined; }
  }

  private async interruptTurn(revision: number, threadProcess: PiProcess, receipt: CommandReceipt): Promise<CommandReceipt["result"]> {
    const handoff = this.bundled?.operation === "thread.handoff" ? this.bundled : undefined;
    if (handoff && !handoff.dispatched) handoff.cancelled = true;
    const active = handoff || this.queueRunPending || this.conversation.awaitingSettlement || this.conversation.running
      || this.conversation.compacting || this.conversation.retrying;
    this.aborting++;
    for (const id of this.sentProjectMessages) this.stoppedProjectMessages.add(id);
    if (active) this.projectRun.stopped = true;
    if (this.scheduledRun) {
      this.catalog.schedules.settle(this.id, this.scheduledRun, "Stopped by user");
      this.scheduledRun = undefined;
      this.scheduledMessageSeen = false;
      this.projectMessageStarting = false;
    }
    if (this.teamRunStates.size) this.scheduleTeamAvailability();
    try {
      // Fence completion delivery and initiate agent cancellation BEFORE any
      // dialog, queue, or process cleanup waits. hasUI in raw RPC is not evidence
      // that a human can answer; only this owner supplies frontend availability.
      try { await this.interruptOperation(revision, threadProcess, "bash-interrupt", "access-mode.ts", { phase: "hold", frontendAvailable: false }); }
      finally {
        // Pi knows of the Stop by now, so a run still being prepared ends without a model request.
        this.turnStop.abort();
        this.turnStop = new AbortController();
      }
      // Idle Escape still explicitly cancels main dialogs. Side operations keep
      // their own lifetimes; detach/takeover never comes through this path.
      await this.cancelMainInteractions(revision, threadProcess);
      // Pi input hooks may finish enqueueing after settlement or clear_queue.
      // Drain only accepted native submissions before clearing, never replay them.
      await Promise.all(this.nativeQueueCommands);
      const guard = () => { this.commandRuntime(revision, threadProcess); };
      let clearingError: unknown;
      try {
        const cleared = await threadProcess.request({ type: "clear_queue" }, guard);
        if (cleared.command !== "clear_queue" || !object(cleared.data)
          || !Array.isArray(cleared.data.steering) || !Array.isArray(cleared.data.followUp)
          || ![...cleared.data.steering, ...cleared.data.followUp].every((text) => typeof text === "string")) {
          throw new Error("Invalid native queue clearing response");
        }
        receipt.result = { ...(!active ? { idle: true } : {}), cleared: { steering: cleared.data.steering, followUp: cleared.data.followUp } };
        // Preserve returned text before abort. No automatic editor effect/replay.
        await this.catalog.updateCommand(receipt);
        this.publish({ command: structuredClone(receipt) });
      } catch (error) {
        if (!(error instanceof PiCommandError && error.outcome === "rejected")) throw error;
        clearingError = error;
      }
      // Await agent stop before the optional job question. Keep explicit process
      // cancellation even if queue clearing was rejected (including idle aborts).
      try { await threadProcess.request({ type: "abort" }, guard); }
      finally { await this.cancelSubagents(revision, threadProcess); }
      if (clearingError) throw clearingError;
    } finally {
      this.aborting--;
      if (this.teamRunStates.size) this.scheduleTeamAvailability();
      this.scheduleQueue();
    }
    // This command starts a detached, coalesced question; it never waits for an
    // answer. It runs outside abort's dialog-cancellation window.
    await this.interruptOperation(revision, threadProcess, "bash-interrupt", "access-mode.ts",
      { phase: "confirm", frontendAvailable: this.viewers.size > 0 && !!this.control.current() });
    return receipt.result;
  }

  private async cancelSubagents(revision: number, threadProcess: PiProcess): Promise<void> {
    await this.interruptOperation(revision, threadProcess, "spawn-cancel", "spawn.ts", {});
  }

  private async interruptOperation(revision: number, threadProcess: PiProcess, suffix: "spawn-cancel" | "bash-interrupt" | "bash-transition" | "team-deliver", source: string,
    payload: Record<string, unknown>, team?: { check: () => void; claim: () => TeamDelivery }): Promise<OperationResult["data"]> {
    const guard = () => { this.commandRuntime(revision, threadProcess); team?.check(); };
    // Startup already discovers this runtime's commands. On the normal Stop
    // path the first RPC write is the hold/abort handshake, not a discovery wait.
    if (this.interruptCommands?.threadProcess !== threadProcess || this.interruptCommands.revision !== revision) {
      const discovery = await threadProcess.request({ type: "get_commands" }, guard);
      if (discovery.command !== "get_commands") throw new Error("Unexpected interrupt command discovery response");
      this.interruptCommands = { threadProcess, revision, commands: discovery.data.commands };
    }
    const name = suffix === "bash-transition" ? BASH_TRANSITION_COMMAND : suffix === "team-deliver" ? TEAM_DELIVER_COMMAND : `ubipi-op-${suffix}`;
    if (this.interruptCommands.commands.filter((command) => command.name === name
      && command.source === "extension" && command.sourceInfo?.path === join(this.options.appRoot, "pi", "extensions", source)).length !== 1) {
      throw new CommandError("unsupported_command", "Interrupt capability is missing or ambiguous");
    }
    guard();
    const invocationId = randomUUID();
    const runtimeId = threadProcess.interactionRuntime()!.id;
    const flight: InterruptFlight = { runtimeId, message: `/${name} ${JSON.stringify({ version: 1, invocationId,
      runtimeId, sessionId: this.record.piSessionId, sessionFile: this.catalog.sessionFile(this.id), payload })}`,
      team: team && { claim: () => { guard(); return team.claim(); }, claimed: false } };
    this.interrupts.set(invocationId, flight);
    try {
      const response = await threadProcess.request({ type: "prompt", message: flight.message }, guard);
      if (suffix === "bash-transition" && flight.result?.status === "failed") {
        throw new CommandError("thread_busy", "Bash transition was refused before application; join or stop active jobs and retry");
      }
      if (team && flight.result?.status === "failed") throw new CommandError("thread_unavailable", "Team delivery was refused");
      if (response.command !== "prompt" || response.data.disposition !== "handled"
        || flight.result?.status !== "completed" || flight.result.data?.changed !== true || flight.team?.claimed === false) {
        throw new Error(team ? "Team delivery did not confirm its outcome" : "Interrupt operation did not confirm its outcome; inspect retained work before changing history");
      }
      return flight.result.data;
    } finally { this.interrupts.delete(invocationId); }
  }

  private async cancelMainInteractions(revision: number, threadProcess: PiProcess): Promise<void> {
    for (const pending of threadProcess.interactionSnapshot().pending) {
      if (pending.submitted || sideInteraction(pending.request.title) || bashInterruptInteraction(pending.request.title)) continue;
      this.commandRuntime(revision, threadProcess);
      // A concurrently answered/closed dialog is not an abort failure.
      if (!threadProcess.hasPendingInteraction(pending.request.id)) continue;
      try {
        await threadProcess.respond({ type: "extension_ui_response", id: pending.request.id, cancelled: true }, pending.runtimeId, () => {
          this.commandRuntime(revision, threadProcess);
          if (!threadProcess.hasPendingInteraction(pending.request.id)) {
            throw new CommandError("interaction_resolved", "Interaction already closed or answered");
          }
        });
      } catch (error) {
        if (!(error instanceof CommandError && error.code === "interaction_resolved")) throw error;
      }
    }
  }

  /** Shared storage failure retires all processes without another durable write. */
  storageFailed(error: Error): void {
    if (this.done) return;
    this.error ??= error;
    // Revoking control must not read a possibly broken database to publish a pause.
    this.reservations.clear(false);
    // Cleanup failure remains on this thread; observers may still await stop().
    void this.stop().catch(() => undefined);
  }

  get projectStopRevision(): string { return `${this.runtimeRevision}:${this.settledAt}`; }

  get lifecycleInProgress(): boolean { return this.lifecyclePending || this.stopRequested && !this.done; }

  /** Everything that a stop by the coordinator would interrupt. */
  projectStopReasons(): string[] {
    if (this.done) return [];
    const { subagentRuns, runningCommands } = this.activity();
    const reasons = [
      this.phase === "ready" && !this.conversation.settled ? "an active turn" : undefined,
      this.threadProcess?.interactionCount ? "a pending approval or question" : undefined,
      subagentRuns.some((run) => !run.quiescent || run.writerOwned || run.pendingRequests.length) ? "active subagents or subagent changes that were not accepted" : undefined,
      runningCommands ? `${runningCommands} running background job(s)` : this.bashBlockReason() ? "background jobs that may still be running" : undefined,
      this.sideRunning() ? "a running side chat" : undefined,
    ].filter((reason): reason is string => reason !== undefined);
    if (!reasons.length && (this.stopBlockReason() || this.busyForProjectMove || this.scheduledRun || this.interrupts.size)) reasons.push("a start, command or transition in progress");
    return reasons;
  }

  stopBlockReason(): string | undefined {
    if (this.lifecyclePending) return `Thread ${this.id} has a pending lifecycle outcome; stop refused`;
    if (this.done) return;
    const bashBlocked = this.bashBlockReason();
    if (bashBlocked) return `Can't stop thread ${this.id}. ${bashBlocked}`;
    if (this.activity().subagentRuns.some((run) => !run.quiescent || run.writerOwned || run.pendingRequests.length)) {
      return `Thread ${this.id} has active subagents or unresolved contributions; stop refused`;
    }
    if (this.sideRunning()) return `Thread ${this.id} has a running side chat; stop refused`;
    if (this.phase !== "ready" || this.stopRequested || !this.usableWorkspace() || !this.conversation.settled
      || this.admitting || this.commands.size || this.lifecyclePending || this.bundled || this.nativePending || this.aborting || this.rename || this.queueFlight || this.queueRunPending
      || this.threadProcess?.interactionCount || this.catalog.queue(this.id).some((item) => item.status !== "failed")) {
      return `Thread ${this.id} has active work, approval, accepted queue or transition; stop refused`;
    }
  }

  /** Service replacement must reserve in the child, not trust an earlier status. */
  async reserveStopTransition(): Promise<() => Promise<void>> {
    const blocked = this.stopBlockReason();
    if (blocked) throw new CommandError("thread_busy", blocked);
    const release = await this.acquireBashTransition(this.runtimeRevision, this.threadProcess!);
    const changed = this.stopBlockReason();
    if (changed) {
      await release();
      throw new CommandError("thread_busy", changed);
    }
    return release;
  }

  /** Explicit owner shutdown, not frontend detach or a guarded service-stop API. */
  async stop(byProject = false): Promise<void> {
    this.serviceStopping = true;
    this.projectStopping ||= byProject;
    if (!this.done) {
      // Administrative shutdown supersedes a pending thread restart.
      this.restartRequested = false;
      this.requestStop();
    }
    await this.running;
    await this.lifecycle;
    if (this.cleanupError) throw this.cleanupError;
  }

  private async run(): Promise<void> {
    for (;;) {
      await this.runOnce();
      if (!this.restartRequested || this.cleanupError) {
        this.restartReady?.reject(this.cleanupError ?? this.error ?? new Error("Thread restart did not reach readiness"));
        this.restartReady = undefined;
        return;
      }
      this.restartRequested = false;
      this.scheduledRun = undefined;
      this.scheduledMessageSeen = false;
      this.projectMessageStarting = false;
      // runOnce proved the previous process stopped. Its reservation must not
      // block a trust-driven replacement during the incoming startup.
      this.bashTransitionToken = undefined;
      this.stopRequested = false;
      this.done = false;
      this.phase = "initializing";
      this.error = undefined;
      this.exit = undefined;
      this.changed();
    }
  }

  private async runOnce(): Promise<void> {
    const started = performance.now();
    this.startupTimings = { validationMs: 0, processMs: 0, historyMs: 0,
      rpcReadyMs: 0, commandDiscoveryMs: 0, historyCapabilityMs: 0, trustMs: 0, workspaceMs: 0 };
    // Separate from hostAdmission and never awaited by resume/process startup.
    void this.loadPreview();
    let owned = false;
    try {
      const header = await this.catalog.validateSessionFile(this.id);
      this.checkRunning();
      await this.catalog.claimOwnership(this.id, () => this.checkRunning());
      owned = true;
      this.checkRunning();
      this.startupTimings.validationMs = performance.now() - started;
      // Only one trust-driven process replacement is permitted per startup.
      for (let replacement = 0; ; replacement++) {
        await this.catalog.validateSessionFile(this.id);
        const threadTools = await this.host?.threadTools(this.id);
        this.checkRunning();
        this.processRevision = 0;
        this.projectionBase = undefined;
        this.bundledCommands = undefined;
        this.trust = undefined;
        this.workspace = undefined;
        this.exit = undefined;
        const processOptions: PiProcessOptions = {
          binary: this.options.binary, appRoot: this.options.appRoot, cwd: header.cwd,
          sessionDirectory: join(this.catalog.root, "sessions"), workspaceRoot: join(this.catalog.root, "workspaces"),
          session: { file: this.catalog.sessionFile(this.id) }, environment: this.options.environment,
          provider: this.assignment?.launch.provider ?? this.options.provider, model: this.assignment?.launch.model ?? this.options.model,
          assignment: this.assignment?.options(join(this.catalog.root, "workspaces")),
          role: this.record.role,
          threadTools,
          remoteBash: this.options.remoteBash && !this.parentThreadId && !this.assignment && !this.record.role && !threadTools?.check && !this.record.check ? {
            root: this.catalog.root, check: (runtimeId: string) => {
              this.commandRuntime(this.runtimeRevision, process);
              this.assertReady(this.runtimeRevision);
              if (this.serviceStopping || this.host?.shutdownStarted || this.aborting || process.interactionRuntime()?.id !== runtimeId
                || !["ask", "edit", "auto", "full"].some(mode => this.conversation.status("ubipi-access-mode") === `Mode: ${mode}`)) {
                throw new Error("Remote Bash requires an active thread that is not in readonly mode");
              }
            },
          } : undefined,
          privateEvent: (event, reply) => this.privateEvent(process, event, reply),
          assertExecutionAllowed: () => this.catalog.assertExecutionAllowed(),
          onEvent: (event) => this.event(event),
          onDispatch: (command) => this.dispatch(command),
          onResponse: (response, command) => this.response(response, command),
          onInteractionChange: () => this.changed(),
          onExit: (exit) => {
            this.exit = exit;
            this.captures.clear();
            this.syncRevision();
            this.retain({ type: "runtime_ended" });
            this.changed();
          },
        };
        const processStarted = performance.now();
        const process = this.threadProcess = new PiProcess(processOptions);
        this.changed();
        const restart = await this.initialize(this.threadProcess);
        this.startupTimings.processMs += performance.now() - processStarted;
        this.checkRunning();
        if (!restart) break;
        if (replacement >= 1) throw new Error("Project trust repeatedly requested a Pi restart");
        const releaseTransition = await this.acquireBashTransition(this.runtimeRevision, this.threadProcess);
        let exit: PiExit;
        try { exit = await this.threadProcess.stop(); }
        finally { await releaseTransition(); }
        this.syncRevision();
        if (exit.error || exit.code !== 0 || exit.descendantsUnresolved) throw new Error("Pi didn't stop cleanly, so it couldn't restart with the new project trust setting");
        this.exit = undefined;
      }
      const historyStarted = performance.now();
      await this.refreshConversation();
      this.startupTimings.historyMs = performance.now() - historyStarted;
      this.checkRunning();
      if (!this.conversation.hydrated) throw new Error("Pi conversation did not reach a stable startup snapshot");
      const settings = this.initialSettings;
      if (settings) this.startupPending = true;
      this.phase = "ready";
      if (settings) this.trackCommand(this.applyInitialSettings(settings));
      this.assignment?.started();
      if (!this.parentThreadId) this.host?.threadReady();
      this.changed();
      this.restartReady?.resolve();
      this.restartReady = undefined;
      const exit = await this.threadProcess!.waitForExit();
      if (!this.stopRequested) throw new Error(exit.error ?? "Pi exited unexpectedly");
    } catch (error) {
      if (!this.stopRequested) this.error ??= asError(error);
    } finally {
      let failure: ThreadFailure | undefined;
      let persisted = false;
      const describeFailure = () => threadFailure(this.error, { serviceEpoch: this.catalog.epoch,
        runtimeRevision: this.runtimeRevision, phase: this.phase }, this.exit);
      try {
        if (!this.assignment) await this.host?.stopSubagents(this);
        if (this.threadProcess) {
          this.exit = await this.threadProcess.stop();
          this.syncRevision();
          if (this.exit.descendantsUnresolved) throw new Error("Some of its processes may still be running");
          const terminatedByStop = this.projectStopping && (this.exit.signal === "SIGTERM" || this.exit.signal === "SIGKILL");
          if (this.exit.error || this.exit.code !== 0 && !terminatedByStop) this.error ??= new Error(this.exit.error ?? "Pi exited abnormally");
        }
        // A failed ownership claim may have an uncertain commit: never undo it.
        // stop() awaits the managed supervisor's terminal evidence. Unknown
        // escaped work remains outside the explicitly best-effort guarantee.
        await this.admission;
        await Promise.allSettled([...this.commands]);
        await this.admission;
        await this.interruptQueue("thread_stopped", "Thread stopped; review accepted work before explicitly editing/resubmitting");
        if (this.error) failure = describeFailure();
        if (owned) {
          await this.catalog.releaseOwnership(this.id, this.projectStopping ? "user" : this.error ? "error" : this.serviceStopping ? "service_shutdown" : undefined, failure);
          persisted = !!failure;
        }
      } catch (error) {
        const original = failure ?? (this.error ? describeFailure() : undefined);
        this.cleanupError = asError(error);
        this.error = new Error("Thread didn't shut down cleanly and needs recovery", { cause: error });
        const cleanup = describeFailure();
        cleanup.cleanupRequired = true;
        if (original) cleanup.message = `${cleanup.message}; original failure: ${original.message}`.slice(0, 1024);
        failure = cleanup;
      }
      if (this.error) {
        failure ??= describeFailure();
        if (!persisted) {
          try { await this.catalog.recordFailure(this.id, failure); persisted = true; }
          catch { /* A fenced catalog cannot persist; the service log still records the failure. */ }
        }
        logThreadFailure(this.catalog.hostId, this.id, failure, persisted);
      }
      this.control.revoke();
      this.preview = undefined;
      this.previewGeneration++;
      this.phase = this.error ? "failed" : "stopped";
      this.done = true;
      this.assignment?.end(this.error);
      this.changed();
    }
  }

  private async initialize(threadProcess: PiProcess): Promise<boolean> {
    // Workspace publication can queue a same-child cwd/runtime replacement.
    // Repeat initialization against that fresh context, never against a view.
    for (let pass = 0; pass < 8; pass++) {
      let stage = performance.now();
      await threadProcess.ready();
      this.startupTimings!.rpcReadyMs += performance.now() - stage;
      this.checkIdentity();
      this.checkRunning();
      const revision = this.runtimeRevision;
      stage = performance.now();
      const commands = await threadProcess.request({ type: "get_commands" });
      this.startupTimings!.commandDiscoveryMs += performance.now() - stage;
      if (commands.command !== "get_commands") throw new Error("Unexpected Pi command discovery response");
      this.interruptCommands = { threadProcess, revision, commands: commands.data.commands };
      stage = performance.now();
      try {
        await this.ensureBundledCommand(threadProcess, HISTORY_COMMAND, "service.ts", () => {
          this.checkRunning();
          if (threadProcess !== this.threadProcess || revision !== this.runtimeRevision) throw new CommandError("stale_runtime", "Startup runtime changed");
        }, commands);
      } catch (error) {
        if (error instanceof CommandError && error.code === "stale_runtime") continue;
        throw error;
      } finally { this.startupTimings!.historyCapabilityMs += performance.now() - stage; }
      for (const name of ["ubipi-trust-setup", "ubipi-workspace-publish"]) {
        if (!commands.data.commands.some((command) => command.name === name && command.source === "extension")) {
          throw new Error(`Required ubipi extension command is missing: ${name}`);
        }
      }
      this.trust = undefined;
      this.changed();
      stage = performance.now();
      const trustReply = await threadProcess.request({ type: "prompt", message: "/ubipi-trust-setup" });
      this.startupTimings!.trustMs += performance.now() - stage;
      this.checkRunning();
      const trust = this.trust as TrustStatus | undefined;
      if (trustReply.command !== "prompt" || trustReply.data.disposition !== "handled" || !trust || trust.state === "error") {
        throw new Error(trust?.error ?? "Project trust setup returned no completed result");
      }
      this.checkStatusIdentity(trust);
      if (trust.state === "restart") return true;
      if (trust.state !== "ready") throw new Error("Project trust setup did not finish");
      this.workspace = undefined;
      this.changed();
      stage = performance.now();
      const published = await threadProcess.request({ type: "prompt", message: "/ubipi-workspace-publish" });
      if (published.command !== "prompt" || published.data.disposition !== "handled") throw new Error("Workspace publication was not handled");
      this.checkRunning();
      if (!(this.workspace as WorkspaceStatus | undefined)) throw new Error("Workspace publication returned no status");
      while (this.workspacePending()) {
        this.checkWorkspaceTransition();
        this.checkRunning();
        await new Promise<void>((resolve) => { this.wake = resolve; });
      }
      this.checkRunning();
      this.startupTimings!.workspaceMs += performance.now() - stage;
      this.checkWorkspaceTransition();
      // Restoration replaces the cwd-bound runtime and clears its Pi state.
      // Check that new context on the next pass before the final hydration.
      if (revision !== this.runtimeRevision) continue;
      this.checkIdentity();
      if (!this.usableWorkspace()) throw new Error("Pi trust/workspace state does not match its active runtime");
      return false;
    }
    throw new Error("Workspace startup did not reach a stable runtime");
  }

  private event(event: PiEvent): void {
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === DESKTOP_NOTIFICATION_STATUS) {
      let notification: unknown;
      try { notification = JSON.parse(event.statusText ?? "null"); } catch { return; }
      if (validDesktopNotification(notification)) this.notify({ id: notification.id, kind: notification.kind, title: notification.title, body: notification.body });
      return; // Never retain or replay desktop intents as thread statuses/effects.
    }
    // Pi saves a message right after announcing it, so the next event proves that it was saved.
    if (this.announcedProjectMessage) {
      this.host?.projectMessageHeld(this, this.announcedProjectMessage, this.stoppedProjectMessages.has(this.announcedProjectMessage));
      this.announcedProjectMessage = undefined;
    }
    if (this.announcedProjectPending) {
      this.host?.projectPendingHeld(this.announcedProjectPending);
      this.announcedProjectPending = undefined;
    }
    if (this.role === "coordinator" && event.type === "message_end" && event.message.role === "custom" && event.message.customType === PROJECT_PENDING
      && object(event.message.details) && typeof event.message.details.id === "string") this.announcedProjectPending = event.message.details.id;
    if (event.type === "message_end" && event.message.role === "custom" && event.message.customType === PROJECT_MESSAGE
      && object(event.message.details) && typeof event.message.details.id === "string") this.announcedProjectMessage = event.message.details.id;
    if (this.scheduledRun && event.type === "message_end" && event.message.role === "custom" && event.message.customType === "schedule_wake"
      && object(event.message.details) && event.message.details.run === this.scheduledRun) this.scheduledMessageSeen = true;
    this.trackProjectRun(event);
    if (event.type === "agent_settled" || event.type === "extension_ui_request" && event.method === "setStatus"
      && ["ubipi-spawn-runs", "ubipi-bash-jobs"].includes(event.statusKey)) this.quietSince = Date.now();
    const previousRevision = this.runtimeRevision;
    let workspaceChanged = false;
    this.syncRevision();
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === HISTORY_STATUS) {
      if (Buffer.byteLength(event.statusText ?? "") > 1024 * 1024) throw new Error("History record limit exceeded");
      const value: unknown = JSON.parse(event.statusText ?? "null");
      const flight = object(value) && typeof value.invocationId === "string" ? this.historyReads.get(value.invocationId) : undefined;
      if (!flight?.requestId || !object(value)) throw new Error("Unmatched history result");
      if (flight.read.consume(value)) flight.terminalCurrent = this.currentHistory(flight);
      return; // Private data never enters statuses, effects or refresh routing.
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "ubipi-workspace-continuation"
      && event.statusText !== undefined && event.statusText !== "pending" && event.statusText !== "starting") {
      throw new Error("Invalid Pi workspace continuation status");
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "ubipi-history-changed") {
      // Fence in-flight writes and deferred commands even if the Pi runtime UUID is unchanged.
      this.runtimeRevision++;
      this.preview = undefined;
      this.previewGeneration++;
    }
    if (event.type === "agent_settled") {
      this.queueBusyRevision = undefined;
      this.queueRunPending = false;
      this.settledAt = Date.now();
      this.projectMessageStarting = false;
      if (this.queueFlight?.dispatched) this.queueFlight.settled = true;
    }
    const flight = this.queueFlight;
    if (event.type === "message_end" && event.message.role === "user" && flight?.dispatched
      && flight.outcome && "disposition" in flight.outcome && flight.outcome.disposition === "started" && !flight.observedMessage) {
      flight.observedMessage = messageKey(event.message);
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "ubipi-runtime") {
      const runtime = this.threadProcess?.interactionRuntime();
      if (!runtime?.active) this.retain({ type: "runtime_ended", preserveContinuation: true });
      else if (JSON.parse(event.statusText!).state === "moved") {
        // Invalidate requests targeting the old directory without retiring process dialogs.
        this.runtimeRevision++;
      } else if (previousRevision !== this.runtimeRevision) {
        // Preserve statuses already published during extension binding. Pi binds
        // extensions before subscribing to the new runtime's thread events.
        this.retain({ type: "invalidate_history" });
        if (this.phase === "ready") this.scheduleRefresh();
      }
    }
    if (event.type === "extension_error") {
      if (event.event === "command") {
        this.offerEffect({ type: "notification", level: "error", message: `${event.extensionPath}: ${event.error}` });
      } else this.error ??= new Error(`Pi extension failed during thread execution: ${event.error}`);
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus") {
      if (event.statusKey === "ubipi-project-trust" || event.statusKey === "ubipi-workspace") {
        const value: unknown = typeof event.statusText === "string" ? JSON.parse(event.statusText) : undefined;
        if (!object(value) || typeof value.cwd !== "string" || !isAbsolute(value.cwd) || typeof value.sessionFile !== "string") {
          throw new Error("Invalid Pi startup status");
        }
        // Bundled trust can publish during binding after old-runtime stop but
        // before service.ts announces the incoming runtime. Attribute only fresh
        // publications in that inactive gap to the next adapter revision.
        const statusRevision = this.processRevision + (this.threadProcess?.interactionRuntime()?.active ? 0 : 1);
        if (event.statusKey === "ubipi-project-trust") {
          if (!["pending", "ready", "restart", "error"].includes(String(value.state))
            || (value.error !== undefined && typeof value.error !== "string")) throw new Error("Invalid Pi trust status");
          this.trust = value as TrustStatus;
          this.trustProcessRevision = statusRevision;
        } else {
          if (typeof value.transitionPending !== "boolean"
            || value.transitionError !== undefined && typeof value.transitionError !== "string") throw new Error("Invalid Pi workspace transition status");
          workspaceChanged = this.workspaceProcessRevision !== statusRevision || JSON.stringify(this.workspace) !== JSON.stringify(value);
          if (value.transitionPending || this.workspace && this.workspace.cwd !== value.cwd) {
            this.preview = undefined;
            this.previewGeneration++;
          }
          this.workspace = value as WorkspaceStatus;
          this.workspaceProcessRevision = statusRevision;
        }
      }
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus" && [OPERATION_RESULT, TEAM_DELIVERY_RESULT].includes(event.statusKey)) {
      const result = operationResult(event.statusText);
      const team = event.statusKey === TEAM_DELIVERY_RESULT;
      const interrupt = this.interrupts.get(result.invocationId);
      if (interrupt && !!interrupt.team === team) {
        if (!interrupt.requestId || interrupt.result || result.runtimeId !== interrupt.runtimeId || result.sessionId !== this.record.piSessionId
          || result.sessionFile !== this.catalog.sessionFile(this.id)) throw new Error("Unmatched interrupt result");
        interrupt.result = result;
        return;
      }
      if (team) return; // A direct slash prompt had no host delivery to claim.
      const flight = this.bashFlights.get(result.invocationId) ?? [this.bundled, this.bundledInterrupt].find((flight) => flight?.invocationId === result.invocationId);
      if (!flight?.dispatched || flight.result || result.invocationId !== flight.invocationId || result.runtimeId !== flight.runtimeId
        || result.sessionId !== this.record.piSessionId || result.sessionFile !== this.catalog.sessionFile(this.id)) throw new Error("Unmatched managed operation result");
      if (result.diagnostic) {
        // Private, correlated operation diagnostics go to the service log only.
        // Never forward arbitrary Pi/provider stderr or retain this in the transcript.
        console.error(JSON.stringify({ type: "operation_failure", threadId: this.id, operation: flight.operation,
          invocationId: flight.invocationId, runtimeId: flight.runtimeId, status: result.status, error: result.diagnostic }));
      }
      flight.result = result;
      flight.resultRevision = this.runtimeRevision;
      return;
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === RENAME_RESULT) {
      this.consumeRenameResult(event.statusText);
      return; // Private result: neither snapshot state nor a frontend effect.
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "ubipi-spawn-runs") {
      this.updateSubagentRuns(event.statusText);
      return; // Owner-only input; never retain it as a frontend thread status.
    }
    // Persist thread activity, never token deltas or status polling.
    if (event.type === "message_start" || event.type === "message_end" || event.type === "compaction_end" || event.type === "session_info_changed"
      || event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "ubipi-history-changed") {
      this.trackCommand(this.catalog.updateActivity(this.id));
    }
    if (event.type === "session_info_changed") this.trackCommand(this.catalog.updateTitle(this.id, event.name));
    if (!this.parentThreadId && event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "ubipi-review-mode") {
      const mode = event.statusText?.match(/^Review: (off|auto|required)$/)?.[1];
      if (mode === "off" || mode === "auto" || mode === "required") this.trackCommand(this.catalog.updateReviewMode(this.id, mode));
    }
    const change = this.conversation.event(event);
    if (event.type === "agent_settled" || previousRevision !== this.runtimeRevision) this.projectInteractionIds.clear();
    if (dialogRequest(event)) {
      if (this.role === "coordinator" && this.projectEscalation?.revision === this.runtimeRevision && !this.projectEscalation.dialogId) {
        let title: unknown;
        try { title = JSON.parse(event.title); } catch { /* A normal dialog. */ }
        if (object(title) && title.projectEscalation === this.projectEscalation.id) this.projectEscalation.dialogId = event.id;
      } else if (!this.role && !this.parentThreadId && this.interactionBlocks()
          && !sideInteraction(event.title) && !bashInterruptInteraction(event.title)) {
        for (const id of this.projectInteractionIds.keys()) if (!this.threadProcess?.hasPendingInteraction(id)) this.projectInteractionIds.delete(id);
        const deadline = "timeout" in event && typeof event.timeout === "number" && event.timeout > 0 ? Date.now() + event.timeout : undefined;
        this.projectInteractionIds.set(event.id, deadline);
        this.host?.threadReady();
      }
    }
    if (change?.type === "event" && this.bundled?.operation === "thread.handoff"
      && (change.event.type === "agent_start" || change.event.type === "agent_settled")) change.sideBranch = true;
    if (change) {
      if (change.type === "notification" || change.type === "editor_text" || change.type === "extension_signal") {
        this.offerEffect(change);
      } else this.retain(change);
    }
    if (event.type === "agent_settled" && !this.parentThreadId && this.bundled?.operation !== "thread.handoff") {
      if (this.scheduledRun && this.scheduledMessageSeen) {
        if (!this.stopRequested) this.catalog.schedules.settle(this.id, this.scheduledRun, this.conversation.turnOutcome ?? "Interrupted");
        this.scheduledRun = undefined;
        this.scheduledMessageSeen = false;
      }
      this.finishProjectRun();
      this.host?.projectThreads.settled(this.id);
    }
    if (dialogRequest(event) && this.aborting && !sideInteraction(event.title) && !bashInterruptInteraction(event.title) && this.threadProcess) {
      const threadProcess = this.threadProcess;
      const revision = this.runtimeRevision;
      // Run after the current stdout batch, with fresh liveness/runtime checks.
      this.trackCommand(Promise.resolve().then(async () => {
        if (this.aborting) await this.cancelMainInteractions(revision, threadProcess);
      }).catch((error: unknown) => {
        if (!(error instanceof CommandError && ["stale_runtime", "thread_unavailable"].includes(error.code))) throw error;
      }));
    }
    // After an abort, a nested tool can finish after agent_settled. Only then
    // can we dispatch queued prompts and reload the invalidated history.
    const lastToolFinished = event.type === "tool_execution_end" && this.conversation.executionSettled;
    if (lastToolFinished || dialogRequest(event) || event.type === "extension_error"
      || ["agent_start", "agent_settled", "compaction_start", "compaction_end", "auto_retry_start", "auto_retry_end",
        "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished"].includes(event.type)
      || (event.type === "extension_ui_request" && event.method === "setStatus"
        && ["ubipi-runtime", "ubipi-dialog", "ubipi-project-trust", "ubipi-workspace", "ubipi-workspace-continuation", "ubipi-bash-jobs", "ubipi-review-mode"].includes(event.statusKey))) this.changed();
    if (this.teamRunStates.size && ((event.type === "tool_execution_start" || event.type === "tool_execution_end") && event.toolName === "workspace"
      || event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "ubipi-history-changed")) {
      this.scheduleTeamAvailability();
    }
    if (event.type === "agent_settled" || event.type === "compaction_end"
      || (event.type === "extension_ui_request" && event.method === "setStatus"
        && (event.statusKey === "ubipi-history-changed" || event.statusKey === "ubipi-workspace" && workspaceChanged))) {
      this.retain({ type: "invalidate_history" });
      this.scheduleRefresh();
    } else if (lastToolFinished || event.type === "message_end" || event.type === "entry_appended") {
      this.scheduleRefresh();
    }
    if (event.type === "agent_settled" || event.type === "compaction_end" || event.type === "auto_retry_end"
      || event.type === "summarization_retry_finished" || event.type === "queue_update"
      || event.type === "message_end" && event.message.role === "user"
      || event.type === "extension_ui_request" && event.method === "setStatus"
        && ["ubipi-workspace-continuation", "ubipi-dialog"].includes(event.statusKey)) this.scheduleQueue();
  }

  private dispatch(command: RpcCommand & { id: string }): void {
    const history = [...this.historyReads.values()].find(flight => command.type === "prompt" && command.message === flight.message);
    if (history) { history.requestId = command.id; return; }
    const interrupt = [...this.interrupts.values()].find((flight) => command.type === "prompt" && command.message === flight.message);
    if (interrupt) {
      interrupt.requestId = command.id;
      return;
    }
    const flight = [this.bundled, this.bundledInterrupt, ...this.bashFlights.values()].find((flight) => flight?.dispatched && command.type === "prompt" && command.message === flight.message);
    if (flight) {
      flight.requestId = command.id;
      return;
    }
    if (this.rename?.dispatched && command.type === "prompt" && command.message === this.rename.message) {
      this.rename.requestId = command.id;
      return; // The private command envelope is not user input.
    }
    if (command.type === "prompt") {
      // Only a committed editable-queue flight supplies main-turn provenance.
      // Missing provenance must not fall back to whoever controls dispatch now.
      if (this.queueFlight?.dispatched) this.queueFlight.requestId = command.id;
      this.turnRecipient = this.queueFlight?.dispatched ? this.queueFlight.recipient ?? null : null;
      if (this.queueFlight?.dispatched && this.conversation.settled && !this.nativePending && !this.nativeQueueCommands.size) this.mainEffectsAmbiguous = false;
    } else if (command.type === "steer" || command.type === "follow_up") {
      // Native messages may continue inside the same Pi run, before public user
      // events and without another dispatch. Preserve turnRecipient but suppress
      // ambiguous effects until a fresh, fully settled ordinary prompt boundary.
      this.mainEffectsAmbiguous = true;
    }
    if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") {
      this.conversation.fenceHistory();
      this.changed();
    }
    if (this.threadProcess && (command.type === "get_state" || command.type === "get_session_stats")) {
      this.captures.set(command.id, { threadProcess: this.threadProcess, revision: this.runtimeRevision });
    }
  }

  private response(response: RpcResponse, command: RpcCommand & { id: string }): void {
    const history = [...this.historyReads.values()].find(flight => response.id === flight.requestId);
    if (history) {
      try { history.data = history.read.finish(response); }
      catch (error) {
        if (!(error instanceof CommandError)) throw error;
        history.error = error; // Resource/cursor refusals must not stop the process.
      }
      if (history.read.identity.kind === "projection" && !history.error) {
        if (history.terminalCurrent && this.currentHistory(history)) {
          const projection = history.data as FrontendHistory;
          this.retain({ type: "history", ...projection });
          this.projectionBase = { threadProcess: history.threadProcess, identity: history.read.identity, history: projection };
        } else this.refreshAgain = true;
      }
      return;
    }
    if ([...this.interrupts.values()].some((flight) => response.id === flight.requestId)) return;
    if (response.id === this.rename?.requestId || response.id === this.bundled?.requestId || response.id === this.bundledInterrupt?.requestId
      || [...this.bashFlights.values()].some(flight => flight.requestId === response.id)) return;
    // Prompt acceptance precedes its user events in Pi's stdout stream. Record
    // it synchronously, before a later event in the same batch is reduced.
    const flight = this.queueFlight;
    if (flight && response.id === flight.requestId && response.success && response.command === "prompt"
      && (response.data.disposition === "started" || response.data.disposition === "handled")) {
      flight.outcome = { disposition: response.data.disposition };
    }
    if (command.type === "get_state") {
      const capture = this.captures.get(command.id);
      this.captures.delete(command.id);
      if (response.success && response.command === "get_state" && capture && capture.threadProcess === this.threadProcess
        && capture.revision === this.runtimeRevision && this.threadProcess?.interactionRuntime()?.active) {
        if (response.data.sessionId !== this.record.piSessionId || response.data.sessionFile !== this.catalog.sessionFile(this.id)) {
          throw new Error("Pi state changed managed thread identity");
        }
        this.trackCommand(this.catalog.updateTitle(this.id, response.data.sessionName));
        this.retain({ type: "pi_state", state: response.data });
        this.queueBusyRevision = undefined;
        this.changed();
      }
    }
    if (command.type === "get_session_stats") {
      const capture = this.captures.get(command.id);
      this.captures.delete(command.id);
      // Stats are a synchronous snapshot at this stdout position. Streaming
      // changes historyVersion, but does not invalidate a same-runtime count.
      if (response.success && response.command === "get_session_stats" && capture && capture.threadProcess === this.threadProcess
        && capture.revision === this.runtimeRevision && this.threadProcess?.interactionRuntime()?.active) {
        if (response.data.sessionId !== this.record.piSessionId || response.data.sessionFile !== this.catalog.sessionFile(this.id)) {
          throw new Error("Pi stats changed managed thread identity");
        }
        this.retain({ type: "thread_stats", stats: response.data });
      } else this.refreshAgain = true;
    }
    this.scheduleQueue();
    if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") this.conversation.fenceHistory();
    if (command.type === "prompt" && response.success
      && response.command === "prompt" && response.data.disposition === "handled") {
      // Handled slash commands need no agent_settled event to publish their changes.
      this.retain({ type: "invalidate_history" });
      this.scheduleRefresh();
    }
  }

  private historyIdle(): boolean {
    return this.threadProcess?.interactionRuntime()?.active === true && !this.workspacePending()
      && this.conversation.idle && !this.conversation.compacting && !this.conversation.threadState?.isStreaming;
  }

  private currentHistory(flight: HistoryFlight): boolean {
    const runtime = this.threadProcess?.interactionRuntime();
    return flight.threadProcess === this.threadProcess && flight.revision === this.runtimeRevision && runtime?.active === true
      && runtime.id === flight.read.identity.runtimeId && runtime.sessionId === flight.read.identity.sessionId
      && runtime.sessionFile === flight.read.identity.sessionFile && flight.version === this.conversation.historyVersion
      && this.historyIdle() && !this.stopRequested && !this.exit;
  }

  private async readHistory(threadProcess: PiProcess, kind: HistoryKind, check: () => void, since?: string): Promise<HistoryData> {
    // Reserve a slot for internal hydration; observational read pressure must
    // not turn a scheduled refresh into a process failure.
    if (this.historyReads.size >= (kind === "projection" ? 4 : 3)) throw new CommandError("resource_limit", "Too many thread history readers");
    const runtime = threadProcess.interactionRuntime();
    if (!runtime?.active) throw new CommandError("thread_unavailable", "History runtime is unavailable");
    const identity = { version: 1 as const, invocationId: randomUUID(), runtimeId: runtime.id,
      sessionId: this.record.piSessionId, sessionFile: this.catalog.sessionFile(this.id), kind };
    const previous = this.projectionBase;
    const base = kind === "projection" && previous?.threadProcess === threadProcess && previous.identity.runtimeId === identity.runtimeId
      && previous.identity.sessionId === identity.sessionId && previous.identity.sessionFile === identity.sessionFile ? previous : undefined;
    const flight: HistoryFlight = { threadProcess, revision: this.runtimeRevision, read: new HistoryRead(identity, base?.history),
      message: `/${HISTORY_COMMAND} ${JSON.stringify({ ...identity, since, base: base?.identity.invocationId })}` };
    const guard = () => {
      this.catalog.assertExecutionAllowed(); check();
      const current = threadProcess.interactionRuntime();
      if (threadProcess !== this.threadProcess || this.runtimeRevision !== flight.revision || !current?.active || current.id !== identity.runtimeId
        || current.sessionId !== identity.sessionId || current.sessionFile !== identity.sessionFile || this.stopRequested || this.exit) {
        throw new CommandError("stale_runtime", "History context changed");
      }
    };
    this.historyReads.set(identity.invocationId, flight);
    try {
      // Capture around the process's authoritative projection, never at stop time.
      const before = kind === "projection" ? await this.historyFingerprint() : undefined;
      await this.ensureBundledCommand(threadProcess, HISTORY_COMMAND, "service.ts", guard);
      await threadProcess.request({ type: "prompt", message: flight.message }, () => {
        guard();
        if (kind === "projection" && !this.historyIdle()) {
          throw new CommandError("thread_busy", "History capture requires an idle thread");
        }
        flight.version = this.conversation.historyVersion;
      });
      guard();
      if (flight.error) throw flight.error;
      if (!flight.data) throw new Error("Missing history result");
      if (kind === "projection" && before) {
        const history = this.conversation.sectionRevisions().history;
        const after = await this.historyFingerprint();
        guard();
        if (before === after && this.conversation.hydrated
          && history === this.conversation.sectionRevisions().history && this.currentHistory(flight)) {
          this.retainedHistory = { version: before, historyRevision: this.conversation.historyRevision };
        }
      }
      return flight.data;
    } finally { this.historyReads.delete(identity.invocationId); }
  }

  private async historyFingerprint(): Promise<string | undefined> {
    try { return fingerprint(await lstat(this.catalog.sessionFile(this.id), { bigint: true })); }
    catch { return; }
  }

  private async ensureBundledCommand(threadProcess: PiProcess, name: string, source: string, guard: () => void, discovery?: RpcResponse): Promise<void> {
    guard();
    const runtimeId = threadProcess.interactionRuntime()?.id;
    if (!runtimeId) throw new CommandError("stale_runtime", "Bundled command runtime changed");
    const revision = this.runtimeRevision;
    let cached = this.bundledCommands;
    if (!cached || cached.threadProcess !== threadProcess || cached.runtimeId !== runtimeId || cached.revision !== revision) {
      // Discovery belongs to the runtime, not the lifetime of its first viewer.
      const context = () => {
        this.catalog.assertExecutionAllowed();
        const runtime = threadProcess.interactionRuntime();
        if (threadProcess !== this.threadProcess || revision !== this.runtimeRevision || !runtime?.active || runtime.id !== runtimeId
          || runtime.sessionId !== this.record.piSessionId || runtime.sessionFile !== this.catalog.sessionFile(this.id)
          || this.stopRequested || this.exit) throw new CommandError("stale_runtime", "Bundled command context changed");
      };
      const commands = (async () => {
        const response = discovery ?? await threadProcess.request({ type: "get_commands" }, context);
        context();
        if (!response.success || response.command !== "get_commands") throw new Error("Unexpected Pi command discovery response");
        return response.data.commands;
      })();
      this.bundledCommands = cached = { threadProcess, runtimeId, revision, discovery: commands };
    }
    const commands = await cached.discovery.catch((error: unknown) => {
      if (this.bundledCommands === cached) this.bundledCommands = undefined;
      throw error;
    });
    guard();
    // Never let a missing/overridden private command fall through to a model.
    const matches = commands.filter(command => command.name === name && command.source === "extension");
    if (matches.length !== 1 || matches[0]!.sourceInfo?.path !== join(this.options.appRoot, "pi", "extensions", source)) {
      throw new CommandError("unsupported_command", `Bundled capability is missing or ambiguous: ${name}`);
    }
  }

  /** Refresh live state even during workspace continuation; history needs idle.
   * Capture fences apply at dispatch and terminal stdout positions.
   */
  private refreshConversation(checkRuntime?: () => void): Promise<void> {
    if (this.refresh) return this.refresh;
    const threadProcess = this.threadProcess;
    if (!threadProcess?.interactionRuntime()?.active || this.stopRequested || this.exit) return Promise.resolve();
    this.refresh = (async () => {
      do {
        this.refreshAgain = false;
        const revision = this.runtimeRevision;
        const stateGuard = () => {
          checkRuntime?.();
          if (threadProcess !== this.threadProcess || revision !== this.runtimeRevision || !threadProcess.interactionRuntime()?.active || this.stopRequested || this.exit) {
            throw new CommandError("stale_runtime", "State capture context changed");
          }
        };
        const guard = () => {
          stateGuard();
          if (!this.historyIdle()) throw new CommandError("stale_runtime", "History capture context changed");
        };
        try {
          await threadProcess.request({ type: "get_state" }, stateGuard);
          if (threadProcess !== this.threadProcess || revision !== this.runtimeRevision) { this.refreshAgain = true; return; }
          if (checkRuntime) {
            checkRuntime();
            this.checkIdentity();
          }
          await threadProcess.request({ type: "get_session_stats" }, stateGuard);
          if (threadProcess !== this.threadProcess || revision !== this.runtimeRevision) { this.refreshAgain = true; return; }
          if (!this.historyIdle()) return;
          if (checkRuntime || !this.conversation.hydrated) await this.readHistory(threadProcess, "projection", guard);
        } catch (error) {
          if (!(error instanceof CommandError) || !["stale_runtime", "thread_busy"].includes(error.code)) throw error;
          // A handoff can invalidate queued reads before dispatch or capture.
          // Runtime/workspace readiness or settlement resumes refresh; preserve
          // coalesced signals without retrying an inactive or busy runtime.
          if (error.code !== "thread_busy") this.refreshAgain = true;
          return;
        }
      } while (this.refreshAgain && threadProcess === this.threadProcess && this.historyIdle() && !this.stopRequested && !this.exit
        && (checkRuntime || !this.navigationRefreshPending()));
    })().catch((error: unknown) => { this.refreshAgain = false; throw error; }).finally(() => {
      this.refresh = undefined;
      // A settlement/runtime signal can arrive while get_state is pending or in
      // the same stdout batch as its response. Do not lose that coalesced read.
      if (this.refreshAgain && this.threadProcess?.interactionRuntime()?.active && !this.stopRequested && !this.exit) this.scheduleRefresh();
    });
    return this.refresh;
  }

  private scheduleRefresh(): void {
    // Startup owns its final baseline after trust and workspace restoration.
    if (this.phase === "initializing") return;
    // Defer dispatch until the current stdout batch has finished reducing. A
    // rejected refresh fences the owner; it never retries an execution command.
    void Promise.resolve().then(() => {
      // Navigation owns its completion refresh, including runtime-change/history signals.
      if (this.refresh) { this.refreshAgain = true; return; }
      if (!this.navigationRefreshPending()) return this.refreshConversation();
    }).catch((error: unknown) => {
      if (this.stopRequested || this.exit) return;
      if (error instanceof CommandError && ["resource_limit", "resource_unavailable", "thread_busy", "stale_runtime"].includes(error.code)) {
        console.error(JSON.stringify({ type: "history_refresh_refused", code: error.code }));
        return;
      }
      this.error ??= asError(error);
      if (this.threadProcess) void this.threadProcess.stop();
      this.changed();
    });
  }

  private navigationRefreshPending(): boolean {
    return this.bundled?.dispatched === true && ["history.navigate", "thread.handoff"].includes(this.bundled.operation);
  }

  private updateSubagentRuns(raw?: string): void {
    let payload: unknown;
    try { payload = raw === undefined ? { runs: [] } : JSON.parse(raw); } catch { return; }
    if (!object(payload) || !Array.isArray(payload.runs)) return;
    const subagentRuns: ThreadActivity["subagentRuns"] = [];
    const runStates: typeof this.teamRunStates = new Map();
    for (const run of payload.runs) {
      if (!object(run) || typeof run.runId !== "string") continue;
      if (typeof run.runtimeId === "string" && typeof run.settled === "boolean"
        && typeof run.closing === "boolean" && typeof run.accepting === "boolean") {
        runStates.set(run.runId, { runtimeId: run.runtimeId, settled: run.settled,
          closing: run.closing, accepting: run.accepting, stopped: !!run.stopReason });
      }
      if (typeof run.status !== "string") continue;
      const assignment = Array.isArray(run.assignments) ? run.assignments.at(-1) : undefined;
      const pendingRequests: ThreadActivity["subagentRuns"][number]["pendingRequests"] = [];
      for (const request of Array.isArray(run.permissionRequests) ? run.permissionRequests : []) {
        if (!object(request) || request.state !== "pending" || typeof request.id !== "string" || typeof request.assignmentId !== "string") continue;
        pendingRequests.push({ id: request.id, assignmentId: request.assignmentId, kind: "permission",
          tool: typeof request.tool === "string" ? request.tool : undefined });
      }
      subagentRuns.push({ runId: run.runId, status: run.status,
        execution: typeof run.execution === "string" ? run.execution : undefined,
        writerOwned: run.writerOwned === true, readyForReview: run.readyForReview === true, quiescent: run.quiescent === true,
        hasPatch: typeof run.patchPath === "string" && run.patchPath !== "",
        assignment: object(assignment) && typeof assignment.id === "string" ? { id: assignment.id,
          outcome: typeof assignment.outcome === "string" ? assignment.outcome : undefined } : undefined,
        pendingRequests, integration: typeof run.integration === "string" ? run.integration : undefined,
        integrationReason: typeof run.integrationReason === "string" ? run.integrationReason : undefined,
        error: typeof run.error === "string" ? run.error : undefined,
        cleanupError: typeof run.cleanupError === "string" ? run.cleanupError : undefined,
        slug: typeof run.slug === "string" ? run.slug : undefined,
        title: typeof run.title === "string" ? run.title : undefined,
        agent: typeof run.agent === "string" ? run.agent : undefined,
        role: typeof run.role === "string" ? run.role : undefined,
        accessMode: typeof run.accessMode === "string" ? run.accessMode : undefined,
        selectedModel: object(run.selectedModel) && typeof run.selectedModel.provider === "string" && typeof run.selectedModel.id === "string"
          ? { provider: run.selectedModel.provider, id: run.selectedModel.id } : undefined,
        progress: typeof run.progress === "string" ? run.progress : undefined });
    }
    const hadTeam = this.teamRunStates.size > 0;
    this.teamRunStates = runStates;
    this.teamParentRuntimeId = typeof payload.parentRuntimeId === "string" ? payload.parentRuntimeId : undefined;
    if (hadTeam || runStates.size) this.scheduleTeamAvailability();
    if (isDeepStrictEqual(this.subagentRuns, subagentRuns)) return;
    this.subagentRuns = subagentRuns;
    this.changed();
  }

  private retain(change: ConversationChange): void {
    if (change.type === "runtime_ended") {
      this.subagentRuns = [];
      if (this.teamRunStates.size) this.scheduleTeamAvailability();
      this.teamRunStates.clear();
      this.teamParentRuntimeId = undefined;
    }
    if (change.type === "history" || change.type === "invalidate_history" || change.type === "event"
      && ["message_start", "message_end", "entry_appended"].includes(change.event.type)) this.retainedHistory = undefined;
    if (change.type === "history") { this.preview = undefined; this.previewGeneration++; }
    // Projection messages are private parsed data. Own them directly so the
    // next projection can share these objects without touching the live clone boundary.
    this.conversation.apply(change.type === "history" ? change : structuredClone(change));
    if (change.type === "invalidate_history" && this.refresh) this.refreshAgain = true;
    // Frontends refresh revisioned snapshots on checkpoints. Only the event
    // type is needed for refresh cadence; do not relay private Pi payloads.
    if (change.type === "event") this.publish({ conversation: { type: "event", event: { type: change.event.type } } });
    else if (change.type === "history" || change.type === "pi_state") this.publish({});
    else this.publish({ conversation: change });
  }

  refreshTeamAvailability(): void {
    if (this.viewers.size && this.host?.teamMessageable(this) !== this.publishedTeamMessageable) {
      this.publish({ owner: this.ownerState() });
    }
  }

  private scheduleTeamAvailability(): void {
    if (this.teamRefreshScheduled) return;
    this.teamRefreshScheduled = true;
    queueMicrotask(() => {
      this.teamRefreshScheduled = false;
      this.host?.refreshTeamAvailability(this);
    });
  }

  private publish(change: Pick<OwnedThreadUpdate, "owner" | "conversation" | "effect" | "command" | "acceptedQueue" | "closeFrontend">): void {
    if (this.teamRunStates.size && (!change.conversation || change.owner)) this.scheduleTeamAvailability();
    if (change.owner?.teamMessageable !== undefined) this.publishedTeamMessageable = change.owner.teamMessageable;
    const update: OwnedThreadUpdate = {
      threadId: this.id, serviceEpoch: this.catalog.epoch, runtimeRevision: this.runtimeRevision,
      sequence: ++this.sequence, ...change,
    };
    if (!this.viewers.size) return;
    let line = JSON.stringify(update);
    if (Buffer.byteLength(line) > 256 * 1024 && (update.conversation || update.acceptedQueue)) {
      // Large live payloads are already retained by the owner. Both consumers
      // read revisioned snapshots on a checkpoint; no healthy viewer must queue
      // a duplicate multi-MiB event just to learn that its baseline changed.
      delete update.conversation; delete update.acceptedQueue;
      line = JSON.stringify(update);
    }
    this.publications.push(line);
    if (this.publishing) return;
    this.publishing = true;
    try {
      // Dropping a slow controller revokes its grant synchronously, which can
      // publish again. Finish this fanout before delivering that newer sequence.
      for (let line = this.publications.shift(); line !== undefined; line = this.publications.shift()) {
        for (const viewer of this.viewers) viewer.push(line);
      }
    } finally { this.publishing = false; }
  }

  private syncRevision(): void {
    const revision = this.threadProcess?.interactionRevision ?? 0;
    if (revision !== this.processRevision) {
      this.projectionBase = undefined;
      this.bundledCommands = undefined;
      if (this.processRevision > 0) {
        this.preview = undefined;
        this.previewGeneration++;
      }
      this.queueRunPending = false;
      this.sentProjectMessages.clear();
      this.projectMessageStarting = false;
      this.announcedProjectMessage = undefined;
      this.turnRecipient = undefined;
      this.mainEffectsAmbiguous = false;
    }
    this.runtimeRevision += revision - this.processRevision;
    this.processRevision = revision;
  }

  private checkIdentity(): void {
    const runtime = this.threadProcess?.interactionRuntime();
    const state = this.conversation.threadState;
    const sessionFile = runtime?.active && runtime.sessionId === this.record.piSessionId ? this.catalog.sessionFile(this.id) : undefined;
    // Runtime lifecycle identity remains authoritative while a handoff's cached
    // get_state snapshot is absent. Never block cancellation on that cache.
    if (!runtime?.active || runtime.sessionId !== this.record.piSessionId || runtime.sessionFile !== sessionFile
      || state && (state.sessionId !== this.record.piSessionId || state.sessionFile !== sessionFile)) {
      throw new Error("Pi runtime changed managed thread identity or became unavailable");
    }
  }

  private checkStatusIdentity(status: { cwd: string; sessionFile: string }): void {
    const runtime = this.threadProcess?.interactionRuntime();
    if (!runtime?.active || status.cwd !== runtime.cwd || status.sessionFile !== runtime.sessionFile) throw new Error("Pi startup status targets a different runtime");
  }

  private workspacePending(): boolean { return this.workspace?.transitionPending === true; }

  private checkWorkspaceTransition(): void {
    if (this.workspace?.transitionError) throw new Error(this.workspace.transitionError);
  }

  private usableWorkspace(): boolean {
    const runtime = this.threadProcess?.interactionRuntime();
    return !!runtime?.active && runtime.sessionId === this.record.piSessionId && runtime.sessionFile === this.catalog.sessionFile(this.id)
      && this.trustProcessRevision === this.processRevision && this.workspaceProcessRevision === this.processRevision
      && this.trust?.state === "ready" && this.trust.cwd === runtime.cwd && this.trust.sessionFile === runtime.sessionFile
      && this.workspace?.transitionPending === false && !this.workspace.transitionError
      && this.workspace.cwd === runtime.cwd && this.workspace.sessionFile === runtime.sessionFile;
  }

  private checkRunning(): void {
    this.catalog.assertExecutionAllowed();
    if (this.stopRequested) throw new Error("Thread startup was stopped");
    if (this.error) throw this.error;
    if (this.exit) throw new Error(this.exit.error ?? "Pi exited during startup");
  }

  private changed(): void {
    this.publish(this.viewers.size ? { owner: this.ownerState() } : {});
    this.scheduleQueue();
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}

function modeOperation(operation: string): boolean {
  return ["access.set", "access.cycle", "integration.set", "integration.cycle", "review.set", "review.cycle"].includes(operation);
}

// Thread operations that report Busy while in flight, with their footer label.
const BUSY_LABELS: Partial<Record<string, string>> = {
  "history.navigate": "switching branch", "history.delete": "deleting branch", "history.prune": "pruning history",
  "history.clone": "cloning history", "history.fork": "forking history", "thread.handoff": "writing handoff",
  "workspace.refresh": "refreshing checkout", "workspace.enter": "entering workspace", "workspace.integrate": "integrating workspace", "workspace.revert": "reverting workspace",
  "workspace.undo": "undoing integration", "workspace.discard": "discarding workspace",
};

function busyOperation(flight: { operation: string } | undefined): boolean {
  return !!flight && BUSY_LABELS[flight.operation] !== undefined;
}

/** Operations that copy this thread into a new thread. */
function detachingOperation(operation: string): boolean {
  return operation === "thread.handoff" || operation === "history.clone" || operation === "history.fork";
}

function contextOperation(operation: string): boolean {
  return operation === "history.navigate" || operation === "history.delete" || operation === "history.prune" || operation.startsWith("workspace.");
}

// serviceUi envelopes plain generic confirmation titles. No frontend-specific UI.
// Threads started by an older version still say "commands".
function bashInterruptInteraction(title: string): boolean {
  try {
    const value: unknown = JSON.parse(title);
    return object(value) && value.kind === "ubipi_service_dialog" && (value.title === "Stop running background jobs too?" || value.title === "Stop running background commands too?");
  } catch { return false; }
}

function sideInteraction(title: string): boolean {
  try { const value: unknown = JSON.parse(title); return object(value) && typeof value.sideDialogId === "string"; }
  catch { return false; }
}

class QueueDeferred extends Error {}
function queueError(error: unknown): { code: string; message: string } {
  if (error instanceof CommandError) return { code: error.code, message: error.message };
  if (error instanceof PiCommandError && error.outcome === "rejected") return { code: "pi_rejected", message: error.message };
  return { code: "delivery_uncertain", message: unconfirmedCommand("prompt.submit") };
}

const COMMAND_LABELS: Record<string, string> = {
  "turn.abort": "Stop generation", "model.set": "Change model", "thinking.set": "Change thinking level",
  "followUp.submit": "Send follow-up", "team.message": "Send team message",
  "interaction.respond": "Answer request", "interaction.cancel": "Cancel request",
};
function unconfirmedCommand(operation: string): string {
  if (operation === "thread.kill") return "Couldn't confirm that thread stopped.";
  if (operation === "thread.restart") return "Couldn't confirm that thread restarted.";
  if (operation === "prompt.submit") return "Couldn't confirm that your prompt was sent. Check thread before sending it again.";
  return `Couldn't confirm that "${COMMAND_LABELS[operation] ?? operation.replaceAll(".", " ")}" finished. Check thread before trying again.`;
}
function cleanupUnconfirmed(root: string): string {
  return `Couldn't confirm that everything in thread stopped. Some commands may still be running on ${hostname()}.\n`
    + `Thread is locked until you recover it. Check for leftover processes, then ${forcedRestart(root)}`;
}
function threadNames(threads: OwnedThread[]): string {
  const names = threads.slice(0, 10).map((thread) => `"${thread.name || thread.id}"`).join(", ");
  return threads.length > 10 ? `${names} and ${threads.length - 10} more` : names;
}

function asError(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }

/** A stable ID for one tool call, so a retry repeats the same request. */
function requestUuid(...parts: string[]): string {
  const hex = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}
