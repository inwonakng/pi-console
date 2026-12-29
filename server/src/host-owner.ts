import { HISTORY_COMMAND, HISTORY_STATUS, HistoryRead, savedHistoryPreview, type HistoryIdentity, type HistoryKind, type HistoryData } from "./session-history.js";
import { lstat, open } from "node:fs/promises";
import { WorkerSession, workerLaunch } from "./worker-session.js";
import { PROJECT_MESSAGE, TEAM_DELIVER_COMMAND, TEAM_DELIVERY_RESULT, WORKER_REQUEST, recordTeamPost, teamBoardPath, validTeamMessage, type ProjectPost, type TeamDelivery } from "../../pi/extensions/shared/team.mjs";
import { EventEmitter } from "node:events";
import { DESKTOP_NOTIFICATION_STATUS, validDesktopNotification, type DesktopNotification } from "../../pi/extensions/shared/desktop-notification.mjs";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { WorkspaceReviews, type ReviewMutation } from "./workspace-reviews.js";
import { fingerprint, readRecentTeamPosts, readResource, completeFiles, completeDirectory, type ResourceContext } from "./resource-reads.js";
import { INSTRUCTIONS_BYTES, projectEdit, validInstructions, validHostId, validMemoryName, validProjectId } from "./project-definition.js";
import { checkHostName, checkRequest, checkTarget, checkTexts } from "./thread-requests.js";
import { ProjectStore, type Project, type ProjectSummary } from "./project-store.js";
import { projectRunContext, publishingThread, threadToolSelection, type ThreadToolSelection } from "./project-session.js";
import { ThreadBranches, type ThreadBranch } from "./thread-branches.js";
import { REOPEN_MS, ThreadHost, Undeliverable, type ProjectReply } from "./thread-host.js";
import { ProjectDatabase } from "./project-database.js";
import { ThreadStore } from "./thread-store.js";
import type { SummaryRequest } from "./thread-summaries.js";
import { HubStore } from "./hub-store.js";
import { ProjectHub, type HubProjectFields, type ProjectThread, type StartRequest, type ThreadDetails } from "./project-hub.js";
import { hostCommand, hostFingerprint, hostOrganization, type HostReceipt } from "./host-commands.js";
import { inspectEpoch, SIDE_AGENT_LABEL } from "../../pi/scripts/managed-process.mjs";
import { LINUX_SESSION_NETWORK_LABEL } from "../../pi/scripts/linux-session-network.mjs";
import { createHash, randomUUID } from "node:crypto";
import { SavedHelperUnresolved, withSavedSessionHelper, type SavedPreview, type SavedSessionRequest } from "./saved-sessions.js";
import { isAbsolute, join } from "node:path";
import type { RpcCommand, RpcExtensionUIResponse, RpcResponse, RpcSessionState } from "@earendil-works/pi-coding-agent";
import { PiCommandError, PiProcess, type PiExit, type PiProcessOptions } from "./pi-process.js";
import type { InteractionSnapshot } from "./pi-interactions.js";
import { dialogRequest, object, type PiEvent } from "./pi-records.js";
import { PiConversation, messageKey, type ConversationChange, type ConversationSnapshot, type ConversationRevisions, type ConversationSections, type FrontendEffect, type FrontendHistory } from "./pi-conversation.js";
import { SessionSubscription } from "./session-subscription.js";
import { CommandError, SessionControl, commandFingerprint, sessionCommand, type CommandReceipt, type Controller,
  type ControlGrant, type SessionCommand, validPromptText } from "./session-commands.js";
import { managementCommand, managementFingerprint, type ManagementCommand } from "./session-management.js";
import { SessionCatalog, type CatalogSession, type CatalogSummary, type Channel } from "./session-catalog.js";
import { QueueReservations, editableItem, STARTUP_OPERATIONS, validStartupSettings, type StartupSetting, type StartupSettings, type ThreadStartup, type AcceptedQueueItem, type AcceptedQueueSnapshot } from "./session-queue.js";
import { RENAME_COMMAND, RENAME_RESULT, renameResult, type RenameResult } from "./session-rename.js";
import { prepareHostResources, type HostResources } from "./host-resources.js";
import { readHostOptions, type HostOptions } from "./host-options.js";
import { HelperUnresolved, runHelper } from "./unsaved-helper.js";
import { isNative, nativeCommand, readCommand, validRead, type NativeOperation } from "./session-operations.js";
import { isBundled, BASH_TRANSITION_COMMAND, type BashTransitionPayload, BUNDLED_SOURCES, OPERATION_RESULT, operationCommand, operationResult, type BundledOperation, type OperationResult } from "./session-bundled.js";
import { bashOperation } from "./session-bash.js";
import { executePeerBash } from "./peer-bash.js";
import { workerFailure, logWorkerFailure, type WorkerFailure } from "./worker-diagnostics.js";

type TrustStatus = { state: "pending" | "ready" | "restart" | "error"; cwd: string; sessionFile: string; error?: string };
type WorkspaceStatus = { cwd: string; sessionFile: string; transitionPending: boolean; transitionError?: string; [key: string]: unknown };
type BundledFlight = {
  worker: PiProcess; revision: number; runtimeId: string; invocationId: string; operation: BundledOperation["operation"];
  message: string; dispatched: boolean; requestId?: string; result?: OperationResult; resultRevision?: number; recipient?: Controller;
  bashJobId?: string; cancelWaitId?: string; cancelled?: boolean;
};
type RuntimeCommands = Extract<RpcResponse, { command: "get_commands"; success: true }>["data"]["commands"];
type HistoryFlight = {
  worker: PiProcess; revision: number; read: HistoryRead; message: string; requestId?: string;
  version?: number; terminalCurrent?: boolean; data?: HistoryData; error?: CommandError;
};
type InterruptFlight = { runtimeId: string; message: string; requestId?: string; result?: OperationResult; team?: { claim: () => TeamDelivery; claimed: boolean } };
type TeamRuntime = { worker: PiProcess; revision: number; check: () => void };
type RenameFlight = {
  worker: PiProcess; revision: number; runtimeId: string; invocationId: string;
  message: string; dispatched: boolean; requestId?: string; result?: RenameResult;
};
type SessionActivity = {
  status: "Starting" | "Stopping" | "Stopped" | "Error" | "Waiting" | "Compacting" | "Retrying" | "Working" | "Busy" | "Done" | "Idle";
  /** Short label of the session operation that makes the session Busy. */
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
export type OwnedSessionState = SessionActivity & {
  parentSessionId?: string;
  sessionId: string;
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
  lastFailure?: WorkerFailure;
  exit?: PiExit;
  startupTimings?: { validationMs: number; workerMs: number; historyMs: number;
    rpcReadyMs: number; commandDiscoveryMs: number; historyCapabilityMs: number; trustMs: number; workspaceMs: number };
};
export type SnapshotCursor = { sessionId: string; serviceEpoch: string; runtimeRevision: number; conversationRevisions: ConversationRevisions; historyDelta?: true };
export type OwnedSessionSnapshot = OwnedSessionState & { sequence: number; preview?: FrontendHistory; conversation: ConversationSnapshot; conversationRevisions: ConversationRevisions; commands: CommandReceipt[]; acceptedQueue: AcceptedQueueSnapshot };
export type OwnedSessionPatch = Omit<OwnedSessionSnapshot, "conversation"> & { conversationSections: ConversationSections };
export type OwnedSessionSummary = Pick<OwnedSessionState, "phase" | "runtimeRevision" | "controller" | keyof SessionActivity> & {
  sequence: number;
  piState?: Pick<RpcSessionState, "isStreaming" | "isCompacting" | "pendingMessageCount">;
  pendingInteractions: number;
  accessMode?: string; integrationMode?: string; cwd: string; project?: string;
};
export type HostSummaries = {
  /** `branches`: what a project's thread published. */
  sessions: (Omit<CatalogSummary, "archived"> & { archived?: true; live?: OwnedSessionSummary; branches?: ThreadBranch[] })[];
  /** Hub only. */
  projects?: (ProjectSummary & HubProjectFields & { coordinatorSessionId?: string })[];
  hostId: string;
  channel: Channel;
  serviceEpoch: string;
};
export type OriginNotification = DesktopNotification & { hostId: string; serviceEpoch: string; sessionId: string };
export type EffectOffer = {
  id: string; policy: "recipient_bound"; source: "owned_pi_stream";
  recipient: { attachmentId: string; grantId: string };
  runtimeId: string; cwd: string; data: FrontendEffect;
};
export type OwnedSessionUpdate = {
  sessionId: string;
  serviceEpoch: string;
  runtimeRevision: number;
  sequence: number;
  owner?: OwnedSessionState;
  closeFrontend?: { attachmentId: string; commandId: string };
  conversation?: Exclude<ConversationChange, { type: "history" | "event" | "pi_state" }>
    | { type: "event"; event: { type: Extract<ConversationChange, { type: "event" }>["event"]["type"] } };
  effect?: EffectOffer;
  command?: CommandReceipt;
  acceptedQueue?: AcceptedQueueSnapshot;
};
export type HostOwnerOptions = {
  root?: string;
  channel: Channel;
  binary: string;
  appRoot: string;
  environment?: NodeJS.ProcessEnv;
  systemdUnit?: string;
  provider?: string;
  model?: string;
  /** Own the project definitions, memory and coordinators. */
  projectHub?: boolean;
  /** Only the network service brokers remote Bash for its ordinary sessions. */
  remoteBash?: boolean;
};

const HOST_OPTIONS_TTL_MS = 60_000;
/** Longer than the helper's own limit for its model call. */
const SUMMARY_MS = 3 * 60 * 1000;
const MAX_HOST_OPTIONS = 32;
type CachedHostOptions = { options: HostOptions; expiresAt: number };

/** Private host composition, not a daemon or an authenticated application API. */
export class HostOwner {
  readonly notifications = new EventEmitter<{ notification: [OriginNotification] }>();
  private readonly sessions = new Map<string, OwnedSession>();
  private closing = false;
  private hostAdmission: Promise<void> = Promise.resolve();
  private hostAdmitting = 0;
  private draining = false;
  private readonly hostOptionsCache = new Map<string | undefined, CachedHostOptions>();
  private readonly hostOptionsFlights = new Map<string | undefined, Promise<CachedHostOptions>>();
  private readonly savedMutations = new Set<string>();
  private helperUnresolved?: Error;
  private workspaceCleanup?: Promise<void>;
  private workspaceCleanupRunning = false;
  private readonly peerBashLifetime = new AbortController();
  private readonly peerBashRuns = new Set<ReturnType<typeof executePeerBash>>();
  readonly threads: ThreadHost;
  private readonly branches: ThreadBranches;
  private readonly hub?: ProjectHub;

  private constructor(private readonly catalog: SessionCatalog, private readonly options: HostOwnerOptions & { environment: NodeJS.ProcessEnv }, private readonly resources: HostResources,
    private readonly projects: ProjectStore, private readonly projectDatabase: ProjectDatabase) {
    this.branches = new ThreadBranches(join(catalog.root, "workspaces"));
    this.threads = new ThreadHost(new ThreadStore(projectDatabase), projects, catalog, { hostId: catalog.hostId, lookup: (id) => this.lookup(id),
      resume: (id) => this.resume(id), admit: (run) => this.admitThread(run), putAway: (id) => this.putAwayCheck(id), summarize: (request, signal) => this.summarizeThread(request, signal) });
    if (projects.hub) {
      this.hub = new ProjectHub(new HubStore(projectDatabase), projects, catalog, { hostId: catalog.hostId, channel: options.channel, threads: this.threads,
        lookup: (id) => this.lookup(id), openCoordinator: (id) => this.openCoordinator(id, () => undefined), summaries: () => this.summaries() });
    }
    void catalog.whenFailed.then((error) => {
      for (const session of this.sessions.values()) session.storageFailed(error);
    });
  }

  static async open(options: HostOwnerOptions): Promise<HostOwner> {
    if (!isAbsolute(options.binary) || !isAbsolute(options.appRoot)) throw new Error("Service launch paths must be absolute");
    if (options.provider && !options.model) throw new Error("Selecting a Pi provider also requires a model");
    const resources = await prepareHostResources(options);
    const pinned = { ...options, root: resources.root, binary: resources.binary, appRoot: resources.appRoot, environment: { ...resources.environment } };
    const catalog = await SessionCatalog.open(pinned);
    try {
      const manifest = join(catalog.root, `resources-${catalog.epoch}.json`);
      const file = await open(manifest, "wx", 0o600);
      try { await file.writeFile(JSON.stringify({ buildId: resources.buildId, files: resources.files, resolutions: resources.resolutions, lookup: resources.lookup })); await file.sync(); }
      finally { await file.close(); }
      pinned.environment.PI_CONSOLE_RESOURCE_MANIFEST = manifest;
      pinned.environment.PI_CONSOLE_BUILD_ID = resources.buildId;
      pinned.environment.PI_CONSOLE_PROCESS_REGISTRY = catalog.processRegistry;
      pinned.environment.PI_CONSOLE_OWNER_EPOCH = catalog.epoch;
      return new HostOwner(catalog, pinned, resources, await ProjectStore.open(catalog.root, options.projectHub === true), await ProjectDatabase.open(catalog.root));
    } catch (error) { await catalog.close(); throw error; }
  }

  get shutdownStarted(): boolean { return this.closing; }

  async runPeerBash(command: string, timeout: number, signal: AbortSignal): ReturnType<typeof executePeerBash> {
    this.assertOpen();
    this.assertAdmission();
    this.catalog.assertLaunchAllowed();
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
  get buildId(): string { return this.resources.buildId; }
  get hostId(): string { return this.catalog.hostId; }
  get serviceEpoch(): string { return this.catalog.epoch; }
  list(): (CatalogSession & { live?: OwnedSessionSummary })[] {
    // Old catalog JSON can still contain a group. Keep it on disk but off the wire.
    return this.catalog.list().map(({ group: _, ...record }: CatalogSession & { group?: unknown }) => {
      const session = this.lookup(record.id);
      return { ...record, ...(session ? { live: session.summary() } : {}) };
    });
  }

  /** Owner-local display projection only; never subscribes to workers or other hosts. */
  summaries(): HostSummaries {
    const records = this.catalog.listSummaries();
    const projects = this.projects.hub ? this.projects.summaries().map((project) => {
      const coordinator = records.find((record) => record.role === "coordinator" && record.projectId === project.id);
      return { ...project, ...(coordinator ? { coordinatorSessionId: coordinator.id } : {}), ...this.hub?.projectFields(project.id) };
    }) : undefined;
    const published = this.branches.read();
    return { sessions: records.map(({ archived, ...record }) => {
      const session = this.lookup(record.id);
      const branches = record.projectId ? published.get(record.id) : undefined;
      return { ...record, name: session?.name || record.name, ...(archived === true ? { archived: true as const } : {}), ...(branches ? { branches } : {}),
        ...(session ? { live: session.summary() } : {}) };
    }), ...(projects ? { projects } : {}), hostId: this.hostId, channel: this.options.channel, serviceEpoch: this.serviceEpoch };
  }

  get projectHub(): boolean { return this.projects.hub; }
  refreshProjects(): Promise<void> { return this.projects.refresh(); }

  async checkoutProject(projectId: unknown, repo: unknown): Promise<{ path: string }> {
    this.assertOpen();
    if (!validProjectId(projectId) || typeof repo !== "string") throw new CommandError("invalid_command", "Invalid project or repository");
    return { path: await this.projects.directory(projectId, repo) };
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
    const edit = projectEdit(input);
    this.assertOpen();
    const project = await this.projects.edit(edit, () => { this.assertOpen(); admission(); });
    this.hub?.changed();
    return project;
  }

  private scheduleTimer?: NodeJS.Timeout;
  private readonly waking = new Set<string>();

  openProjects(): void {
    this.threads.open();
    this.hub?.open();
    this.scheduleTimer ??= setInterval(() => {
      if (this.draining || this.closing) return;
      for (const id of this.catalog.schedules.due()) {
        if (this.waking.has(id)) continue;
        this.waking.add(id);
        // Admit opening a worker alongside other host operations. Never hold the lane for a check or dialog.
        void this.wakeSession(id).catch(error => {
          if (!this.closing && !this.draining) console.error("Schedule delivery failed", id, error);
        }).finally(() => this.waking.delete(id));
      }
    }, 1000);
  }

  private async wakeSession(id: string): Promise<void> {
    const session = await this.admitThread(async () => {
      const record = this.catalog.getMetadata(id);
      if (record.archived || record.deleted || record.parentSessionId || record.check || record.stopReason === "user") {
        this.catalog.schedules.pauseSession(id, record.deleted);
        return;
      }
      if (!this.lookup(id) && record.stopReason === "error" && record.lastFailure?.phase === "initializing") {
        this.catalog.schedules.pauseSession(id, false, "Could not start session; check worker diagnostics");
        return;
      }
      if (record.projectId && this.projects.hub) await this.projects.requireActive(record.projectId);
      return this.lookup(id) ?? this.resume(id);
    });
    if (session && !this.draining && !this.closing) await session.wakeSchedule();
  }

  /** Stop the hub's connections. The threads on this host continue. */
  closeHub(): void { this.hub?.close(); }

  private requireHub(): ProjectHub {
    if (!this.hub) throw new CommandError("unsupported_command", "Threads are managed on the hub");
    this.assertOpen();
    return this.hub;
  }

  /** For clients: cancel a start no host has accepted, or dismiss a failed one. */
  cancelThreadStart(input: unknown): void { this.requireHub().cancel(input, true); }

  // For a coordinator's tools. The project is always the calling session's own. `requestId` names one
  // call, so repeating it with the same arguments does nothing more.

  async startThread(callerId: string, requestId: string, request: StartRequest): Promise<{ threadId: string; hostId: string; hostAlias: string }> {
    return this.requireHub().start(this.coordinatorProject(callerId), requestUuid(callerId, "start", requestId), request);
  }

  async messageThread(callerId: string, requestId: string, request: { threadId: string; text: string }): Promise<{ messageId: string }> {
    return this.requireHub().message(this.coordinatorProject(callerId), requestUuid(callerId, "message", requestId), request);
  }

  listThreads(callerId: string): ProjectThread[] { return this.requireHub().list(this.coordinatorProject(callerId)); }

  async readThread(callerId: string, threadId: string): Promise<ThreadDetails> { return this.requireHub().read(this.coordinatorProject(callerId), threadId); }

  cancelThread(callerId: string, threadId: string): void { this.requireHub().cancel({ projectId: this.coordinatorProject(callerId), threadId }, false); }

  /** From a session's own extensions. The caller is the session that owns the process, never a field of the request. */
  async projectRequest(caller: OwnedSession, { call, requestId, params }: Record<string, unknown>): Promise<unknown> {
    if (this.sessions.get(caller.id) !== caller || !object(params)) throw new Error("Invalid project request");
    const { id } = caller;
    if (call === "schedule" || call === "schedule.check") {
      const session = this.catalog.getMetadata(id);
      if (session.check || session.parentSessionId || session.deleted || session.archived || session.stopReason === "user" || !caller.ready) throw new Error("Schedules unavailable in this session");
      if (call === "schedule.check") {
        if (typeof params.run !== "string" || session.role) throw new Error("Invalid check");
        return this.catalog.schedules.checked(id, params.run, params);
      }
      return this.catalog.schedules.request(id, params, !session.role);
    }
    if (call === "context") {
      const session = this.catalog.getMetadata(id);
      return projectRunContext(this.projects, session, {
        parent: session.parentSessionId ? this.catalog.find(session.parentSessionId) : undefined,
        hostId: this.hostId, hosts: () => this.hub?.hosts(), stopSignal: caller.stopSignal,
      });
    }
    if (call === "thread") return this.projectThread(caller);
    if (call === "check_target") {
      checkTexts(params);
      return this.checkTarget(caller, params);
    }
    if (call === "check") {
      if (typeof requestId !== "string" || !requestId) throw new Error("Invalid project request");
      return this.requestCheck(caller, requestId, params);
    }
    if (call === "thread_start" || call === "thread_message") {
      if (typeof requestId !== "string" || !requestId) throw new Error("Invalid project request");
      return call === "thread_start" ? this.startThread(id, requestId, params as StartRequest) : this.messageThread(id, requestId, params as { threadId: string; text: string });
    }
    const projectId = this.coordinatorProject(id);
    switch (call) {
      case "thread_list": return this.listThreads(id);
      case "thread_read": return this.readThread(id, String(params.threadId));
      case "thread_cancel": return this.cancelThread(id, String(params.threadId));
      case "project_memory": return this.projectMemory(projectId, params);
      case "project_instructions": {
        // Checked before the extension asks the user, so nobody approves text that cannot be saved.
        if (params.proposed !== undefined && !validInstructions(params.proposed)) throw new CommandError("invalid_command", `Instructions must be text of at most ${INSTRUCTIONS_BYTES / 1024} KiB`);
        // The extension has the user's approval for a change.
        const { name, instructions, revision } = params.instructions === undefined ? await this.projects.read(projectId)
          : await this.editProject({ action: "instructions", projectId, expectedRevision: params.revision, instructions: params.instructions }, () => undefined);
        return { name, instructions, revision };
      }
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

  private projectThread(caller: OwnedSession): ReturnType<typeof publishingThread> {
    return publishingThread(this.projects, this.catalog.getMetadata(caller.id), caller.name);
  }

  /** The host a check would run on, by name where that is known. Other hosts accept an unknown name, and the hub answers the thread. */
  private async checkTarget(caller: OwnedSession, { repo, host }: Record<string, unknown>): Promise<string> {
    if (typeof repo !== "string") throw new CommandError("invalid_command", "Name a project repository");
    const check = { repo, host: checkHostName(host) };
    const { projectId } = await this.projectThread(caller);
    const { repos } = await this.projects.requireActive(projectId);
    return this.hub ? this.hub.checkHost(repos, check, this.hostId).alias
      : checkTarget(repos, check, this.hostId, (wanted) => ({ alias: wanted, ...(validHostId(wanted) ? { hostId: wanted } : {}) })).alias;
  }

  /** Store a thread's request for a check, for the hub to collect. */
  private async requestCheck(caller: OwnedSession, requestId: string, params: Record<string, unknown>): Promise<void> {
    const { threadId, projectId, name } = await this.projectThread(caller);
    const check = checkRequest({ ...params, name: name.trim().slice(0, 200) || "Unnamed thread" });
    await this.checkTarget(caller, check);
    this.threads.requestCheck({ id: requestUuid(caller.id, "check", requestId), projectId, threadId, time: new Date().toISOString(), check });
    this.hub?.changed();
  }

  threadTools(id: string): Promise<ThreadToolSelection | undefined> {
    return threadToolSelection(this.projects, this.catalog.getMetadata(id));
  }

  /** Stop a finished check, remove its worktree and archive it. False while someone has it open or it is busy. Its edits stay
   * in the workspace's recovery patch. */
  private putAwayCheck(id: string): Promise<boolean> {
    return this.admitThread(async () => {
      const live = this.lookup(id);
      if (live?.viewed || live?.stopBlockReason()) return false;
      // The worktree cannot be removed while another session is starting or switching workspaces, which can wait for the user.
      for (const session of this.sessions.values()) {
        if (session !== live && !session.finished && (session.summary().phase !== "ready" || session.workspaceTransitionPending)) return false;
      }
      await live?.stop();
      this.savedMutations.add(id);
      try {
        await this.withSavedHelper(async (request) => {
          const { helperVersion } = await this.savedPreview(id, request);
          const result = await request({ action: "discard", sessionId: id, expectedVersion: helperVersion });
          if (!result.success) throw new Error(result.error);
        });
        await this.catalog.archiveCheck(id);
      } finally { this.savedMutations.delete(id); }
      return true;
    });
  }

  private coordinatorProject(callerId: string): string {
    const caller = this.catalog.find(callerId);
    if (!caller || caller.deleted || caller.role !== "coordinator" || !caller.projectId) throw new CommandError("session_unavailable", "Only a project's coordinator manages its threads");
    return caller.projectId;
  }

  /** A session's history holds a project message: a report for a coordinator, or a request for a thread. */
  projectMessageHeld(session: OwnedSession, messageId: string, stopped: boolean): void {
    if (session.role === "coordinator") this.hub?.held(messageId);
    else this.threads.held(session.id, messageId, stopped);
  }

  sessionReady(): void { this.threads.wake(); this.hub?.wake(); }

  /** Lookup and creation share the host admission lane, so concurrent callers get one session. */
  openCoordinator(projectId: unknown, admission: () => void): Promise<{ sessionId: string }> {
    if (!validProjectId(projectId)) throw new CommandError("invalid_command", "Invalid project ID");
    if (!this.projects.hub) throw new CommandError("unsupported_command", "Coordinators run on the hub");
    this.assertOpen();
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      await this.projects.requireActive(projectId);
      const check = () => { this.assertOpen(); admission(); };
      check();
      this.catalog.assertLaunchAllowed();
      const directory = await this.projects.coordinatorDirectory(projectId); // The session cannot start without it.
      // With a name, Pi asks no model for a title.
      const record = this.catalog.coordinator(projectId)
        ?? await this.catalog.create(directory, undefined, check, { projectId, role: "coordinator", name: "Coordinator" });
      if (record.archived) await this.catalog.unarchiveCoordinator(record.id, check);
      return { sessionId: this.resume(record.id).id };
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  private admitThread<T>(run: () => Promise<T>): Promise<T> {
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(() => {
      this.assertOpen();
      this.catalog.assertLaunchAllowed();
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
      this.catalog.assertLaunchAllowed();
      return runHelper(this.resources, this.options.environment, { name: "thread-report", argument: JSON.stringify({ ...request, check: cwd === undefined }), deadlineMs: SUMMARY_MS,
        cwd, ignoreProject: cwd === undefined, sessionFile: request.file, signal, assertExecutionAllowed: () => this.catalog.assertExecutionAllowed() });
    };
    // Pi installs missing project packages before any extension could prevent it, and its offline mode is visible to the
    // project's extensions. So the first start checks from outside the project, and the second one has the thread's environment.
    const checked = await run();
    return object(checked) && checked.status === "ready" && typeof checked.cwd === "string" ? run(checked.cwd) : checked;
  }

  organize(input: unknown, admission: () => void): Promise<void> {
    const command = hostOrganization(input);
    if (command.serviceEpoch !== this.serviceEpoch) throw new CommandError("stale_epoch", "Host service changed; refresh session organization");
    this.assertOpen();
    this.assertAdmission();
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      if (command.action === "project") await this.checkProject(command.projectId);
      return this.catalog.organize(command, () => { this.assertOpen(); admission(); }, () => this.threads.assertCanMove(command.sessionId));
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  /** With `projectId` instead of `path`: the project's home/ on this host, for threads without a checkout. */
  async directories(input: Record<string, unknown>, check: () => void): Promise<unknown> {
    this.assertOpen();
    const { projectId, ...query } = input;
    if (projectId !== undefined) {
      if (!validProjectId(projectId) || query.path !== undefined) throw new CommandError("invalid_command", "Choose a path or a valid project ID");
      check();
      await this.projects.requireActive(projectId);
      query.path = await this.projects.home(projectId);
    }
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

  /** Cache display metadata only; session startup still initializes and checks trust normally. */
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
          this.catalog.assertLaunchAllowed();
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
              for (const session of this.sessions.values()) session.storageFailed(error);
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

  /** Lookup never starts a worker or repeats trust/workspace initialization. */
  lookup(id: string): OwnedSession | undefined {
    const session = this.sessions.get(id);
    return session && (!session.finished || session.parentSessionId) ? session : undefined;
  }

  /** Attach saved workers without launching Pi or reviving assignment authority. */
  attachmentTarget(id: string): OwnedSession | undefined {
    const live = this.lookup(id);
    if (live) return live;
    const record = this.catalog.get(id);
    if (!record.parentSessionId || record.deleted || record.ownerEpoch) return;
    const parent = this.catalog.getMetadata(record.parentSessionId);
    if (parent.deleted || parent.archived) return;
    const saved = new OwnedSession(this.catalog, record, this.options, 0);
    this.sessions.set(id, saved);
    return saved;
  }

  private savedRecord(id: string): CatalogSession {
    const record = this.catalog.get(id);
    if (record.parentSessionId) throw new CommandError("session_unavailable", "Manage the orchestrator instead");
    if (record.deleted) throw new CommandError("session_unavailable", "Session was deleted; receipts and workspace recovery data remain available");
    if (record.ownerEpoch || this.sessions.get(id) && !this.sessions.get(id)!.finished) {
      throw new CommandError("session_busy", "Open conversations are protected. Use current control to explicitly stop the session before archiving/deleting it.");
    }
    return record;
  }

  private async withSavedHelper<T>(run: (request: SavedSessionRequest) => Promise<T>): Promise<T> {
    this.catalog.assertLaunchAllowed();
    try {
      return await withSavedSessionHelper({ binary: this.options.binary, appRoot: this.options.appRoot,
        sessionDirectory: join(this.catalog.root, "sessions"), workspaceRoot: join(this.catalog.root, "workspaces"),
        environment: this.options.environment, assertExecutionAllowed: () => this.catalog.assertExecutionAllowed() }, run);
    } catch (error) {
      if (error instanceof SavedHelperUnresolved) {
        this.helperUnresolved = error;
        for (const session of this.sessions.values()) session.storageFailed(error);
      }
      throw error;
    }
  }

  private async savedPreview(id: string, request: SavedSessionRequest): Promise<SavedPreview & { helperVersion: string; archived: boolean }> {
    const record = this.savedRecord(id);
    const result = await request({ action: "preview", sessionId: id });
    if (!result.success) throw new CommandError("resource_conflict", result.error);
    if (!("version" in result)) throw new Error("Missing saved session preview");
    return this.validateSavedPreview(record, result);
  }

  /** What archiving or deleting a session leaves on a remote. */
  private remoteBranches(id: string): ThreadBranch[] { return (this.branches.read().get(id) ?? []).filter(({ deleted }) => !deleted); }

  private validateSavedPreview(record: CatalogSession, result: SavedPreview): SavedPreview & { helperVersion: string; archived: boolean } {
    if (JSON.stringify(record) !== JSON.stringify(this.savedRecord(record.id))) throw new CommandError("resource_conflict", "Saved session changed during preview");
    const ids = result.workspaces.map(workspace => workspace.id);
    for (const session of this.sessions.values()) {
      if (session.finished) continue;
      const state = session.snapshot();
      if (state.phase !== "ready" || session.workspaceTransitionPending || ids.includes(String(state.workspace?.id))
        || result.workspaces.some(workspace => state.interactions.runtime?.cwd === workspace.worktreePath
          || state.interactions.runtime?.cwd.startsWith(workspace.worktreePath + "/"))) {
        throw new CommandError("session_busy", "A linked workspace is in use or another session is transitioning; session/workspaces kept");
      }
    }
    const branches = this.remoteBranches(record.id);
    return { ...result, ...(branches.length ? { branches } : {}), helperVersion: result.version, archived: record.archived === true,
      version: createHash("sha256").update(JSON.stringify([record, result.version])).digest("hex") };
  }

  /** Catalog history is readable without attaching to or resuming a worker. */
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
          throw new CommandError("resource_conflict", "Session history context changed; select the session again");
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
      const records = new Map<string, CatalogSession>();
      const sessions: { sessionId: string; preview?: SavedPreview & { archived: boolean }; error?: { code: CommandError["code"]; message: string } }[] = [];
      const failure = (sessionId: string, error: unknown) => ({ sessionId, error: {
        code: error instanceof CommandError ? error.code : "resource_conflict" as const, message: asError(error).message } });
      for (const id of selected) {
        try { records.set(id, this.savedRecord(id)); }
        catch (error) { sessions.push(failure(id, error)); }
        this.savedMutations.add(id);
      }
      try {
        if (records.size) {
          const result = await this.withSavedHelper(request => request({ action: "previews", sessionIds: [...records.keys()] }));
          if (!result.success) throw new CommandError("resource_conflict", result.error);
          for (const entry of result.sessions) {
            try {
              if (!entry.result.success) throw new CommandError("resource_conflict", entry.result.error);
              const { helperVersion: _helperVersion, ...preview } = this.validateSavedPreview(records.get(entry.sessionId)!, entry.result);
              sessions.push({ sessionId: entry.sessionId, preview });
            } catch (error) { sessions.push(failure(entry.sessionId, error)); }
          }
        }
        check(); this.assertOpen();
        if (typeof ids !== "string") return { sessions };
        const entry = sessions[0];
        if (entry.error) throw new CommandError(entry.error.code, entry.error.message);
        return entry.preview;
      } finally { for (const id of selected) this.savedMutations.delete(id); }
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  /** Register synchronously, before any file checks, commits or child startup. */
  resume(id: string, recoverOnly = false): OwnedSession {
    return this.openSession(id, recoverOnly);
  }

  private openSession(id: string, recoverOnly: boolean, assignment?: WorkerSession): OwnedSession {
    this.assertOpen();
    if (this.workspaceCleanupRunning) throw new CommandError("session_busy", "Workspace cleanup in progress; retry opening the session");
    this.catalog.assertExecutionAllowed();
    if (this.savedMutations.has(id)) throw new CommandError("session_busy", "Saved-session operation in progress; resume explicitly after inspecting its outcome");
    const record = this.catalog.get(id);
    if (record.archived || record.deleted) throw new CommandError("session_unavailable", "Explicitly unarchive before resuming; deleted sessions cannot resume");
    const previous = this.sessions.get(id);
    if (record.parentSessionId && !assignment) {
      throw new CommandError("session_unavailable", "Only the orchestrator can start a worker");
    }
    if (previous && !previous.finished) {
      if (assignment) throw new Error("Worker already running");
      if (recoverOnly && (record.stopReason === "user" || !previous.recoverable)) throw new CommandError("session_unavailable", "Session is stopping or failed; explicitly reopen it after cleanup");
      return previous;
    }
    if (record.ownerEpoch) throw new Error("Session has unresolved ownership; recovery is required");
    if (recoverOnly && record.stopReason !== "service_shutdown") throw new CommandError("session_unavailable", "Session was not stopped by service shutdown; explicitly reopen it first");
    if (assignment && previous) {
      previous.resumeWorker(assignment);
      return previous;
    }
    const previousState = previous?.snapshot();
    const session = new OwnedSession(this.catalog, record, this.options, previousState?.runtimeRevision ?? 0, previousState?.sequence ?? 0, () => {
      if (this.savedMutations.size || this.workspaceCleanupRunning) throw new CommandError("session_busy", "Saved-session operation or workspace cleanup in progress; retry workspace changes explicitly after inspecting its outcome");
    }, (notification) => {
      if (!this.closing) this.notifications.emit("notification", { ...notification, hostId: this.hostId, serviceEpoch: this.serviceEpoch, sessionId: id });
    }, previous?.retainedTranscript(), this, assignment);
    this.sessions.set(id, session);
    return session;
  }

  async workerRequest(parent: OwnedSession, process: PiProcess, input: Record<string, unknown>): Promise<unknown> {
    if (this.sessions.get(parent.id) !== parent || parent.parentSessionId || parent.role) throw new Error("Invalid worker owner");
    if (input.action === "open") {
      const launch = workerLaunch(input.launch);
      const runtime = parent.teamRuntime(process);
      const check = () => {
        if (this.sessions.get(parent.id) !== parent || this.closing) throw new CommandError("session_unavailable", "Orchestrator is closing");
        runtime.check();
      };
      check();
      const record = launch.resume ? this.catalog.get(launch.id) : await this.catalog.create(launch.cwd, undefined, check,
        { id: launch.id, parentSessionId: parent.id, name: launch.name });
      check();
      if (record.parentSessionId !== parent.id) throw new Error("Worker belongs to another orchestrator");
      const link = new WorkerSession(parent.id, launch, check);
      const session = this.openSession(record.id, false, link);
      try { await link.ready; } catch (error) { await session.stop(); throw error; }
      return;
    }
    const session = typeof input.sessionId === "string" ? this.sessions.get(input.sessionId) : undefined;
    if (!session?.assignment || session.assignment.parentId !== parent.id || session.assignment.launch.runtimeId !== input.runtimeId)
      throw new Error("Unknown worker or stale assignment runtime");
    return session.workerRequest(input);
  }

  // The same live membership check gates tool delivery, direct user delivery,
  // worker control and the availability shown on the worker's owner stream.
  teamMember(parent: OwnedSession, child: OwnedSession | undefined) {
    const link = child?.assignment;
    if (!child || !link || child.parentSessionId !== parent.id || link.parentId !== parent.id || this.sessions.get(child.id) !== child) {
      throw new CommandError("session_unavailable", "Worker is unavailable");
    }
    const runtime = child.teamRuntime();
    const assignmentId = link.assignmentId(runtime.worker);
    const check = () => {
      runtime.check();
      link.checkParentRuntime();
      if (child.assignment !== link || link.assignmentId(runtime.worker) !== assignmentId || !assignmentId) {
        throw new CommandError("stale_runtime", "Worker assignment changed");
      }
      const run = parent.currentTeamRun(link, assignmentId);
      if (!run) throw new CommandError("session_unavailable", "Worker is unavailable");
      return run;
    };
    return { runtime, assignmentId, run: check(), check };
  }

  teamMessageable(child: OwnedSession): boolean {
    const parent = child.parentSessionId && this.sessions.get(child.parentSessionId);
    if (!parent) return false;
    try { this.teamMember(parent, child); return true; }
    catch { return false; }
  }

  refreshTeamAvailability(parent: OwnedSession): void {
    for (const child of this.sessions.values()) {
      if (child.parentSessionId === parent.id) child.refreshTeamAvailability();
    }
  }

  private teamParent(parent: OwnedSession | undefined, process?: PiProcess) {
    if (this.closing || !parent || parent.parentSessionId || this.sessions.get(parent.id) !== parent) {
      throw new CommandError("session_unavailable", "Team is closed");
    }
    return parent.teamRuntime(process);
  }

  async teamRequest(sender: OwnedSession, process: PiProcess, input: Record<string, unknown>): Promise<string> {
    const { assignmentId, request } = input;
    if (Object.keys(input).some(key => !["action", "assignmentId", "request"].includes(key)) || !object(request)
      || Object.keys(request).some(key => !["to", "message", "board"].includes(key))
      || request.board !== undefined && typeof request.board !== "boolean") throw new Error("Invalid team request");
    const parent = sender.parentSessionId ? this.sessions.get(sender.parentSessionId) : sender;
    const runtime = this.teamParent(parent, sender === parent ? process : undefined);
    const owner = parent!;
    const member = sender === parent ? undefined : this.teamMember(owner, sender);
    if (member ? member.runtime.worker !== process || assignmentId !== member.assignmentId : assignmentId !== undefined) {
      throw new CommandError("stale_runtime", "Team request targets a replaced assignment or runtime");
    }
    const check = () => { runtime.check(); member?.check(); };
    const { to, message, board } = request;
    const from = member ? sender.id : "orchestrator";
    const root = join(this.catalog.root, "workspaces");
    const path = teamBoardPath(root, this.catalog.sessionFile(owner.id));
    if (board) {
      if (member || to !== undefined || message !== undefined) throw new Error("Only the orchestrator can inspect the board");
      return readRecentTeamPosts(root, path, check);
    }
    if (to === undefined && message === undefined) {
      const workers = [...this.sessions.values()].filter(child => child.parentSessionId === owner.id).flatMap(child => {
        try {
          const { run: { slug, title, execution } } = this.teamMember(owner, child);
          return [{ id: child.id, slug: slug ?? null, title: title ?? null, execution }];
        } catch (error) {
          if (error instanceof CommandError) return [];
          throw error;
        }
      });
      return JSON.stringify({ self: from, orchestrator: "orchestrator", workers });
    }
    if (typeof to !== "string" || to === from || to === owner.id || !validTeamMessage(message)) {
      throw new Error("Specify another team member and a nonempty message up to 16 KiB");
    }
    const target = to === "orchestrator" ? owner : this.sessions.get(to);
    const recipient = target === owner ? undefined : this.teamMember(owner, target);
    // Delivery doesn't enter either session's public mutation/join lane.
    await target!.deliverTeamMessage(recipient?.runtime ?? runtime, () => { check(); recipient?.check(); },
      () => ({ assignmentId: recipient?.assignmentId, post: recordTeamPost(path, from, to, message) }));
    return "Message accepted";
  }

  prepareUserTeamMessage(child: OwnedSession, command: SessionCommand & { operation: "team.message" }, authorize: () => void): () => Promise<void> {
    const parent = child.parentSessionId ? this.sessions.get(child.parentSessionId) : undefined;
    const parentRuntime = this.teamParent(parent);
    const target = this.teamMember(parent!, child);
    const check = () => { authorize(); parentRuntime.check(); target.check(); };
    const path = teamBoardPath(join(this.catalog.root, "workspaces"), this.catalog.sessionFile(parent!.id));
    return () => child.deliverTeamMessage(target.runtime, check, () => ({ assignmentId: target.assignmentId,
      post: recordTeamPost(path, "user", child.id, command.payload.message) }));
  }

  async stopWorkers(parent: OwnedSession): Promise<void> {
    await Promise.all([...this.sessions.values()].filter(child => child.assignment?.parentId === parent.id).map(child => child.stop()));
  }

  hostStatus(epoch: string, id: string): HostReceipt | { status: "unknown" } {
    const receipt = this.catalog.hostRecord(epoch, id)?.receipt;
    return receipt && ["host.create", "host.resume", "host.recover", "host.archive", "host.delete"].includes(receipt.operation) ? receipt : { status: "unknown" };
  }

  manage(input: unknown, admission?: () => void): Promise<CommandReceipt> {
    const command = managementCommand(input);
    if (command.serviceEpoch !== this.serviceEpoch) throw new CommandError("stale_epoch", "Management request belongs to another service epoch");
    this.assertOpen();
    const previous = this.catalog.commandRecord(command.serviceEpoch, command.id);
    if (previous) {
      if (previous.fingerprint !== managementFingerprint(command)) throw new CommandError("command_conflict", "Command ID was used for another mutation");
      return Promise.resolve(previous.receipt);
    }
    const session = this.lookup(command.sessionId);
    if (!session) throw new CommandError("session_unavailable", "Session is not live; management never resumes it");
    return session.manage(command, admission);
  }

  managementStatus(epoch: string, id: string, sessionId: string): CommandReceipt | { status: "unknown" } {
    const receipt = this.catalog.commandRecord(epoch, id)?.receipt;
    return receipt?.authority === "management" && receipt.sessionId === sessionId ? receipt : { status: "unknown" };
  }

  /** Host IDs are disk identities, not connection IDs. Duplicate lookups never
   * resume a now-stopped worker or repeat initialization. */
  command(input: unknown, admission?: () => void, opened?: (session: OwnedSession) => void): Promise<HostReceipt> {
    const command = hostCommand(input);
    if (command.operation === "host.create" && command.payload.provisional && !opened) {
      throw new CommandError("invalid_command", "Provisional sessions require a window attachment");
    }
    if (command.serviceEpoch !== this.serviceEpoch) throw new CommandError("stale_epoch", "Host command belongs to another service epoch");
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
          const session = this.lookup(previous.receipt.result.sessionId);
          if (!session) throw new CommandError("session_unavailable", "Allocated window is no longer live; inspect its original outcome");
          opened(session);
        }
        return previous.receipt;
      }
      const receipt: HostReceipt = { id: command.id, serviceEpoch: this.serviceEpoch, operation: command.operation, status: "accepted" };
      let sessionId: string;
      if (command.operation === "host.create") {
        this.catalog.assertLaunchAllowed();
        const { cwd, provisional, projectId } = command.payload;
        await this.checkProject(projectId);
        const record = await this.catalog.create(cwd, { fingerprint, receipt, provisional }, provisional ? undefined : admission,
          projectId === undefined ? undefined : { projectId, origin: "user" });
        sessionId = record.id;
        // Subscribe in this turn, before startup or a close can run. The caller
        // immediately closes the subscription if allocation outlived its window.
        const session = this.resume(sessionId);
        opened?.(session);
        return this.catalog.hostRecord(command.serviceEpoch, command.id)!.receipt;
      }
      if (command.operation === "host.archive" || command.operation === "host.delete") {
        const id = command.payload.sessionId;
        this.savedMutations.add(id);
        try {
          if (command.operation === "host.archive") {
            const preview = await this.withSavedHelper(request => this.savedPreview(id, request));
            if (preview.version !== command.payload.expectedVersion) throw new CommandError("resource_conflict", "Saved session or linked workspaces changed while confirming; select it again");
            if (preview.archiveBlocked) throw new CommandError("session_busy", "Retained source/child workspace protects this session from archival; finish its workspace lifecycle first");
            await this.catalog.reserveHost(fingerprint, receipt, admission);
            receipt.status = "completed";
            receipt.result = { sessionId: id, archived: command.payload.archived };
            await this.catalog.finishHost(receipt, { sessionId: id, archived: command.payload.archived });
          } else {
            let reserved = false;
            try {
              const result = await this.withSavedHelper(async request => {
                const preview = await this.savedPreview(id, request);
                if (preview.version !== command.payload.expectedVersion) throw new CommandError("resource_conflict", "Saved session or linked workspaces changed while confirming; select it again");
                if (preview.mode !== command.payload.mode) throw new CommandError("resource_conflict", "Host trash availability changed; confirm the new deletion mode");
                await this.catalog.reserveHost(fingerprint, receipt, admission);
                reserved = true;
                return request({ action: "delete", sessionId: id, expectedVersion: preview.helperVersion, mode: command.payload.mode, confirmed: true });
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
                receipt.result = { sessionId: id, deleted: true, mode: result.mode, ...(branches.length ? { branches } : {}) };
              }
            } catch (error) {
              if (!reserved) throw error;
              receipt.status = "uncertain";
              receipt.error = { code: "outcome_uncertain", message: asError(error).message.slice(0, 512) };
            }
            await this.catalog.finishHost(receipt, receipt.result?.deleted ? { sessionId: id, deleted: true } : undefined);
          }
          return receipt;
        } finally { this.savedMutations.delete(id); }
      }
      this.catalog.get(command.payload.sessionId);
      await this.catalog.reserveHost(fingerprint, receipt, admission);
      try {
        sessionId = this.resume(command.payload.sessionId, command.operation === "host.recover").id;
        receipt.status = "completed";
        receipt.result = { sessionId };
      } catch (error) {
        receipt.status = "failed";
        receipt.error = { code: "session_unavailable", message: asError(error).message };
      }
      await this.catalog.finishHost(receipt);
      return receipt;
    });
    this.hostAdmission = task.then(() => undefined, () => undefined);
    return task.finally(() => { this.hostAdmitting--; });
  }

  /** Background maintenance uses the same admission lane as saved-session deletion. */
  cleanupWorkspaces(): Promise<void> {
    if (this.workspaceCleanup) return this.workspaceCleanup;
    this.hostAdmitting++;
    const task = this.hostAdmission.then(async () => {
      this.assertOpen();
      this.catalog.assertLaunchAllowed();
      if (inspectEpoch(this.catalog.processRegistry, this.serviceEpoch).some(job => job.status === "unresolved")) return;
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const protectedSessions = new Set<string>();
      const protectedCwds: string[] = [];
      for (const record of this.catalog.list()) {
        const live = this.sessions.get(record.id);
        if (live && !live.finished) {
          if (live.summary().phase !== "ready" || live.workspaceTransitionPending) return;
          protectedCwds.push(live.summary().cwd);
        }
        if (live && !live.finished || Date.parse(record.lastActivityAt ?? record.createdAt) >= cutoff
          || record.acceptedQueue?.some(item => item.status !== "failed")) protectedSessions.add(this.catalog.sessionFile(record.id));
      }
      this.workspaceCleanupRunning = true;
      try {
        const result = await this.withSavedHelper(request =>
          request({ action: "cleanup", cutoff, protectedSessions: [...protectedSessions], protectedCwds }));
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

  checkShutdown(force = false): void {
    this.assertOpen();
    if (this.hostAdmitting > (this.workspaceCleanup ? 1 : 0)) throw new CommandError("session_busy", "Host lifecycle admission is in progress; inspect and retry explicitly");
    if (!force) {
      for (const session of this.sessions.values()) {
        const reason = session.stopBlockReason();
        if (reason) throw new CommandError("session_busy", reason);
      }
      if (this.catalog.list().some((session) => session.acceptedQueue?.some((item) => item.status !== "failed"))) {
        throw new CommandError("session_busy", "Accepted queued work would be interrupted");
      }
      // The session-local network keeper and side chat Pi are stopped by normal
      // session cleanup. A generating side chat blocks via stopBlockReason;
      // unresolved processes and their descendants still block shutdown.
      if (inspectEpoch(this.catalog.processRegistry, this.serviceEpoch).some((job) => job.parent !== null
        && !["done", "cancelled", "interrupted"].includes(job.status)
        && !((job.label === LINUX_SESSION_NETWORK_LABEL || job.label === SIDE_AGENT_LABEL) && job.status === "running"))) {
        throw new CommandError("session_busy", "Commands or workers started by Pi sessions are still running or were never confirmed finished; stop refused");
      }
    }
  }

  /** Before a shutdown that cannot be refused: stop background project work, which starts sessions without
   * any client asking, admit nothing new and let admitted work finish. What is left continues after a restart. */
  async drain(): Promise<void> {
    this.draining = true;
    this.closeHub();
    await this.threads.close();
    while (this.hostAdmitting > (this.workspaceCleanup ? 1 : 0)) await this.hostAdmission;
  }

  private assertAdmission(): void {
    if (this.draining) throw new CommandError("session_unavailable", "Host service is stopping");
    if (this.hostAdmitting >= 128) throw new CommandError("command_limit", "Host admission limit exceeded");
  }

  /** Administrative local shutdown. Fence all admissions synchronously after
   * preflight, before awaiting any child. No frontend disconnect calls this. */
  async shutdown(force = false): Promise<void> {
    this.checkShutdown(force);
    this.closing = true;
    for (const session of this.sessions.values()) if (session.parentSessionId) session.refreshTeamAvailability();
    const releases: (() => Promise<void>)[] = [];
    if (!force) {
      try {
        // A child can admit work after the status preflight. Reserve in each
        // runtime before stopping any owner; a refusal leaves all owners alive.
        for (const session of this.sessions.values()) {
          if (!session.finished) releases.push(await session.reserveStopTransition());
        }
      } catch (error) {
        try { await Promise.all(releases.map(release => release())); }
        finally {
          this.closing = false;
          for (const session of this.sessions.values()) if (session.parentSessionId) session.refreshTeamAvailability();
        }
        throw error;
      }
    }
    try {
      // Drain maintenance before closing its managed transport or catalog authority.
      if (this.workspaceCleanup) await this.workspaceCleanup.catch(() => undefined);
      if (this.helperUnresolved) throw this.helperUnresolved;
      const helper = this.threads.close();
      const peerBash = this.closePeerBash();
      // stop() revokes runtime execution before its first await.
      const results = await Promise.allSettled([...this.sessions.values()].map((session) => session.stop()));
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) {
        const causes = [...new Set(errors.map((error) => asError(error).message))].join("; ").slice(0, 1024);
        throw new AggregateError(errors, `Session cleanup failed (${causes}); service ownership retained for recovery`);
      }
      await helper;
      await peerBash;
      this.closeProjects();
      await this.catalog.close();
    } finally { await Promise.all(releases.map(release => release())); }
  }

  /** Closing a view must not call this or OwnedSession.stop(). */
  async close(): Promise<void> {
    if ([...this.sessions.values()].some((session) => !session.finished)) {
      throw new Error("Stop sessions before closing the host service");
    }
    this.assertOpen();
    this.closing = true;
    if (this.workspaceCleanup) await this.workspaceCleanup.catch(() => undefined);
    if (this.helperUnresolved) throw this.helperUnresolved;
    await this.threads.close();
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
    if (this.closing) throw new Error("Host service is closing or closed");
  }
}

/** Initializing identity is available before startup completes, including its pending UI.
 * Execution mutations use the private typed admission layer, never raw RPC.
 */
export class OwnedSession {
  private phase: OwnedSessionState["phase"] = "initializing";
  private startupTimings?: OwnedSessionState["startupTimings"];
  private readonly conversation = new PiConversation();
  private preview?: FrontendHistory;
  private retainedHistory?: { version: string; historyRevision: number };
  private projectionBase?: { worker: PiProcess; identity: HistoryIdentity; history: FrontendHistory };
  private previewGeneration = 0;
  private readonly viewers = new Set<SessionSubscription>();
  private lastViewed = -Infinity;
  private readonly reservations = new QueueReservations(() => this.queueChanged());
  private readonly control = new SessionControl(() => {
    this.reservations.controlChanged(this.control.snapshot());
    this.changed();
  });
  private queueScheduled = false;
  private queueAgain = false;
  private queueRunPending = false;
  private startupPending = false;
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
  /** Pi may already be starting a run for a project message that the host cannot see yet. */
  private projectMessageStarting = false;
  /** How the last run for the coordinator ended. A user's own later runs leave it alone. */
  private projectReply?: ProjectReply;
  private projectRun: { byUser?: boolean; work: number; stopped?: true } = { work: 0 };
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
  private subagentRuns: SessionActivity["subagentRuns"] = [];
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
  private interruptFlight?: { worker: PiProcess; revision: number; done: Promise<CommandReceipt["result"]> };
  private interruptCommands?: { worker: PiProcess; revision: number; commands: Extract<RpcResponse, { command: "get_commands"; success: true }>["data"]["commands"] };
  private sequence: number;
  private viewedCompletionSeq = 0;
  private refresh?: Promise<void>;
  private refreshAgain = false;
  private readonly historyReads = new Map<string, HistoryFlight>();
  private bundledCommands?: { worker: PiProcess; runtimeId: string; revision: number; discovery: Promise<RuntimeCommands> };
  private readonly captures = new Map<string, { worker: PiProcess; revision: number }>();
  private runtimeRevision: number;
  private workerRevision = 0;
  private worker?: PiProcess;
  private trust?: TrustStatus;
  private trustWorkerRevision?: number;
  private workspace?: WorkspaceStatus;
  private workspaceWorkerRevision?: number;
  private error?: Error;
  private cleanupError?: Error;
  private exit?: PiExit;
  private stopRequested = false;
  private serviceStopping = false;
  private restartRequested = false;
  private lifecyclePending = false;
  private lifecycle?: Promise<void>;
  private restartReady?: { resolve: () => void; reject: (error: Error) => void };
  private done = false;
  private wake?: () => void;
  private running: Promise<void>;

  constructor(private readonly catalog: SessionCatalog, private readonly record: CatalogSession, private readonly options: HostOwnerOptions & { environment: NodeJS.ProcessEnv }, revision: number, sequence = 0, private readonly assertSavedIdle: () => void = () => {},
    private readonly notify: (notification: DesktopNotification) => void = () => {},
    private readonly previousTranscript?: { preview: FrontendHistory; version: string; piSessionId: string },
    private readonly host?: HostOwner, public assignment?: WorkerSession) {
    this.runtimeRevision = revision;
    this.sequence = sequence;
    this.running = Promise.resolve().then(async () => {
      if (!record.parentSessionId || assignment) return this.run();
      await this.loadPreview();
      if (this.preview) this.retain({ type: "history", ...this.preview });
      else this.error = new Error("Saved worker history is unavailable");
      this.phase = this.error ? "failed" : "stopped";
      this.done = true;
      this.changed();
    });
  }

  // A quiescent writer has no process. Corrections reuse its session, including
  // subscribers and history, but never the previous runtime's authority.
  resumeWorker(assignment: WorkerSession): void {
    if (!this.finished || this.cleanupError || !this.assignment || this.assignment.parentId !== assignment.parentId)
      throw new Error("Worker is not available for corrections");
    this.assignment = assignment;
    this.control.revoke();
    this.worker = undefined;
    this.workerRevision = 0;
    this.runtimeRevision++;
    this.serviceStopping = this.stopRequested = this.done = false;
    this.error = this.exit = undefined;
    this.phase = "initializing";
    this.running = Promise.resolve().then(() => this.run());
    this.changed();
  }

  async workerRequest(input: Record<string, unknown>): Promise<unknown> {
    if (input.action === "stop") return this.stop();
    if (!this.worker || !this.assignment) throw new Error("Worker has no runtime");
    return this.assignment.request(input, this.worker, () => this.refreshTeamAvailability());
  }

  private privateEvent(process: PiProcess, event: PiEvent, reply: (value?: string) => void): boolean {
    if (process !== this.worker) return true;
    const host = this.host;
    if (host && event.type === "extension_ui_request" && event.method === "input" && event.title.startsWith(WORKER_REQUEST)) {
      const handle = async () => {
        const input: unknown = JSON.parse(event.title.slice(WORKER_REQUEST.length));
        if (!object(input)) throw new Error("Invalid worker request");
        if (input.action === "team") return host.teamRequest(this, process, input);
        if (input.action === "project") return host.projectRequest(this, input);
        if (input.action === "team-delivery") {
          const flight = typeof input.invocationId === "string" ? this.interrupts.get(input.invocationId) : undefined;
          if (!flight?.requestId || flight.runtimeId !== process.interactionRuntime()?.id || !flight.team || flight.team.claimed) return;
          flight.team.claimed = true;
          return flight.team.claim();
        }
        return host.workerRequest(this, process, input);
      };
      void handle().then(result => reply(JSON.stringify({ result })), error => reply(JSON.stringify({ error: String(error) })));
      return true;
    }
    return this.assignment?.event(event, reply) ?? false;
  }

  teamRuntime(worker = this.worker): TeamRuntime {
    const revision = this.runtimeRevision;
    const check = () => {
      this.commandRuntime(revision, worker);
      if (this.phase !== "ready" || !this.usableWorkspace() || this.aborting || this.workspaceTransitionPending
        || this.bundled?.operation === "session.handoff") throw new CommandError("session_unavailable", "Team runtime is unavailable");
    };
    check();
    return { worker: worker!, revision, check };
  }

  currentTeamRun(link: WorkerSession, assignmentId: string): SessionActivity["subagentRuns"][number] | undefined {
    const { id, runtimeId, parentRuntimeId } = link.launch;
    const state = this.teamRunStates.get(id);
    if (!state || runtimeId !== state.runtimeId || parentRuntimeId !== this.teamParentRuntimeId
      || state.settled || state.closing || state.accepting || state.stopped) return;
    return this.subagentRuns.find(run => run.runId === id && run.execution !== "closing" && !run.quiescent && run.assignment?.id === assignmentId);
  }

  async deliverTeamMessage(runtime: TeamRuntime, check: () => void, claim: () => TeamDelivery): Promise<void> {
    await this.interruptOperation(runtime.revision, runtime.worker, "team-deliver", "spawn.ts", {}, { check, claim });
  }

  /** Pass a message to Pi without taking control. True once the session holds it; until then, repeat the call. */
  async deliverProjectMessage(post: ProjectPost, startup?: ThreadStartup): Promise<boolean> {
    const repeated = this.sentProjectMessages.has(post.id), stopped = this.stoppedProjectMessages.has(post.id);
    // Sent messages wait in Pi's queue until the run reads them. Only a settled run can have left one behind,
    // and text the user queued there must be read first.
    if (repeated && (!this.conversation.settled || this.nativePending || Date.now() - this.settledAt < 1000)) return false;
    if (startup && !repeated) {
      this.startupPending = true;
      try {
        await this.applyStartup(post.id, startup);
        if (this.conversation.status("pi-console-model-readiness") === "unavailable") throw new Undeliverable("The model is unavailable on this host");
      } finally { this.startupPending = false; this.scheduleQueue(); }
    }
    const runtime = this.teamRuntime();
    if (repeated) {
      // Stop empties Pi's queue, other aborts do not. A copy left there would be read together with this one.
      await runtime.worker.request({ type: "clear_queue" }, () => {
        runtime.check();
        if (!this.conversation.settled || this.nativePending) throw new CommandError("session_busy", "Queued messages must be read first");
      });
    }
    const check = () => {
      runtime.check();
      // Pi refuses a prompt when another run starts while it is being prepared.
      if ((this.queueFlight?.dispatched || this.queueRunPending) && this.conversation.executionSettled) throw new CommandError("session_busy", "A prompt is starting");
      this.projectMessageStarting = !stopped;
    };
    try {
      const result = await this.interruptOperation(runtime.revision, runtime.worker, "team-deliver", "spawn.ts", {},
        { check, claim: () => ({ project: post, startTurn: !stopped }) });
      this.sentProjectMessages.add(post.id);
      if (result?.status !== "held") return false;
      this.projectMessageStarting = false;
      return true;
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
      const result = await this.interruptOperation(runtime.revision, runtime.worker, "team-deliver", "spawn.ts", {},
        { check, claim: () => ({ schedule }) });
      if (result?.status === "sent") return;
      schedules.settle(this.id, run, result?.status === "held" ? "completed" : result?.status ?? "Delivery was not confirmed");
    } catch (error) {
      // A dead worker leaves the checkpoint for recovery. Do not replay uncertain checks.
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
      && !this.workspaceTransitionPending && this.bundled?.operation !== "session.handoff";
  }

  /** Its turn is not over, it waits for an answer, or something is about to start a turn. */
  get midTurn(): boolean {
    return !this.done && !this.error && (this.phase !== "ready" || !this.conversation.settled || this.nativePending > 0 || this.aborting > 0
      || !!this.bundled || !!this.queueFlight || this.queueRunPending || this.projectMessageStarting || (this.worker?.pendingInteractionCount ?? 0) > 0);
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

  /** Tell runs for the coordinator, including follow-ups of its subagents and commands, from the user's own. */
  private trackProjectRun(event: PiEvent): void {
    const work = () => this.activeSubagents + this.activity().runningCommands;
    if (event.type === "agent_start") {
      this.projectMessageStarting = false;
      if (!this.conversation.awaitingSettlement) this.projectRun = { work: work() };
    } else if (event.type === "message_end" && (event.message.role === "user" || event.message.role === "custom")) {
      const forCoordinator = event.message.role === "custom" && event.message.customType === PROJECT_MESSAGE
        && object(event.message.details) && !this.stoppedProjectMessages.has(String(event.message.details.id));
      if (forCoordinator) this.projectRun.byUser = false;
      else if (this.projectRun.byUser === undefined) {
        this.projectRun.byUser = event.message.role === "user";
        // The coordinator's work is over; do not wait for the user's.
        if (this.projectRun.byUser && !this.projectRun.work) this.host?.threads.answered(this.id, this.projectReply);
      } else return;
      if (!this.projectRun.byUser) this.projectReply = undefined;
    }
  }

  private finishProjectRun(): void {
    const { byUser, work, stopped } = this.projectRun, outcome = this.conversation.turnOutcome;
    // A user's run counts only if it took in results the coordinator is waiting for.
    if (!outcome || byUser && (!this.projectReply || this.activeSubagents + this.activity().runningCommands >= work)) return;
    const { text, error } = this.conversation.projectReply();
    const ending = outcome === "aborted" && stopped ? `The user stopped the thread before it ${text ? "finished" : "answered"}.` : error && `Error: ${error}`;
    this.projectReply = { outcome, text: [text, ending].filter(Boolean).join("\n\n") };
  }

  /** Aborts at the user's next Stop. */
  get stopSignal(): AbortSignal { return this.turnStop.signal; }

  get id(): string { return this.record.id; }
  get parentSessionId(): string | undefined { return this.record.parentSessionId; }
  get role(): CatalogSession["role"] { return this.record.role; }
  get name(): string | undefined { return this.conversation.sessionState?.sessionName; }
  get finished(): boolean { return this.done && !this.lifecyclePending; }
  /** A client shows it, or did until a moment ago and may only have lost its connection. */
  get viewed(): boolean { return this.viewers.size > 0 || performance.now() - this.lastViewed < REOPEN_MS; }
  get recoverable(): boolean { return !this.stopRequested && !this.error && !this.done; }

  snapshot(): OwnedSessionSnapshot {
    return { ...this.ownerState(), sequence: this.sequence, preview: structuredClone(this.preview), conversation: this.conversation.snapshot(), conversationRevisions: this.conversation.sectionRevisions(),
      commands: this.catalog.recentCommands(this.id), acceptedQueue: this.queueSnapshot() };
  }

  snapshotSince(known?: SnapshotCursor): OwnedSessionSnapshot | OwnedSessionPatch {
    // Never reuse sections across a service or runtime replacement.
    if (!known || known.sessionId !== this.id || known.serviceEpoch !== this.catalog.epoch || known.runtimeRevision !== this.runtimeRevision) return this.snapshot();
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
          workspacesRoot: join(this.catalog.root, "workspaces"), tempRoot: tmpdir(), skillPaths: [], liveOutputPaths: [], check }, !!this.parentSessionId);
      if (!preview || fingerprint(await lstat(sessionFile, { bigint: true })) !== version) return;
      check();
      this.preview = preview;
      this.changed();
    } catch { /* Preview failure never changes startup, authority or its outcome. */ }
  }

  /** No conversation, queued text, interaction contents or control secrets. */
  summary(): OwnedSessionSummary {
    const state = this.conversation.sessionState;
    const pendingInteractions = this.worker?.pendingInteractionCount ?? 0;
    return { ...this.activity(pendingInteractions > 0), sequence: this.sequence, phase: this.phase, runtimeRevision: this.runtimeRevision, controller: this.control.snapshot(), pendingInteractions,
      accessMode: this.conversation.status("pi-access-mode")?.match(/^Mode: (\w+)$/)?.[1],
      integrationMode: this.conversation.status("pi-integration-mode")?.match(/^Integration: ([\w-]+)$/)?.[1],
      cwd: this.workspace?.cwd ?? this.record.cwd,
      project: typeof this.workspace?.project === "string" ? this.workspace.project : undefined,
      ...(state ? { piState: { isStreaming: state.isStreaming, isCompacting: state.isCompacting, pendingMessageCount: state.pendingMessageCount } } : {}) };
  }

  /** Capture and registration run in one synchronous turn with event reduction.
   * No cursor replay: effects before this watermark are deliberately absent.
   */
  subscribe(label = "Interface", known?: SnapshotCursor): SessionSubscription {
    if (this.discarding) throw new CommandError("session_unavailable", "Unused window is closing");
    if (this.viewers.size >= 32) throw new Error("Session viewer limit exceeded");
    if (typeof label !== "string" || !label.trim() || Buffer.byteLength(label) > 256) throw new CommandError("invalid_command", "Invalid attachment label");
    const id = randomUUID();
    const initial = this.snapshotSince(known);
    if (!this.viewers.size && initial.teamMessageable !== undefined) this.publishedTeamMessageable = initial.teamMessageable;
    const subscription = new SessionSubscription(id, initial, () => {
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
        if (this.cleanupError || this.exit?.descendantsUnresolved) throw this.cleanupError ?? new Error("Unused worker cleanup is unresolved");
        await this.catalog.discardUnused(this.id);
      } finally { this.lifecyclePending = false; }
    }).catch((error: unknown) => this.commandFailure(error));
  }

  /** Recheck after any async delay. Returns live recipient-bound data, never
   * authority to overwrite a draft. The frontend must also recheck local context. */
  inspectEffect(attachmentId: string, token: string, update: OwnedSessionUpdate): FrontendEffect | undefined {
    if (!this.validOffer(attachmentId, update, token)) return;
    return structuredClone(this.offers.get(update.effect!.id)!.offer.data);
  }

  private validOffer(attachmentId: string, update: OwnedSessionUpdate, token?: string): boolean {
    const effect = update.effect;
    if (!effect || update.sessionId !== this.id || update.serviceEpoch !== this.catalog.epoch
      || update.runtimeRevision !== this.runtimeRevision) return false;
    const stored = this.offers.get(effect.id);
    if (!stored || stored.revision !== this.runtimeRevision || stored.offer.recipient.attachmentId !== attachmentId
      || !this.control.matches(attachmentId, stored.offer.recipient.grantId, token)) return false;
    try {
      this.catalog.assertExecutionAllowed();
      this.checkIdentity();
      const runtime = this.worker?.interactionRuntime();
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
    const runtime = this.worker?.interactionRuntime();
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
    const update = { sessionId: this.id, serviceEpoch: this.catalog.epoch, runtimeRevision: this.runtimeRevision, sequence: this.sequence + 1, effect: offer };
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
    if (serviceEpoch !== this.catalog.epoch) throw new CommandError("stale_epoch", "Session service changed");
    if (runtimeRevision !== this.runtimeRevision) throw new CommandError("stale_runtime", "Session runtime changed");
    const controller = this.control.current();
    if (!controller || !this.control.matches(attachmentId, controller.grantId, token)) {
      throw new CommandError("control_revoked", "Viewing acknowledgement requires current session control");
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
    return receipt?.sessionId === this.id ? receipt : { status: "unknown" };
  }

  /** Only the connection that allocated this window may submit before startup.
   * Acceptance owns the text/settings even if that connection immediately leaves. */
  submitWindow(input: Record<string, unknown>, attachmentId: string): Promise<CommandReceipt> {
    if (input.serviceEpoch !== this.catalog.epoch) throw new CommandError("stale_epoch", "Window service changed");
    if (!validPromptText(input.text) || !validStartupSettings(input.settings)) throw new CommandError("invalid_command", "Invalid window submission");
    if (this.admitting >= 128) throw new CommandError("command_limit", "Service command admission limit exceeded");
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
      if (!this.catalog.get(this.id).provisional) throw new CommandError("session_busy", "Window already accepted work; review before submitting again");
      const item: AcceptedQueueItem = { id: randomUUID(), revision: 1, serviceEpoch: this.catalog.epoch,
        runtimeRevision: this.runtimeRevision, text, status: "queued", startup: settings, timeline: { afterMessage: null } };
      const receipt: CommandReceipt = { id: String(input.id), sessionId: this.id, serviceEpoch: this.catalog.epoch,
        runtimeRevision: this.runtimeRevision, operation: "prompt.submit", status: "completed",
        result: { queueItemId: item.id, queueItemRevision: 1, queueItemText: text } };
      // No liveness recheck after commitment: a close ordered behind acceptance
      // must retain the session, not retract already accepted text.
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
  async command(input: SessionCommand, admission?: () => void): Promise<CommandReceipt> {
    const command = sessionCommand(input);
    if (this.parentSessionId && !command.operation.startsWith("control.") && command.operation !== "team.message")
      throw new CommandError("session_unavailable", "Worker sessions accept only directed messages");
    if (command.sessionId !== this.id) return Promise.reject(new CommandError("invalid_command", "Command targets another session"));
    if (command.serviceEpoch !== this.catalog.epoch) return Promise.reject(new CommandError("stale_epoch", "Command belongs to another service epoch"));
    if (command.operation === "team.message") {
      if (!this.parentSessionId || command.payload.id !== this.id) throw new CommandError("invalid_command", "Message must address the attached worker");
      return this.admitCommand(command, admission);
    }
    if (this.parentSessionId) {
      const parent = this.host?.lookup(this.parentSessionId);
      if (!parent) throw new CommandError("session_unavailable", "Orchestrator is unavailable");
      return parent.admitCommand(command, admission, this);
    }
    return this.admitCommand(command, admission);
  }

  // Serialize a worker intervention with other operations on the orchestrator.
  // The viewer grant, command identity and receipt still belong to the worker.
  private admitCommand(command: SessionCommand, admission?: () => void, sender: OwnedSession = this): Promise<CommandReceipt> {
    if (this.admitting >= 128) return Promise.reject(new CommandError("command_limit", "Service command admission limit exceeded"));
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
      let checkWorker: (() => unknown) | undefined;
      if (sender !== this) {
        if (command.runtimeRevision !== sender.runtimeRevision) throw new CommandError("stale_runtime", "Worker runtime changed");
        if (command.operation !== "control.release") checkWorker = this.host!.teamMember(this, sender).check;
      }
      const revision = sender === this ? command.runtimeRevision : this.runtimeRevision;
      const worker = this.commandRuntime(revision);
      const authorizeTeam = () => {
        admission?.();
        sender.control.authorize(command);
        this.commandRuntime(revision, worker);
      };
      const teamDelivery = command.operation === "team.message" ? this.host?.prepareUserTeamMessage(this, command, authorizeTeam) : undefined;
      if (command.operation === "team.message" && !teamDelivery) throw new CommandError("session_unavailable", "Team is unavailable");
      if (this.bundled?.operation === "session.handoff" && !command.operation.startsWith("control.")
        && !command.operation.startsWith("interaction.")
        && !["turn.abort", "session.kill", "queue.release"].includes(command.operation)) {
        throw new CommandError("session_busy", "Handoff in progress; retry after it finishes", "not_sent");
      }
      if (command.operation === "prompt.submit") this.assertPromptAllowed();
      // Side chats would otherwise turn an unused window into accepted work.
      if (command.operation.startsWith("side.") && this.catalog.get(this.id).provisional) {
        throw new CommandError("session_busy", "Side chat is available after the first main message", "not_sent");
      }
      if ((this.startupPending || this.catalog.queue(this.id).some((item) => item.status === "queued" && item.startup !== undefined))
        && !command.operation.startsWith("control.") && !command.operation.startsWith("interaction.")
        && !["turn.abort", "session.kill"].includes(command.operation)) throw new CommandError("session_busy", "First prompt settings are being applied; retry after startup");
      const rename = command.operation === "session.rename" ? this.prepareRename(command, worker) : undefined;
      if (this.bundled && contextOperation(this.bundled.operation) && ["prompt.submit", "queue.edit"].includes(command.operation)) throw new CommandError("session_busy", "History transition pending; retain text and review after arrival");
      if (isNative(command)) this.assertNativeReady();
      const bundled = isBundled(command) ? this.prepareBundled({ ...command, runtimeRevision: revision }, worker) : undefined;
      if (command.operation === "session.restart") this.assertBashIdle();
      if ((command.operation === "session.restart" || command.operation === "session.kill") && this.lifecyclePending) throw new CommandError("session_busy", "Session lifecycle operation pending");
      if (command.operation === "interaction.respond" || command.operation === "interaction.cancel") this.interactionResponse(command);
      const receipt: CommandReceipt = { id: command.id, sessionId: sender.id, serviceEpoch: this.catalog.epoch,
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
          checkWorker?.();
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
        try { this.commandRuntime(revision); checkWorker?.(); sender.control.apply(command); }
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
      } else if (command.operation === "session.kill" || command.operation === "session.restart") {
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
    if (this.parentSessionId) throw new CommandError("session_unavailable", "Manage this worker through its orchestrator");
    const command = managementCommand(input);
    if (command.sessionId !== this.id) throw new CommandError("invalid_command", "Management targets another session");
    if (command.serviceEpoch !== this.catalog.epoch) throw new CommandError("stale_epoch", "Host service changed");
    if (this.admitting >= 128) throw new CommandError("command_limit", "Service command admission limit exceeded");
    this.admitting++;
    const task = this.admission.then(async () => {
      admission?.();
      const fingerprint = managementFingerprint(command);
      const existing = this.catalog.commandRecord(command.serviceEpoch, command.id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new CommandError("command_conflict", "Command ID was used for another mutation");
        return existing.receipt;
      }
      const worker = this.commandRuntime(command.runtimeRevision);
      if ((this.startupPending || this.catalog.queue(this.id).some((item) => item.status === "queued" && item.startup !== undefined))
        && command.operation !== "session.kill" && command.operation !== "turn.abort") throw new CommandError("session_busy", "First prompt settings are being applied; retry after startup");
      if (this.lifecyclePending) throw new CommandError("session_busy", "Session lifecycle operation pending");
      const bundled = command.operation !== "session.kill" && command.operation !== "turn.abort" ? this.prepareBundled(command, worker) : undefined;
      const receipt: CommandReceipt = { id: command.id, sessionId: this.id, serviceEpoch: this.catalog.epoch,
        runtimeRevision: command.runtimeRevision, operation: command.operation, authority: "management", status: "accepted" };
      let closeAttachment: string | undefined;
      try {
        await this.catalog.reserveCommand({ fingerprint, receipt }, undefined, () => {
          admission?.();
          if (command.operation === "session.kill") closeAttachment = this.control.current()?.attachmentId;
        });
      } catch (error) { if (!(error instanceof CommandError)) this.commandFailure(error); throw error; }
      if (bundled) this.bundled = bundled;
      this.publish({ command: receipt, ...(busyOperation(bundled) ? { owner: this.ownerState() } : {}) });
      if (command.operation === "session.kill") {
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
  private prepareQueueCommand(command: SessionCommand, receipt: CommandReceipt): AcceptedQueueItem[] | undefined {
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
    if (this.worker?.interactionCount) {
      throw new CommandError("session_busy", "Resolve the pending action before sending a message; text was not sent", "not_sent");
    }
  }

  private queueCanDispatch(): boolean {
    return !this.worker?.interactionCount && !this.stopRequested && !this.error && !this.exit && this.phase === "ready" && this.usableWorkspace()
      && !this.bashTransitionToken && !this.lifecyclePending
      && !this.startupPending && !this.projectMessageStarting && !this.aborting && !this.rename && !this.nativePending && !this.bundled && !this.bundledInterrupt && !this.queueRunPending
      && !this.conversation.continuationPending && this.conversation.executionSettled;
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
        item.error = { code: "stale_runtime", message: "Runtime changed during prompt delivery; inspect the conversation before editing/resubmitting" };
        this.queueRunPending = false;
      } else if (outcome && "error" in outcome) {
        item.status = outcome.error instanceof QueueDeferred ? "queued" : "failed";
        item.revision++;
        item.error = outcome.error instanceof QueueDeferred ? undefined : queueError(outcome.error);
      } else if (outcome && outcome.disposition === "started" && !flight.observedMessage) {
        item.status = "failed"; item.revision++;
        item.error = { code: "delivery_uncertain", message: "Pi settled without an observed user message; review before editing/resubmitting" };
      } else items.splice(items.indexOf(item), 1);
      await this.catalog.replaceQueue(this.id, items);
      this.queueFlight = undefined;
      this.queueChanged();
    }
    // Pending prompts belong to the live session, but never replay across service restarts.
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
    const worker = this.commandRuntime(item.runtimeRevision);
    item.status = "sending"; item.revision++;
    await this.catalog.replaceQueue(this.id, items);
    const next: NonNullable<OwnedSession["queueFlight"]> = { itemId: item.id, recipient: this.queueRecipients.get(item.id),
      dispatched: false, settled: false };
    this.queueFlight = next;
    this.queueChanged();
    this.trackCommand((async () => {
      try {
        const response = await worker.request({ type: "prompt", message: item.text }, () => {
          this.commandRuntime(item.runtimeRevision, worker);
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
  private async applyStartup(sourceId: string, settings: ThreadStartup): Promise<void> {
    // Model first: auto access checks a classifier for the model's provider.
    // STARTUP_OPERATIONS keeps its order for fingerprints; notifications.set is no longer a session setting.
    for (const operation of ["model.set", "thinking.set", "access.set", "integration.set", "workspace.checkout"] as const) {
      const payload = settings[operation];
      if (!payload) continue;
      const setting = { operation, payload } as StartupSetting | Extract<BundledOperation, { operation: "workspace.checkout" }>;
      const revision = this.runtimeRevision, worker = this.commandRuntime(revision);
      const receipt: CommandReceipt = { id: randomUUID(), sessionId: this.id, serviceEpoch: this.catalog.epoch,
        runtimeRevision: revision, operation, status: "accepted" };
      const setup = this.admission.then(async () => {
        this.assertReady(revision);
        const bundled = isBundled(setting) ? this.prepareBundled({ ...setting, runtimeRevision: revision }, worker) : undefined;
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
      throw outcome?.error && ["pi_rejected", "not_applied"].includes(outcome.error.code) ? new Undeliverable(message) : new CommandError("session_unavailable", message);
    }
  }

  private async prepareWindowPrompt(item: AcceptedQueueItem): Promise<void> {
    let error: unknown;
    try {
      // Settings were authorized with the accepted prompt. They must complete
      // without depending on the creator keeping its control grant or window.
      await this.applyStartup(item.id, item.startup!);
      if (this.conversation.status("pi-console-model-readiness") === "unavailable" && !item.text.startsWith("/")) {
        throw new CommandError("session_unavailable", "Model unavailable; select the intended model before resubmitting");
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
      throw new CommandError("session_unavailable", `${action} requires ready trust/workspace state`);
    }
    if (this.aborting || this.queueFlight || this.queueRunPending || !this.conversation.settled
      || this.worker?.interactionSnapshot().pending.some((item) => !sideInteraction(item.request.title))) {
      throw new CommandError("session_busy", `${action} requires settled execution without a pending main interaction`);
    }
  }

  private prepareRename(command: SessionCommand & { operation: "session.rename" }, worker: PiProcess): RenameFlight {
    if (this.rename || this.nativePending || this.bundled || this.bundledInterrupt) throw new CommandError("session_busy", "A session operation is already pending");
    this.assertRenameReady();
    const runtimeId = worker.interactionRuntime()!.id;
    const invocationId = randomUUID();
    const request = { version: 1, invocationId, runtimeId, sessionId: this.record.piSessionId,
      sessionFile: this.catalog.sessionFile(this.id), title: command.payload.title };
    return { worker, revision: command.runtimeRevision, runtimeId, invocationId,
      message: `/${RENAME_COMMAND} ${JSON.stringify(request)}`, dispatched: false };
  }

  private async executeRename(receipt: CommandReceipt, flight: RenameFlight): Promise<void> {
    const outcome = structuredClone(receipt);
    const guard = () => {
      this.commandRuntime(flight.revision, flight.worker);
      this.assertRenameReady();
    };
    try {
      try {
        guard();
        // Discover each time; runtime replacement invalidates both discovery and
        // dispatch. Refuse collisions instead of guessing a suffixed invocation.
        const discovery = await flight.worker.request({ type: "get_commands" }, guard);
        guard();
        if (discovery.command !== "get_commands" || discovery.data.commands.filter((command) =>
          command.name === RENAME_COMMAND && command.source === "extension"
          && command.sourceInfo?.path === join(this.options.appRoot, "pi", "extensions", "auto-title.ts")).length !== 1) {
          throw new CommandError("unsupported_command", "Bundled managed rename capability is missing or ambiguous");
        }
        const response = await flight.worker.request({ type: "prompt", message: flight.message }, () => {
          guard();
          flight.dispatched = true;
        });
        // The result was consumed synchronously at its stdout position, before
        // this promise resumes. handled alone (including input hooks) proves nothing.
        this.commandRuntime(flight.revision, flight.worker);
        if (response.command !== "prompt" || response.data.disposition !== "handled" || !flight.result) {
          throw new Error("Managed rename did not return a correlated terminal result");
        }
        outcome.status = flight.result.status;
        if (flight.result.status === "completed") outcome.result = { title: flight.result.title };
        else outcome.error = { code: flight.result.code, message: flight.result.status === "failed"
          ? "Rename was refused before mutation; review the title and current session state"
          : "Rename may be partially applied; inspect session metadata before taking further action" };
      } catch (error) {
        // Only proven-unsent refusals are failed. Once sent, even a native
        // rejection can mean a missing command fell through to ordinary input.
        outcome.status = !flight.dispatched && (error instanceof CommandError
          || error instanceof PiCommandError && error.outcome === "rejected") ? "failed" : "uncertain";
        outcome.error = { code: outcome.status === "failed" && error instanceof CommandError ? error.code : "rename_uncertain",
          message: outcome.status === "failed" ? "Rename was not dispatched; review session state before retrying"
            : "Pi couldn't confirm the rename. Reopen the session and check its title before trying again." };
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
    this.commandRuntime(flight.revision, flight.worker);
    flight.result = result;
  }

  private bashTransitionToken?: string;
  private bashBlockReason(): string | undefined {
    const raw = this.conversation.status("pi-bash-jobs");
    if (!raw) return;
    try {
      const counts: unknown = JSON.parse(raw);
      if (!object(counts) || !Number.isSafeInteger(counts.running) || !Number.isSafeInteger(counts.unresolved)
        || Number(counts.running) < 0 || Number(counts.unresolved) < 0) return "Bash ownership status is unavailable";
      if (Number(counts.running) || Number(counts.unresolved)) return "Active or unresolved Bash jobs block this transition; join or explicitly stop them first";
    } catch { return "Bash ownership status is unavailable"; }
  }
  private assertBashIdle(): void {
    const reason = this.bashBlockReason();
    if (reason) throw new CommandError("session_busy", reason);
  }
  get workspaceTransitionPending(): boolean {
    return !!this.bashTransitionToken || this.conversation.workspaceTransitionPending || this.workspacePending()
      || !!this.bundled && contextOperation(this.bundled.operation) || this.lifecyclePending;
  }

  private prepareBundled(command: { runtimeRevision: number } & BundledOperation, worker: PiProcess): BundledFlight {
    const bash = bashOperation(command.operation);
    if (bash) {
      const count = [...this.bashFlights.values()].filter(f => f.operation === command.operation).length;
      if (count >= (command.operation === "bash.join" ? 16 : 4)) throw new CommandError("session_busy", "Bash operation concurrency limit reached");
    }
    if (this.scheduledRun && !this.scheduledMessageSeen && !bash && command.operation !== "spawn.stop") throw new CommandError("session_busy", "A scheduled check or delivery is in progress");
    if (!bash && this.workspaceTransitionPending) throw new CommandError("session_busy", "Workspace transition pending; wait for arrival before changing session settings");
    if (this.record.check && (detachingOperation(command.operation) || command.operation.startsWith("workspace.") && command.operation !== "workspace.checkout")) {
      throw new CommandError("session_unavailable", "This thread only runs a check. Its worktree is removed afterwards, and nothing from it can be integrated or continued");
    }
    if (this.record.role && detachingOperation(command.operation)) {
      throw new CommandError("session_unavailable", "A project has one coordinator; it cannot be cloned, forked or handed off");
    }
    if (this.record.role && /^(?:side|workspace)\./.test(command.operation)) {
      throw new CommandError("session_unavailable", "A coordinator only manages threads; it has no side chats or workspaces");
    }
    if (contextOperation(command.operation)) this.assertSavedIdle();
    if (contextOperation(command.operation) || command.operation.startsWith("history.") || command.operation === "session.handoff") this.assertBashIdle();
    const interruptingJoin = command.operation === "spawn.stop" && this.bundled?.operation === "spawn.join" && !this.bundledInterrupt;
    if (!bash && (this.rename || this.bundled && !interruptingJoin || this.bundledInterrupt || this.nativePending || this.aborting)) throw new CommandError("session_busy", "Another session operation is pending");
    if (this.phase !== "ready" || !bash && !this.usableWorkspace()) throw new CommandError("session_unavailable", "Trust/workspace state is not ready");
    if (command.operation === "session.handoff") this.assertRenameReady("Handoff");
    else if (command.operation.startsWith("history.") || command.operation.startsWith("workspace.") || command.operation === "title.generate") this.assertRenameReady();
    const runtimeId = worker.interactionRuntime()!.id;
    const invocationId = randomUUID();
    return { worker, revision: command.runtimeRevision, runtimeId, invocationId, operation: command.operation, dispatched: false,
      bashJobId: "jobId" in command.payload ? command.payload.jobId : undefined,
      cancelWaitId: command.operation === "bash.cancel-wait" ? command.payload.invocationId : undefined,
      recipient: this.control.current(), message: `/${operationCommand(command.operation)} ${JSON.stringify({ version: 1, invocationId,
        runtimeId, sessionId: this.record.piSessionId, sessionFile: this.catalog.sessionFile(this.id), payload: command.payload })}` };
  }

  private async executeBundled(receipt: CommandReceipt, flight: BundledFlight, sender: OwnedSession = this): Promise<void> {
    const outcome = structuredClone(receipt);
    const unconfirmed = flight.operation === "history.delete"
      ? "Pi couldn't confirm the deletion. Reopen the session and check the history tree before trying again."
      : "Pi couldn't confirm whether this action finished. Reopen the session and check what changed before trying again.";
    let detached: CatalogSession | undefined;
    let historyRefreshed = false;
    try {
      const guard = () => {
        if (flight.cancelled) throw new CommandError("session_busy", "Handoff cancelled before starting", "not_sent");
        if (!bashOperation(flight.operation) && !contextOperation(flight.operation) && this.workspaceTransitionPending) {
          throw new CommandError("session_busy", "Workspace transition pending; operation was not dispatched");
        }
        if (contextOperation(flight.operation)) this.assertSavedIdle();
        if (contextOperation(flight.operation) || flight.operation.startsWith("history.") || flight.operation === "session.handoff") this.assertBashIdle();
        this.commandRuntime(flight.revision, flight.worker);
        if (this.phase !== "ready" || !bashOperation(flight.operation) && !this.usableWorkspace()) throw new CommandError("session_unavailable", "Trust/workspace state is not ready");
        if (!bashOperation(flight.operation)) this.assertReady(flight.revision);
        if (flight.operation === "session.handoff") this.assertRenameReady("Handoff");
        else if (flight.operation.startsWith("history.") || flight.operation.startsWith("workspace.") || flight.operation === "title.generate") this.assertRenameReady();
      };
      try {
        await this.ensureBundledCommand(flight.worker, operationCommand(flight.operation), BUNDLED_SOURCES[flight.operation], guard);
        const response = await flight.worker.request({ type: "prompt", message: flight.message }, () => {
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
          const runtime = flight.worker.interactionRuntime();
          if (flight.worker !== this.worker || !runtime?.active || runtime.sessionId !== this.record.piSessionId
            || runtime.sessionFile !== this.catalog.sessionFile(this.id)) throw new Error("Operation changed managed identity");
        };
        if (flight.operation === "session.handoff" && result.status !== "uncertain") {
          await this.refresh;
          checkRuntime();
          await this.refreshConversation(checkRuntime);
          historyRefreshed = !this.refreshAgain;
        }
        if (result.status === "completed") {
          if (detachingOperation(flight.operation)) {
            if (!result.data?.sessionFile || !result.data.cwd) throw new Error("Detached session result omitted identity");
            detached = await this.catalog.detachedSessionRecord(result.data.sessionFile, result.data.cwd);
            if (detached.id === this.id) throw new Error("Detached session reused the source identity");
            const { projectId } = this.catalog.getMetadata(this.id);
            if (projectId) Object.assign(detached, { projectId, origin: "user", projectBaseline: await this.catalog.reportPosition(detached) });
            const destinationId = detached.id;
            if (flight.operation === "session.handoff" && result.data.workspaceId) {
              const name = "pi-console-session-handoff-finish";
              await this.ensureBundledCommand(flight.worker, name, "service.ts", checkRuntime);
              await this.catalog.withHandoffDestination(detached, async () => {
                // Only the originating runtime can finish its prepared transfer.
                const guard = () => {
                  checkRuntime();
                  if (flight.cancelled || flight.worker.interactionRuntime()?.id !== flight.runtimeId) throw new Error("Handoff context changed");
                };
                flight.result = undefined;
                flight.message = "/" + name + " " + JSON.stringify({ version: 1, invocationId: flight.invocationId,
                  runtimeId: flight.runtimeId, sessionId: this.record.piSessionId, sessionFile: this.catalog.sessionFile(this.id), payload: {} });
                const response = await flight.worker.request({ type: "prompt", message: flight.message }, guard);
                const finished: OperationResult | undefined = (flight as BundledFlight).result;
                if (response.command !== "prompt" || response.data.disposition !== "handled" || finished?.status !== "completed"
                  || finished.data?.changed !== true) throw new Error("Workspace handoff was not confirmed");
              });
              detached = undefined; // Already registered before the transfer.
              historyRefreshed = false;
            }
            outcome.result = { sessionId: destinationId, ...(result.data.editorText !== undefined ? { editorText: result.data.editorText } : {}) };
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
          } else if (flight.operation !== "session.handoff" && !modeOperation(flight.operation) && !bashOperation(flight.operation)) {
            await flight.worker.request({ type: "get_state" }, checkRuntime);
          }
          // A correlated mode result already proves application. The agent may
          // replace its cwd runtime immediately afterward; a refresh in that gap
          // must not turn a completed settings change into a fatal uncertainty.
          if (!modeOperation(flight.operation) && !bashOperation(flight.operation)) this.checkIdentity();
        } else outcome.error = { code: result.code ?? "operation_failed", message: result.status === "failed"
          ? "Operation was refused/cancelled before application" : unconfirmed };
      } catch (error) {
        outcome.status = !flight.dispatched && error instanceof CommandError ? "failed" : "uncertain";
        console.error(JSON.stringify({ type: "operation_failure", sessionId: this.id, operation: flight.operation,
          invocationId: flight.invocationId, runtimeId: flight.runtimeId, dispatched: flight.dispatched,
          status: outcome.status, error: asError(error).stack ?? asError(error).message }));
        outcome.error = { code: outcome.status === "failed" && error instanceof CommandError ? error.code : "operation_uncertain",
          message: flight.cancelled ? "Handoff cancelled before starting" : outcome.status === "failed" ? "Operation was not dispatched" : unconfirmed };
      }
      if (outcome.status === "uncertain") this.commandFailure(new Error(outcome.error!.message));
      const completion = this.admission.then(async () => {
        await this.catalog.updateCommand(outcome, outcome.status === "completed" ? detached : undefined);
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
    if (!validRead(input)) throw new CommandError("invalid_command", "Invalid session read");
    const worker = this.commandRuntime(input.runtimeRevision);
    const check = () => { admission?.(); this.commandRuntime(input.runtimeRevision, worker); };
    check();
    if (input.kind === "entries" || input.kind === "tree" || input.kind === "treeEntries") {
      const data = await this.readHistory(worker, input.kind, check, input.since);
      check();
      return { runtimeRevision: this.runtimeRevision, data };
    }
    const response = await worker.request(readCommand(input.kind), check);
    check();
    return { runtimeRevision: this.runtimeRevision, data: "data" in response ? response.data : null };
  }

  private readonly reviews = new WorkspaceReviews(() => JSON.stringify([this.catalog.epoch, this.id, this.runtimeRevision]));
  private reviewContext(worker: PiProcess, check: () => void): ResourceContext {
    const runtime = worker.interactionRuntime()!;
    return { sessionFile: this.catalog.sessionFile(this.id), sessionId: this.record.piSessionId, cwd: runtime.cwd,
      workspaceRoot: typeof this.workspace?.path === "string" ? this.workspace.path : runtime.cwd,
      workspaceId: typeof this.workspace?.id === "string" ? this.workspace.id : undefined,
      workspacesRoot: join(this.catalog.root, "workspaces"), tempRoot: this.options.environment?.TMPDIR ?? tmpdir(),
      skillPaths: [], liveOutputPaths: this.conversation.outputPaths(), check };
  }
  private async editReview(command: SessionCommand & ReviewMutation, receipt: CommandReceipt, admission?: () => void): Promise<void> {
    let error: unknown;
    let releaseTransition: (() => Promise<void>) | undefined;
    try {
      const worker = this.commandRuntime(command.runtimeRevision);
      const check = () => {
        admission?.(); this.control.authorize(command); this.commandRuntime(command.runtimeRevision, worker);
        if (!this.usableWorkspace()) throw new CommandError("session_unavailable", "Review context is transitioning");
      };
      check();
      await this.catalog.validateSessionFile(this.id);
      check();
      releaseTransition = await this.acquireBashTransition(command.runtimeRevision, worker);
      check();
      const context = this.reviewContext(worker, check);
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
    if (this.resourceReaders >= 4) throw new CommandError("session_busy", "Too many resource readers");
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
      const ownerId = payload.kind === "team" ? this.record.parentSessionId ?? this.id : this.id;
      await this.catalog.validateSessionFile(ownerId);
      const data = await readResource({ sessionFile: this.catalog.sessionFile(ownerId), sessionId: this.record.piSessionId, cwd: this.record.cwd, workspaceRoot: this.record.cwd,
        workspacesRoot: join(this.catalog.root, "workspaces"), tempRoot: tmpdir(), skillPaths: [], liveOutputPaths: [], check }, payload);
      return { runtimeRevision, data };
    }
    const revision = Number(runtimeRevision), worker = this.commandRuntime(revision);
    const check = () => {
      admission(); this.commandRuntime(revision, worker);
      if (!this.usableWorkspace()) throw new CommandError("session_unavailable", "Resource context is transitioning");
    };
    check();
    await this.catalog.validateSessionFile(this.id);
    check();
    const skillPaths: string[] = [];
    if (payload.kind === "skill") {
      const response = await worker.request({ type: "get_commands" }, check);
      check();
      if (response.success && response.command === "get_commands") {
        for (const command of response.data.commands) {
          if (command.source === "skill" && command.sourceInfo?.path) skillPaths.push(command.sourceInfo.path);
        }
      }
    }
    const context: ResourceContext = { ...this.reviewContext(worker, check), skillPaths };
    const review = method === "resource.read" && typeof payload.kind === "string"
      && (payload.kind.startsWith("workspaceReview") || ["workspaceFile", "workspaceStats"].includes(payload.kind));
    const data = await (review ? this.reviews.read(context, payload) : method === "resource.read" ? readResource(context, payload) : completeFiles(context, payload));
    check();
    if (review && Buffer.byteLength(JSON.stringify(data)) > 4 * 1024 * 1024) throw new CommandError("resource_limit", "Review response exceeds 4 MiB");
    return { runtimeRevision: revision, data };
  }

  private assertNativeTransitionAllowed(): void {
    if (this.bashTransitionToken || this.lifecyclePending) {
      throw new CommandError("session_busy", "Destructive transition pending; native operation was not dispatched");
    }
  }

  private assertNativeReady(): void {
    if (this.phase !== "ready" || !this.usableWorkspace()) throw new CommandError("session_unavailable", "Trust/workspace state is not ready");
    this.assertNativeTransitionAllowed();
    if (this.rename || this.bundled || this.bundledInterrupt || this.nativePending || this.aborting) throw new CommandError("session_busy", "Another session operation is pending");
  }

  private async executeNative(command: { runtimeRevision: number } & NativeOperation, receipt: CommandReceipt): Promise<void> {
    let error: unknown;
    try {
      const worker = this.commandRuntime(command.runtimeRevision);
      const response = await worker.request(nativeCommand(command), () => {
        this.commandRuntime(command.runtimeRevision, worker);
        this.assertNativeTransitionAllowed();
        this.assertReady(command.runtimeRevision);
        if (command.operation === "followUp.submit" && this.aborting) {
          throw new CommandError("session_busy", "Abort is clearing native queues; text retained in this command receipt");
        }
      });
      this.commandRuntime(command.runtimeRevision, worker);
      if (command.operation === "followUp.submit") {
        if (response.command !== "follow_up" || !["queued", "handled"].includes(response.data.disposition)) throw new Error("Invalid native queue outcome");
        receipt.result = { ...receipt.result, disposition: response.data.disposition as "queued" | "handled" };
      }
      // Native responses positively acknowledge the specific command. Refresh
      // authoritative settings; never optimistically mutate a frontend snapshot.
      if (command.operation.endsWith(".set")) {
        await worker.request({ type: "get_state" }, () => { this.commandRuntime(command.runtimeRevision, worker); });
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
    const raw = this.conversation.status("pi-side");
    if (!raw) return false;
    try {
      const value: unknown = JSON.parse(raw);
      if (!object(value)) return true;
      return value.running !== false
        || Array.isArray(value.conversations) && value.conversations.some((chat) => !object(chat) || chat.running === true);
    } catch { return true; }
  }

  private activity(pending = (this.worker?.pendingInteractionCount ?? 0) > 0): SessionActivity {
    const busyLabel = this.bundled && BUSY_LABELS[this.bundled.operation];
    const status = this.done ? "Stopped"
      : this.error || this.phase === "failed" ? "Error"
      : this.phase === "stopping" ? "Stopping"
      : pending ? "Waiting"
      : this.phase === "initializing" ? "Starting"
      : this.bundled?.operation === "session.handoff" ? "Busy"
      : this.conversation.compacting ? "Compacting"
      : this.conversation.retrying ? "Retrying"
      : this.queueRunPending || this.conversation.continuationPending || !this.conversation.executionSettled ? "Working"
      : busyLabel ? "Busy"
      : this.conversation.turnOutcome === "error" ? "Error"
      : this.conversation.turnOutcome === "completed" && this.conversation.completedTurns > this.viewedCompletionSeq ? "Done" : "Idle";
    let runningCommands = 0, unresolvedCommands = 0;
    try {
      const counts: unknown = JSON.parse(this.conversation.status("pi-bash-jobs") ?? "null");
      if (object(counts)) {
        if (Number.isSafeInteger(counts.running) && Number(counts.running) >= 0) runningCommands = Number(counts.running);
        if (Number.isSafeInteger(counts.unresolved) && Number(counts.unresolved) >= 0) unresolvedCommands = Number(counts.unresolved);
      }
    } catch { /* Status is never log content or execution authority. */ }
    return { status, ...(status === "Busy" && busyLabel ? { busyLabel } : {}), runningCommands, unresolvedCommands, completionSeq: this.conversation.completedTurns,
      turnOutcome: this.conversation.turnOutcome, subagentRuns: this.subagentRuns,
      teamMessageable: this.parentSessionId ? this.host?.teamMessageable(this) ?? false : undefined };
  }

  private ownerState(): OwnedSessionState {
    const interactions = this.worker?.interactionSnapshot() ?? { revision: 0, pending: [] };
    const { provisional, lastFailure } = this.catalog.getMetadata(this.id);
    return { ...structuredClone({
      ...this.activity(interactions.pending.some((item) => !item.submitted)), sessionId: this.id, serviceEpoch: this.catalog.epoch, runtimeRevision: this.runtimeRevision,
      phase: this.phase, parentSessionId: this.record.parentSessionId, provisional: provisional === true,
      handoffId: this.bundled?.operation === "session.handoff" ? this.bundled.invocationId : undefined,
      trust: this.trust, workspace: this.workspace, piState: this.conversation.sessionState,
      controller: this.control.snapshot(), error: this.error?.message, lastFailure,
      exit: this.exit, startupTimings: this.startupTimings,
    }), interactions };
  }

  /** Rechecked at the actual backpressured queue write position. */
  assertReady(runtimeRevision: number): void {
    if (runtimeRevision !== this.runtimeRevision) throw new Error("Stale session runtime revision");
    if (this.error || this.phase !== "ready" || !this.usableWorkspace()) throw new Error("Session trust/workspace startup is not ready");
  }

  private commandRuntime(revision: number, worker = this.worker): PiProcess {
    this.catalog.assertExecutionAllowed();
    if (revision !== this.runtimeRevision || worker !== this.worker) throw new CommandError("stale_runtime", "Command targets a replaced runtime");
    if (this.stopRequested || this.error || this.exit || !worker || !worker.interactionRuntime()?.active) {
      throw new CommandError("session_unavailable", "Session runtime is unavailable");
    }
    try { this.checkIdentity(); }
    catch { throw new CommandError("session_unavailable", "Managed session identity is not ready"); }
    return worker;
  }

  private interactionResponse(command: SessionCommand & { operation: "interaction.respond" | "interaction.cancel" }): RpcExtensionUIResponse {
    const pending = this.worker?.interactionSnapshot().pending.find((item) => item.request.id === command.payload.requestId && !item.submitted);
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
    if (this.worker) void this.worker.stop();
    this.changed();
  }

  private async finishCommand(receipt: CommandReceipt, error?: unknown): Promise<void> {
    const outcome = structuredClone(receipt);
    outcome.status = error ? (error instanceof CommandError || error instanceof PiCommandError && error.outcome === "rejected" ? "failed" : "uncertain") : "completed";
    if (error) outcome.error = error instanceof CommandError ? { code: error.code, message: error.message }
      : { code: outcome.status === "failed" ? "pi_rejected" : "delivery_uncertain", message: "Pi command did not produce a confirmed outcome; review command status before taking further action" };
    await this.catalog.updateCommand(outcome);
    this.publish({ command: outcome });
  }

  private async acquireBashTransition(revision: number, worker: PiProcess): Promise<() => Promise<void>> {
    this.assertBashIdle();
    if (this.bashTransitionToken) throw new CommandError("session_busy", "Another destructive transition is pending");
    // Native operations stay pending through response and receipt completion.
    if (this.nativePending) throw new CommandError("session_busy", "Wait for pending native operations before starting a destructive transition");
    const token = randomUUID();
    const runtimeId = worker.interactionRuntime()!.id;
    this.bashTransitionToken = token; // Fence queue dispatch before the handshake awaits.
    if (this.teamRunStates.size) this.scheduleTeamAvailability();
    const request = (action: BashTransitionPayload["action"]) => this.interruptOperation(revision, worker, "bash-transition", "access-mode.ts", { action, token });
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
        const runtime = worker.interactionRuntime();
        if (worker === this.worker && runtime?.active && runtime.id === runtimeId) await request("release");
      } finally {
        if (this.bashTransitionToken === token) this.bashTransitionToken = undefined;
        if (this.teamRunStates.size) this.scheduleTeamAvailability();
        this.scheduleQueue();
      }
    };
  }

  private async executeLifecycle(command: { runtimeRevision: number; operation: "session.kill" | "session.restart" }, receipt: CommandReceipt, closeAttachment?: string): Promise<void> {
    let error: unknown;
    let releaseTransition: (() => Promise<void>) | undefined;
    try {
      // No takeover can cancel an already accepted kill/restart. Context and
      // storage still fence it; a new runtime must never be killed by an old ID.
      this.commandRuntime(command.runtimeRevision);
      if (command.operation === "session.restart") {
        releaseTransition = await this.acquireBashTransition(command.runtimeRevision, this.worker!);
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
    if (this.worker) void this.worker.stop();
    this.control.revoke();
    this.changed();
  }

  private async executeCommand(command: SessionCommand | Extract<ManagementCommand, { operation: "turn.abort" }>, receipt: CommandReceipt): Promise<void> {
    let error: unknown;
    try {
      const worker = this.commandRuntime(command.runtimeRevision);
      const guard = () => { this.commandRuntime(command.runtimeRevision, worker); };
      if (command.operation === "interaction.respond" || command.operation === "interaction.cancel") {
        await worker.respond(this.interactionResponse(command), worker.interactionRuntime()!.id, () => {
          guard(); this.interactionResponse(command);
        });
        receipt.result = { delivery: "flushed" };
      } else if (command.operation === "turn.abort") {
        await this.abortTurn(command.runtimeRevision, worker, receipt);
      }
    } catch (failure) { error = failure; }
    await this.finishCommand(receipt, error);
    if (command.operation === "interaction.respond" || command.operation === "interaction.cancel") this.scheduleQueue();
  }

  private async abortTurn(revision: number, worker: PiProcess, receipt: CommandReceipt): Promise<void> {
    const previous = this.interruptFlight;
    if (previous?.worker === worker && previous.revision === revision) {
      receipt.result = structuredClone(await previous.done);
      return;
    }
    const done = this.interruptTurn(revision, worker, receipt);
    const flight = { worker, revision, done };
    this.interruptFlight = flight;
    try { await done; }
    finally { if (this.interruptFlight === flight) this.interruptFlight = undefined; }
  }

  private async interruptTurn(revision: number, worker: PiProcess, receipt: CommandReceipt): Promise<CommandReceipt["result"]> {
    const handoff = this.bundled?.operation === "session.handoff" ? this.bundled : undefined;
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
      // dialog, queue, or worker cleanup waits. hasUI in raw RPC is not evidence
      // that a human can answer; only this owner supplies frontend availability.
      try { await this.interruptOperation(revision, worker, "bash-interrupt", "access-mode.ts", { phase: "hold", frontendAvailable: false }); }
      finally {
        // Pi knows of the Stop by now, so a run still being prepared ends without a model request.
        this.turnStop.abort();
        this.turnStop = new AbortController();
      }
      // Idle Escape still explicitly cancels main dialogs. Side operations keep
      // their own lifetimes; detach/takeover never comes through this path.
      await this.cancelMainInteractions(revision, worker);
      // Pi input hooks may finish enqueueing after settlement or clear_queue.
      // Drain only accepted native submissions before clearing, never replay them.
      await Promise.all(this.nativeQueueCommands);
      const guard = () => { this.commandRuntime(revision, worker); };
      let clearingError: unknown;
      try {
        const cleared = await worker.request({ type: "clear_queue" }, guard);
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
      // Await agent stop before the optional job question. Keep explicit worker
      // cancellation even if queue clearing was rejected (including idle aborts).
      try { await worker.request({ type: "abort" }, guard); }
      finally { await this.cancelSubagents(revision, worker); }
      if (clearingError) throw clearingError;
    } finally {
      this.aborting--;
      if (this.teamRunStates.size) this.scheduleTeamAvailability();
      this.scheduleQueue();
    }
    // This command starts a detached, coalesced question; it never waits for an
    // answer. It runs outside abort's dialog-cancellation window.
    await this.interruptOperation(revision, worker, "bash-interrupt", "access-mode.ts",
      { phase: "confirm", frontendAvailable: this.viewers.size > 0 && !!this.control.current() });
    return receipt.result;
  }

  private async cancelSubagents(revision: number, worker: PiProcess): Promise<void> {
    await this.interruptOperation(revision, worker, "spawn-cancel", "spawn.ts", {});
  }

  private async interruptOperation(revision: number, worker: PiProcess, suffix: "spawn-cancel" | "bash-interrupt" | "bash-transition" | "team-deliver", source: string,
    payload: Record<string, unknown>, team?: { check: () => void; claim: () => TeamDelivery }): Promise<OperationResult["data"]> {
    const guard = () => { this.commandRuntime(revision, worker); team?.check(); };
    // Startup already discovers this runtime's commands. On the normal Stop
    // path the first RPC write is the hold/abort handshake, not a discovery wait.
    if (this.interruptCommands?.worker !== worker || this.interruptCommands.revision !== revision) {
      const discovery = await worker.request({ type: "get_commands" }, guard);
      if (discovery.command !== "get_commands") throw new Error("Unexpected interrupt command discovery response");
      this.interruptCommands = { worker, revision, commands: discovery.data.commands };
    }
    const name = suffix === "bash-transition" ? BASH_TRANSITION_COMMAND : suffix === "team-deliver" ? TEAM_DELIVER_COMMAND : `pi-console-${suffix}`;
    if (this.interruptCommands.commands.filter((command) => command.name === name
      && command.source === "extension" && command.sourceInfo?.path === join(this.options.appRoot, "pi", "extensions", source)).length !== 1) {
      throw new CommandError("unsupported_command", "Interrupt capability is missing or ambiguous");
    }
    guard();
    const invocationId = randomUUID();
    const runtimeId = worker.interactionRuntime()!.id;
    const flight: InterruptFlight = { runtimeId, message: `/${name} ${JSON.stringify({ version: 1, invocationId,
      runtimeId, sessionId: this.record.piSessionId, sessionFile: this.catalog.sessionFile(this.id), payload })}`,
      team: team && { claim: () => { guard(); return team.claim(); }, claimed: false } };
    this.interrupts.set(invocationId, flight);
    try {
      const response = await worker.request({ type: "prompt", message: flight.message }, guard);
      if (suffix === "bash-transition" && flight.result?.status === "failed") {
        throw new CommandError("session_busy", "Bash transition was refused before application; join or stop active jobs and retry");
      }
      if (team && flight.result?.status === "failed") throw new CommandError("session_unavailable", "Team delivery was refused");
      if (response.command !== "prompt" || response.data.disposition !== "handled"
        || flight.result?.status !== "completed" || flight.result.data?.changed !== true || flight.team?.claimed === false) {
        throw new Error(team ? "Team delivery did not confirm its outcome" : "Interrupt operation did not confirm its outcome; inspect retained work before changing history");
      }
      return flight.result.data;
    } finally { this.interrupts.delete(invocationId); }
  }

  private async cancelMainInteractions(revision: number, worker: PiProcess): Promise<void> {
    for (const pending of worker.interactionSnapshot().pending) {
      if (pending.submitted || sideInteraction(pending.request.title) || bashInterruptInteraction(pending.request.title)) continue;
      this.commandRuntime(revision, worker);
      // A concurrently answered/closed dialog is not an abort failure.
      if (!worker.hasPendingInteraction(pending.request.id)) continue;
      try {
        await worker.respond({ type: "extension_ui_response", id: pending.request.id, cancelled: true }, pending.runtimeId, () => {
          this.commandRuntime(revision, worker);
          if (!worker.hasPendingInteraction(pending.request.id)) {
            throw new CommandError("interaction_resolved", "Interaction already closed or answered");
          }
        });
      } catch (error) {
        if (!(error instanceof CommandError && error.code === "interaction_resolved")) throw error;
      }
    }
  }

  /** Shared storage failure retires all workers without another durable write. */
  storageFailed(error: Error): void {
    if (this.done) return;
    this.error ??= error;
    // Revoking control must not read a possibly broken database to publish a pause.
    this.reservations.clear(false);
    // Cleanup failure remains on this session; observers may still await stop().
    void this.stop().catch(() => undefined);
  }

  stopBlockReason(): string | undefined {
    if (this.lifecyclePending) return `Session ${this.id} has a pending lifecycle outcome; stop refused`;
    if (this.done) return;
    const bashBlocked = this.bashBlockReason();
    if (bashBlocked) return `Session ${this.id}: ${bashBlocked}; stop refused`;
    if (this.activity().subagentRuns.some((run) => !run.quiescent || run.writerOwned || run.pendingRequests.length)) {
      return `Session ${this.id} has active workers or unresolved contributions; stop refused`;
    }
    if (this.sideRunning()) return `Session ${this.id} has a running side chat; stop refused`;
    if (this.phase !== "ready" || this.stopRequested || !this.usableWorkspace() || !this.conversation.settled
      || this.admitting || this.commands.size || this.lifecyclePending || this.bundled || this.nativePending || this.aborting || this.rename || this.queueFlight || this.queueRunPending
      || this.worker?.interactionCount || this.catalog.queue(this.id).some((item) => item.status !== "failed")) {
      return `Session ${this.id} has active work, approval, accepted queue or transition; stop refused`;
    }
  }

  /** Service replacement must reserve in the child, not trust an earlier status. */
  async reserveStopTransition(): Promise<() => Promise<void>> {
    const blocked = this.stopBlockReason();
    if (blocked) throw new CommandError("session_busy", blocked);
    const release = await this.acquireBashTransition(this.runtimeRevision, this.worker!);
    const changed = this.stopBlockReason();
    if (changed) {
      await release();
      throw new CommandError("session_busy", changed);
    }
    return release;
  }

  /** Explicit owner shutdown, not frontend detach or a guarded service-stop API. */
  async stop(): Promise<void> {
    this.serviceStopping = true;
    if (!this.done) {
      // Administrative shutdown supersedes a pending session restart.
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
        this.restartReady?.reject(this.cleanupError ?? this.error ?? new Error("Session restart did not reach readiness"));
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
    this.startupTimings = { validationMs: 0, workerMs: 0, historyMs: 0,
      rpcReadyMs: 0, commandDiscoveryMs: 0, historyCapabilityMs: 0, trustMs: 0, workspaceMs: 0 };
    // Separate from hostAdmission and never awaited by resume/worker startup.
    void this.loadPreview();
    let owned = false;
    try {
      const header = await this.catalog.validateSessionFile(this.id);
      this.checkRunning();
      await this.catalog.claimOwnership(this.id);
      owned = true;
      this.checkRunning();
      this.startupTimings.validationMs = performance.now() - started;
      // Only one trust-driven process replacement is permitted per startup.
      for (let replacement = 0; ; replacement++) {
        await this.catalog.validateSessionFile(this.id);
        const threadTools = await this.host?.threadTools(this.id);
        this.checkRunning();
        this.catalog.assertLaunchAllowed();
        this.workerRevision = 0;
        this.projectionBase = undefined;
        this.bundledCommands = undefined;
        this.trust = undefined;
        this.workspace = undefined;
        this.exit = undefined;
        const workerOptions: PiProcessOptions = {
          binary: this.options.binary, appRoot: this.options.appRoot, cwd: header.cwd,
          sessionDirectory: join(this.catalog.root, "sessions"), workspaceRoot: join(this.catalog.root, "workspaces"),
          session: { file: this.catalog.sessionFile(this.id) }, environment: this.options.environment,
          provider: this.assignment?.launch.provider ?? this.options.provider, model: this.assignment?.launch.model ?? this.options.model,
          assignment: this.assignment?.options(join(this.catalog.root, "workspaces")),
          role: this.record.role,
          threadTools,
          remoteBash: this.options.remoteBash && !this.parentSessionId && !this.assignment && !this.record.role && !threadTools?.check && !this.record.check ? {
            root: this.catalog.root, channel: this.options.channel, check: (runtimeId: string) => {
              this.commandRuntime(this.runtimeRevision, process);
              this.assertReady(this.runtimeRevision);
              if (this.serviceStopping || this.host?.shutdownStarted || this.aborting || process.interactionRuntime()?.id !== runtimeId
                || this.conversation.status("pi-access-mode") !== "Mode: full") {
                throw new Error("Remote Bash requires an active session in full access mode");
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
        const workerStarted = performance.now();
        const process = this.worker = new PiProcess(workerOptions);
        this.changed();
        const restart = await this.initialize(this.worker);
        this.startupTimings.workerMs += performance.now() - workerStarted;
        this.checkRunning();
        if (!restart) break;
        if (replacement >= 1) throw new Error("Project trust repeatedly requested a Pi restart");
        const releaseTransition = await this.acquireBashTransition(this.runtimeRevision, this.worker);
        let exit: PiExit;
        try { exit = await this.worker.stop(); }
        finally { await releaseTransition(); }
        this.syncRevision();
        if (exit.error || exit.code !== 0 || exit.descendantsUnresolved) throw new Error("Pi managed work did not finish cleanly for project trust replacement");
        this.exit = undefined;
      }
      const historyStarted = performance.now();
      await this.refreshConversation();
      this.startupTimings.historyMs = performance.now() - historyStarted;
      this.checkRunning();
      if (!this.conversation.hydrated) throw new Error("Pi conversation did not reach a stable startup snapshot");
      this.phase = "ready";
      this.assignment?.started();
      if (!this.parentSessionId) this.host?.sessionReady();
      this.changed();
      this.restartReady?.resolve();
      this.restartReady = undefined;
      const exit = await this.worker!.waitForExit();
      if (!this.stopRequested) throw new Error(exit.error ?? "Pi exited unexpectedly");
    } catch (error) {
      if (!this.stopRequested) this.error ??= asError(error);
    } finally {
      let failure: WorkerFailure | undefined;
      let persisted = false;
      const describeFailure = () => workerFailure(this.error, { serviceEpoch: this.catalog.epoch,
        runtimeRevision: this.runtimeRevision, phase: this.phase }, this.exit);
      try {
        if (!this.assignment) await this.host?.stopWorkers(this);
        if (this.worker) {
          this.exit = await this.worker.stop();
          this.syncRevision();
          if (this.exit.descendantsUnresolved) throw new Error("Known Pi managed work remains unresolved; retain session ownership for recovery");
          if (this.exit.error || this.exit.code !== 0) this.error ??= new Error(this.exit.error ?? "Pi exited abnormally");
        }
        // A failed ownership claim may have an uncertain commit: never undo it.
        // stop() awaits the managed supervisor's terminal evidence. Unknown
        // escaped work remains outside the explicitly best-effort guarantee.
        await this.admission;
        await Promise.allSettled([...this.commands]);
        await this.admission;
        await this.interruptQueue("session_stopped", "Session stopped; review accepted work before explicitly editing/resubmitting");
        if (this.error) failure = describeFailure();
        if (owned) {
          await this.catalog.releaseOwnership(this.id, this.error ? "error" : this.serviceStopping ? "service_shutdown" : undefined, failure);
          persisted = !!failure;
        }
      } catch (error) {
        const original = failure ?? (this.error ? describeFailure() : undefined);
        this.cleanupError = asError(error);
        this.error = new Error("Session ownership cleanup failed; recovery is required", { cause: error });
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
        logWorkerFailure(this.catalog.hostId, this.id, failure, persisted);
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

  private async initialize(worker: PiProcess): Promise<boolean> {
    // Workspace publication can queue a same-child cwd/runtime replacement.
    // Repeat initialization against that fresh context, never against a view.
    for (let pass = 0; pass < 8; pass++) {
      let stage = performance.now();
      await worker.ready();
      this.startupTimings!.rpcReadyMs += performance.now() - stage;
      this.checkIdentity();
      this.checkRunning();
      const revision = this.runtimeRevision;
      stage = performance.now();
      const commands = await worker.request({ type: "get_commands" });
      this.startupTimings!.commandDiscoveryMs += performance.now() - stage;
      if (commands.command !== "get_commands") throw new Error("Unexpected Pi command discovery response");
      this.interruptCommands = { worker, revision, commands: commands.data.commands };
      stage = performance.now();
      try {
        await this.ensureBundledCommand(worker, HISTORY_COMMAND, "service.ts", () => {
          this.checkRunning();
          if (worker !== this.worker || revision !== this.runtimeRevision) throw new CommandError("stale_runtime", "Startup runtime changed");
        }, commands);
      } catch (error) {
        if (error instanceof CommandError && error.code === "stale_runtime") continue;
        throw error;
      } finally { this.startupTimings!.historyCapabilityMs += performance.now() - stage; }
      for (const name of ["pi-trust-setup", "pi-workspace-publish"]) {
        if (!commands.data.commands.some((command) => command.name === name && command.source === "extension")) {
          throw new Error(`Required pi-console extension command is missing: ${name}`);
        }
      }
      this.trust = undefined;
      this.changed();
      stage = performance.now();
      const trustReply = await worker.request({ type: "prompt", message: "/pi-trust-setup" });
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
      const published = await worker.request({ type: "prompt", message: "/pi-workspace-publish" });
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
      return; // Never retain or replay desktop intents as conversation statuses/effects.
    }
    // Pi saves a message right after announcing it, so the next event proves that it was saved.
    if (this.announcedProjectMessage) {
      this.host?.projectMessageHeld(this, this.announcedProjectMessage, this.stoppedProjectMessages.has(this.announcedProjectMessage));
      this.announcedProjectMessage = undefined;
    }
    if (event.type === "message_end" && event.message.role === "custom" && event.message.customType === PROJECT_MESSAGE
      && object(event.message.details) && typeof event.message.details.id === "string") this.announcedProjectMessage = event.message.details.id;
    if (this.scheduledRun && event.type === "message_end" && event.message.role === "custom" && event.message.customType === "schedule_wake"
      && object(event.message.details) && event.message.details.run === this.scheduledRun) this.scheduledMessageSeen = true;
    this.trackProjectRun(event);
    if (event.type === "agent_settled" || event.type === "extension_ui_request" && event.method === "setStatus"
      && ["pi-spawn-runs", "pi-bash-jobs"].includes(event.statusKey)) this.quietSince = Date.now();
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
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "pi-workspace-continuation"
      && event.statusText !== undefined && event.statusText !== "pending" && event.statusText !== "starting") {
      throw new Error("Invalid Pi workspace continuation status");
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "pi-history-changed") {
      // Fence in-flight writes and deferred commands even if the Pi runtime UUID is unchanged.
      this.runtimeRevision++;
      this.preview = undefined;
      this.previewGeneration++;
    }
    if (event.type === "agent_settled") {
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
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "pi-console-runtime") {
      const runtime = this.worker?.interactionRuntime();
      if (!runtime?.active) this.retain({ type: "runtime_ended", preserveContinuation: true });
      else if (JSON.parse(event.statusText!).state === "moved") {
        // Invalidate requests targeting the old directory without retiring worker dialogs.
        this.runtimeRevision++;
      } else if (previousRevision !== this.runtimeRevision) {
        // Preserve statuses already published during extension binding. Pi binds
        // extensions before subscribing to the new runtime's session events.
        this.retain({ type: "invalidate_history" });
        if (this.phase === "ready") this.scheduleRefresh();
      }
    }
    if (event.type === "extension_error") {
      if (event.event === "command") {
        this.offerEffect({ type: "notification", level: "error", message: `${event.extensionPath}: ${event.error}` });
      } else this.error ??= new Error(`Pi extension failed during session execution: ${event.error}`);
    }
    if (event.type === "extension_ui_request" && event.method === "setStatus") {
      if (event.statusKey === "pi-project-trust" || event.statusKey === "pi-workspace") {
        const value: unknown = typeof event.statusText === "string" ? JSON.parse(event.statusText) : undefined;
        if (!object(value) || typeof value.cwd !== "string" || !isAbsolute(value.cwd) || typeof value.sessionFile !== "string") {
          throw new Error("Invalid Pi startup status");
        }
        // Bundled trust can publish during binding after old-runtime stop but
        // before service.ts announces the incoming runtime. Attribute only fresh
        // publications in that inactive gap to the next adapter revision.
        const statusRevision = this.workerRevision + (this.worker?.interactionRuntime()?.active ? 0 : 1);
        if (event.statusKey === "pi-project-trust") {
          if (!["pending", "ready", "restart", "error"].includes(String(value.state))
            || (value.error !== undefined && typeof value.error !== "string")) throw new Error("Invalid Pi trust status");
          this.trust = value as TrustStatus;
          this.trustWorkerRevision = statusRevision;
        } else {
          if (typeof value.transitionPending !== "boolean"
            || value.transitionError !== undefined && typeof value.transitionError !== "string") throw new Error("Invalid Pi workspace transition status");
          workspaceChanged = this.workspaceWorkerRevision !== statusRevision || JSON.stringify(this.workspace) !== JSON.stringify(value);
          if (value.transitionPending || this.workspace && this.workspace.cwd !== value.cwd) {
            this.preview = undefined;
            this.previewGeneration++;
          }
          this.workspace = value as WorkspaceStatus;
          this.workspaceWorkerRevision = statusRevision;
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
        console.error(JSON.stringify({ type: "operation_failure", sessionId: this.id, operation: flight.operation,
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
    if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "pi-spawn-runs") {
      this.updateSubagentRuns(event.statusText);
      return; // Owner-only input; never retain it as a frontend conversation status.
    }
    // Persist conversation activity, never token deltas or status polling.
    if (event.type === "message_start" || event.type === "message_end" || event.type === "compaction_end" || event.type === "session_info_changed"
      || event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "pi-history-changed") {
      this.trackCommand(this.catalog.updateActivity(this.id));
    }
    if (event.type === "session_info_changed") this.trackCommand(this.catalog.updateTitle(this.id, event.name));
    const change = this.conversation.event(event);
    if (change?.type === "event" && this.bundled?.operation === "session.handoff"
      && (change.event.type === "agent_start" || change.event.type === "agent_settled")) change.sideBranch = true;
    if (change) {
      if (change.type === "notification" || change.type === "editor_text" || change.type === "extension_signal") {
        this.offerEffect(change);
      } else this.retain(change);
    }
    if (event.type === "agent_settled" && !this.parentSessionId && this.bundled?.operation !== "session.handoff") {
      if (this.scheduledRun && this.scheduledMessageSeen) {
        if (!this.stopRequested) this.catalog.schedules.settle(this.id, this.scheduledRun, this.conversation.turnOutcome ?? "Interrupted");
        this.scheduledRun = undefined;
        this.scheduledMessageSeen = false;
      }
      this.finishProjectRun();
      this.host?.threads.settled(this.id);
    }
    if (dialogRequest(event) && this.aborting && !sideInteraction(event.title) && !bashInterruptInteraction(event.title) && this.worker) {
      const worker = this.worker;
      const revision = this.runtimeRevision;
      // Run after the current stdout batch, with fresh liveness/runtime checks.
      this.trackCommand(Promise.resolve().then(async () => {
        if (this.aborting) await this.cancelMainInteractions(revision, worker);
      }).catch((error: unknown) => {
        if (!(error instanceof CommandError && ["stale_runtime", "session_unavailable"].includes(error.code))) throw error;
      }));
    }
    if (dialogRequest(event) || event.type === "extension_error"
      || ["agent_start", "agent_settled", "compaction_start", "compaction_end", "auto_retry_start", "auto_retry_end",
        "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished"].includes(event.type)
      || (event.type === "extension_ui_request" && event.method === "setStatus"
        && ["pi-console-runtime", "pi-console-dialog", "pi-project-trust", "pi-workspace", "pi-workspace-continuation", "pi-bash-jobs"].includes(event.statusKey))) this.changed();
    if (this.teamRunStates.size && ((event.type === "tool_execution_start" || event.type === "tool_execution_end") && event.toolName === "workspace"
      || event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "pi-history-changed")) {
      this.scheduleTeamAvailability();
    }
    if (event.type === "agent_settled" || event.type === "compaction_end"
      || (event.type === "extension_ui_request" && event.method === "setStatus"
        && (event.statusKey === "pi-history-changed" || event.statusKey === "pi-workspace" && workspaceChanged))) {
      this.retain({ type: "invalidate_history" });
      this.scheduleRefresh();
    } else if (event.type === "message_end" || event.type === "entry_appended") {
      this.scheduleRefresh();
    }
    if (event.type === "agent_settled" || event.type === "compaction_end" || event.type === "auto_retry_end"
      || event.type === "summarization_retry_finished" || event.type === "queue_update"
      || event.type === "message_end" && event.message.role === "user"
      || event.type === "extension_ui_request" && event.method === "setStatus"
        && ["pi-workspace-continuation", "pi-console-dialog"].includes(event.statusKey)) this.scheduleQueue();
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
    if (this.worker && (command.type === "get_state" || command.type === "get_session_stats")) {
      this.captures.set(command.id, { worker: this.worker, revision: this.runtimeRevision });
    }
  }

  private response(response: RpcResponse, command: RpcCommand & { id: string }): void {
    const history = [...this.historyReads.values()].find(flight => response.id === flight.requestId);
    if (history) {
      try { history.data = history.read.finish(response); }
      catch (error) {
        if (!(error instanceof CommandError)) throw error;
        history.error = error; // Resource/cursor refusals must not stop the worker.
      }
      if (history.read.identity.kind === "projection" && !history.error) {
        if (history.terminalCurrent && this.currentHistory(history)) {
          const projection = history.data as FrontendHistory;
          this.retain({ type: "history", ...projection });
          this.projectionBase = { worker: history.worker, identity: history.read.identity, history: projection };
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
      if (response.success && response.command === "get_state" && capture && capture.worker === this.worker
        && capture.revision === this.runtimeRevision && this.worker?.interactionRuntime()?.active) {
        if (response.data.sessionId !== this.record.piSessionId || response.data.sessionFile !== this.catalog.sessionFile(this.id)) {
          throw new Error("Pi state changed managed conversation identity");
        }
        this.trackCommand(this.catalog.updateTitle(this.id, response.data.sessionName));
        this.retain({ type: "pi_state", state: response.data });
        this.changed();
      }
    }
    if (command.type === "get_session_stats") {
      const capture = this.captures.get(command.id);
      this.captures.delete(command.id);
      // Stats are a synchronous snapshot at this stdout position. Streaming
      // changes historyVersion, but does not invalidate a same-runtime count.
      if (response.success && response.command === "get_session_stats" && capture && capture.worker === this.worker
        && capture.revision === this.runtimeRevision && this.worker?.interactionRuntime()?.active) {
        if (response.data.sessionId !== this.record.piSessionId || response.data.sessionFile !== this.catalog.sessionFile(this.id)) {
          throw new Error("Pi stats changed managed conversation identity");
        }
        this.retain({ type: "session_stats", stats: response.data });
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
    return this.worker?.interactionRuntime()?.active === true && !this.workspacePending()
      && this.conversation.idle && !this.conversation.compacting && !this.conversation.sessionState?.isStreaming;
  }

  private currentHistory(flight: HistoryFlight): boolean {
    const runtime = this.worker?.interactionRuntime();
    return flight.worker === this.worker && flight.revision === this.runtimeRevision && runtime?.active === true
      && runtime.id === flight.read.identity.runtimeId && runtime.sessionId === flight.read.identity.sessionId
      && runtime.sessionFile === flight.read.identity.sessionFile && flight.version === this.conversation.historyVersion
      && this.historyIdle() && !this.stopRequested && !this.exit;
  }

  private async readHistory(worker: PiProcess, kind: HistoryKind, check: () => void, since?: string): Promise<HistoryData> {
    // Reserve a slot for internal hydration; observational read pressure must
    // not turn a scheduled refresh into a worker failure.
    if (this.historyReads.size >= (kind === "projection" ? 4 : 3)) throw new CommandError("resource_limit", "Too many session history readers");
    const runtime = worker.interactionRuntime();
    if (!runtime?.active) throw new CommandError("session_unavailable", "History runtime is unavailable");
    const identity = { version: 1 as const, invocationId: randomUUID(), runtimeId: runtime.id,
      sessionId: this.record.piSessionId, sessionFile: this.catalog.sessionFile(this.id), kind };
    const previous = this.projectionBase;
    const base = kind === "projection" && previous?.worker === worker && previous.identity.runtimeId === identity.runtimeId
      && previous.identity.sessionId === identity.sessionId && previous.identity.sessionFile === identity.sessionFile ? previous : undefined;
    const flight: HistoryFlight = { worker, revision: this.runtimeRevision, read: new HistoryRead(identity, base?.history),
      message: `/${HISTORY_COMMAND} ${JSON.stringify({ ...identity, since, base: base?.identity.invocationId })}` };
    const guard = () => {
      this.catalog.assertExecutionAllowed(); check();
      const current = worker.interactionRuntime();
      if (worker !== this.worker || this.runtimeRevision !== flight.revision || !current?.active || current.id !== identity.runtimeId
        || current.sessionId !== identity.sessionId || current.sessionFile !== identity.sessionFile || this.stopRequested || this.exit) {
        throw new CommandError("stale_runtime", "History context changed");
      }
    };
    this.historyReads.set(identity.invocationId, flight);
    try {
      // Capture around the worker's authoritative projection, never at stop time.
      const before = kind === "projection" ? await this.historyFingerprint() : undefined;
      await this.ensureBundledCommand(worker, HISTORY_COMMAND, "service.ts", guard);
      await worker.request({ type: "prompt", message: flight.message }, () => {
        guard();
        if (kind === "projection" && !this.historyIdle()) {
          throw new CommandError("session_busy", "History capture requires an idle session");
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

  private async ensureBundledCommand(worker: PiProcess, name: string, source: string, guard: () => void, discovery?: RpcResponse): Promise<void> {
    guard();
    const runtimeId = worker.interactionRuntime()?.id;
    if (!runtimeId) throw new CommandError("stale_runtime", "Bundled command runtime changed");
    const revision = this.runtimeRevision;
    let cached = this.bundledCommands;
    if (!cached || cached.worker !== worker || cached.runtimeId !== runtimeId || cached.revision !== revision) {
      // Discovery belongs to the runtime, not the lifetime of its first viewer.
      const context = () => {
        this.catalog.assertExecutionAllowed();
        const runtime = worker.interactionRuntime();
        if (worker !== this.worker || revision !== this.runtimeRevision || !runtime?.active || runtime.id !== runtimeId
          || runtime.sessionId !== this.record.piSessionId || runtime.sessionFile !== this.catalog.sessionFile(this.id)
          || this.stopRequested || this.exit) throw new CommandError("stale_runtime", "Bundled command context changed");
      };
      const commands = (async () => {
        const response = discovery ?? await worker.request({ type: "get_commands" }, context);
        context();
        if (!response.success || response.command !== "get_commands") throw new Error("Unexpected Pi command discovery response");
        return response.data.commands;
      })();
      this.bundledCommands = cached = { worker, runtimeId, revision, discovery: commands };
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
    const worker = this.worker;
    if (!worker?.interactionRuntime()?.active || this.stopRequested || this.exit) return Promise.resolve();
    this.refresh = (async () => {
      do {
        this.refreshAgain = false;
        const revision = this.runtimeRevision;
        const stateGuard = () => {
          checkRuntime?.();
          if (worker !== this.worker || revision !== this.runtimeRevision || !worker.interactionRuntime()?.active || this.stopRequested || this.exit) {
            throw new CommandError("stale_runtime", "State capture context changed");
          }
        };
        const guard = () => {
          stateGuard();
          if (!this.historyIdle()) throw new CommandError("stale_runtime", "History capture context changed");
        };
        try {
          await worker.request({ type: "get_state" }, stateGuard);
          if (worker !== this.worker || revision !== this.runtimeRevision) { this.refreshAgain = true; return; }
          if (checkRuntime) {
            checkRuntime();
            this.checkIdentity();
          }
          await worker.request({ type: "get_session_stats" }, stateGuard);
          if (worker !== this.worker || revision !== this.runtimeRevision) { this.refreshAgain = true; return; }
          if (!this.historyIdle()) return;
          if (checkRuntime || !this.conversation.hydrated) await this.readHistory(worker, "projection", guard);
        } catch (error) {
          if (!(error instanceof CommandError) || !["stale_runtime", "session_busy"].includes(error.code)) throw error;
          // A handoff can invalidate queued reads before dispatch or capture.
          // Runtime/workspace readiness or settlement resumes refresh; preserve
          // coalesced signals without retrying an inactive or busy runtime.
          if (error.code !== "session_busy") this.refreshAgain = true;
          return;
        }
      } while (this.refreshAgain && worker === this.worker && this.historyIdle() && !this.stopRequested && !this.exit
        && (checkRuntime || !this.navigationRefreshPending()));
    })().catch((error: unknown) => { this.refreshAgain = false; throw error; }).finally(() => {
      this.refresh = undefined;
      // A settlement/runtime signal can arrive while get_state is pending or in
      // the same stdout batch as its response. Do not lose that coalesced read.
      if (this.refreshAgain && this.worker?.interactionRuntime()?.active && !this.stopRequested && !this.exit) this.scheduleRefresh();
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
      if (error instanceof CommandError && ["resource_limit", "resource_unavailable", "session_busy", "stale_runtime"].includes(error.code)) {
        console.error(JSON.stringify({ type: "history_refresh_refused", code: error.code }));
        return;
      }
      this.error ??= asError(error);
      if (this.worker) void this.worker.stop();
      this.changed();
    });
  }

  private navigationRefreshPending(): boolean {
    return this.bundled?.dispatched === true && ["history.navigate", "session.handoff"].includes(this.bundled.operation);
  }

  private updateSubagentRuns(raw?: string): void {
    let payload: unknown;
    try { payload = raw === undefined ? { runs: [] } : JSON.parse(raw); } catch { return; }
    if (!object(payload) || !Array.isArray(payload.runs)) return;
    const subagentRuns: SessionActivity["subagentRuns"] = [];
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
      const pendingRequests: SessionActivity["subagentRuns"][number]["pendingRequests"] = [];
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

  private publish(change: Pick<OwnedSessionUpdate, "owner" | "conversation" | "effect" | "command" | "acceptedQueue" | "closeFrontend">): void {
    if (this.teamRunStates.size && (!change.conversation || change.owner)) this.scheduleTeamAvailability();
    if (change.owner?.teamMessageable !== undefined) this.publishedTeamMessageable = change.owner.teamMessageable;
    const update: OwnedSessionUpdate = {
      sessionId: this.id, serviceEpoch: this.catalog.epoch, runtimeRevision: this.runtimeRevision,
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
    const revision = this.worker?.interactionRevision ?? 0;
    if (revision !== this.workerRevision) {
      this.projectionBase = undefined;
      this.bundledCommands = undefined;
      if (this.workerRevision > 0) {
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
    this.runtimeRevision += revision - this.workerRevision;
    this.workerRevision = revision;
  }

  private checkIdentity(): void {
    const runtime = this.worker?.interactionRuntime();
    const state = this.conversation.sessionState;
    const sessionFile = runtime?.active && runtime.sessionId === this.record.piSessionId ? this.catalog.sessionFile(this.id) : undefined;
    // Runtime lifecycle identity remains authoritative while a handoff's cached
    // get_state snapshot is absent. Never block cancellation on that cache.
    if (!runtime?.active || runtime.sessionId !== this.record.piSessionId || runtime.sessionFile !== sessionFile
      || state && (state.sessionId !== this.record.piSessionId || state.sessionFile !== sessionFile)) {
      throw new Error("Pi runtime changed managed conversation identity or became unavailable");
    }
  }

  private checkStatusIdentity(status: { cwd: string; sessionFile: string }): void {
    const runtime = this.worker?.interactionRuntime();
    if (!runtime?.active || status.cwd !== runtime.cwd || status.sessionFile !== runtime.sessionFile) throw new Error("Pi startup status targets a different runtime");
  }

  private workspacePending(): boolean { return this.workspace?.transitionPending === true; }

  private checkWorkspaceTransition(): void {
    if (this.workspace?.transitionError) throw new Error(this.workspace.transitionError);
  }

  private usableWorkspace(): boolean {
    const runtime = this.worker?.interactionRuntime();
    return !!runtime?.active && runtime.sessionId === this.record.piSessionId && runtime.sessionFile === this.catalog.sessionFile(this.id)
      && this.trustWorkerRevision === this.workerRevision && this.workspaceWorkerRevision === this.workerRevision
      && this.trust?.state === "ready" && this.trust.cwd === runtime.cwd && this.trust.sessionFile === runtime.sessionFile
      && this.workspace?.transitionPending === false && !this.workspace.transitionError
      && this.workspace.cwd === runtime.cwd && this.workspace.sessionFile === runtime.sessionFile;
  }

  private checkRunning(): void {
    this.catalog.assertExecutionAllowed();
    if (this.stopRequested) throw new Error("Session startup was stopped");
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
  return operation === "access.set" || operation === "access.cycle" || operation === "integration.set" || operation === "integration.cycle";
}

// Session operations that report Busy while in flight, with their footer label.
const BUSY_LABELS: Partial<Record<string, string>> = {
  "history.navigate": "switching branch", "history.delete": "deleting branch", "history.prune": "pruning history",
  "history.clone": "cloning history", "history.fork": "forking history", "session.handoff": "writing handoff",
  "workspace.enter": "entering workspace", "workspace.integrate": "integrating workspace", "workspace.revert": "reverting workspace",
  "workspace.undo": "undoing integration", "workspace.discard": "discarding workspace",
};

function busyOperation(flight: { operation: string } | undefined): boolean {
  return !!flight && BUSY_LABELS[flight.operation] !== undefined;
}

/** Operations that copy this conversation into a new session. */
function detachingOperation(operation: string): boolean {
  return operation === "session.handoff" || operation === "history.clone" || operation === "history.fork";
}

function contextOperation(operation: string): boolean {
  return operation === "history.navigate" || operation === "history.delete" || operation === "history.prune" || operation.startsWith("workspace.");
}

// serviceUi envelopes plain generic confirmation titles. No frontend-specific UI.
function bashInterruptInteraction(title: string): boolean {
  try {
    const value: unknown = JSON.parse(title);
    return object(value) && value.kind === "pi_service_dialog" && value.title === "Stop running background commands too?";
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
  return { code: "delivery_uncertain", message: "Prompt delivery is uncertain; inspect the conversation before editing/resubmitting" };
}

function asError(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }

/** A stable ID for one tool call, so a retry repeats the same request. */
function requestUuid(...parts: string[]): string {
  const hex = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}
