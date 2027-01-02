import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Duplex } from "node:stream";
import { RemoteListener, listenerPort, listenerAddresses, type PeerAccess } from "./remote-transport.js";
import { BrowserDevices } from "./browser-devices.js";
import { PeerTrust } from "./peer-trust.js";
import { PeerPairing } from "./peer-pairing.js";
import { HubMerge } from "./hub-merge.js";
import { hubOf } from "./network.js";
import { hostOrigin, peerEndpoint } from "../../pi/extensions/shared/read-host-registry.mjs";
import { chmod, lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { HostOwner, type HostOwnerOptions, type HostSummaries, type OwnedThread, type OwnedThreadUpdate, type OriginNotification, type SnapshotCursor } from "./host-owner.js";
import { CONVERSATION_SECTIONS } from "./pi-conversation.js";
import { SnapshotPages } from "./snapshot-pages.js";
import { RemoteNotifications } from "./remote-notifications.js";
import { DesktopNotifications } from "./desktop-notifications.js";
import { WebPushNotifications } from "./web-push.js";
import type { ThreadSubscription } from "./thread-subscription.js";
import { projectSettingsDraft, projectTools } from "./project-definition.js";
import { CommandError, serverRestarted } from "./thread-commands.js";
import { identifier, hostCommand } from "./host-commands.js";
import { object } from "./pi-records.js";
import { CAPABILITIES, MAX_REQUEST, PROTOCOL, REMOTE_METHODS, records, RecordWriter } from "./local-protocol.js";
import { defaultRoot, endpoint, forcedRestart, recoverySteps, serviceBuild, serviceInstallation } from "./service-paths.js";
import { HostsConflict } from "./hosts-edit.js";
import { HubSync } from "./hub-sync.js";
import { ServiceRestart } from "./service-restart.js";
import { planInstall } from "./service-install.js";
import { RexHost } from "./rex-host.js";
import { readExtensionSettings } from "../../pi/extensions/shared/read-extension-settings.mjs";
import { ConnectionDiagnostics, diagnosticCode, serviceDiagnostic, renewalDiagnostic } from "./connection-diagnostics.js";

/** For the private socket and enabled peers, never for browsers. */
const BROWSER_METHODS = new Set(["browser.pair.preview", "browser.pair.approve", "browser.devices.list", "browser.devices.revoke"]);
/** What a hub asks of its members. */
const HUB_METHODS = new Set(["project.mirror", "project.thread.start", "project.thread.message", "project.thread.configure", "project.thread.read", "project.thread.stop", "project.thread.pending", "project.thread.interaction", "project.thread.reports", "project.thread.reports.ack"]);

function exact(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new CommandError("invalid_command", "Unknown IPC field");
}

function snapshotCursor(value: unknown): SnapshotCursor | undefined {
  if (value === undefined) return;
  if (!object(value)) throw new CommandError("invalid_command", "Invalid snapshot cursor");
  exact(value, ["threadId", "serviceEpoch", "runtimeRevision", "conversationRevisions", "historyDelta"]);
  const revisions = value.conversationRevisions;
  if (value.historyDelta !== undefined && value.historyDelta !== true) throw new CommandError("invalid_command", "Invalid snapshot cursor");
  if (!identifier(value.threadId) || !identifier(value.serviceEpoch) || !Number.isSafeInteger(value.runtimeRevision) || (value.runtimeRevision as number) < 0 || !object(revisions)
    || Object.keys(revisions).length !== Object.keys(CONVERSATION_SECTIONS).length
    || Object.keys(CONVERSATION_SECTIONS).some((key) => !Number.isSafeInteger(revisions[key]) || (revisions[key] as number) < 0)) {
    throw new CommandError("invalid_command", "Invalid snapshot cursor");
  }
  return value as SnapshotCursor;
}

/** Same-user local IPC. Filesystem ownership/modes are the authentication boundary.
 * A transport has at most one attachment; caller-supplied attachment IDs are refused. */
export async function runService(options: HostOwnerOptions & { root: string; port?: number }): Promise<void> {
  serviceDiagnostic("start");
  try { await serve(options); serviceDiagnostic("stopped"); }
  catch (error) { serviceDiagnostic("failure", { code: diagnosticCode(error) }); throw error; }
}
async function serve(options: HostOwnerOptions & { root: string; port?: number }): Promise<void> {
  const path = endpoint(options.root);
  if (Buffer.byteLength(path) > 100) throw new Error("Unix endpoint path is too long; select a shorter private --root");
  const port = listenerPort(options.port);
  const settings = readExtensionSettings();
  const webSettings = settings.server?.webui;
  const webRoot = webSettings?.enabled ? join(options.appRoot, "web") : undefined;
  const buildId = await serviceBuild();
  let hubSync: HubSync | undefined;
  const owner = await HostOwner.open({ ...options, remoteBash: true });
  const restarts = new ServiceRestart(options, owner.hostId, owner.serviceEpoch);
  const rexHost = new RexHost();
  void rexHost.current();
  let browserDevices: BrowserDevices | undefined;
  const browsers = (): BrowserDevices => {
    if (!browserDevices) throw new CommandError("unsupported_command", "Enable the WebUI for this service profile and restart it first");
    return browserDevices;
  };
  let webPush: WebPushNotifications | undefined;
  let desktop: DesktopNotifications;
  const deliverNotification = (event: OriginNotification) => {
    desktop.publish(event);
    webPush?.publish(event);
  };
  const remoteNotifications = new RemoteNotifications(deliverNotification, options.root);
  let trust: PeerTrust, pairing: PeerPairing | undefined, merge!: HubMerge;
  const addresses = listenerAddresses(port);
  const requireMergeProfile = () => {
    if (options.root !== defaultRoot()) throw new CommandError("unsupported_command", "Custom --root profiles cannot merge networks");
  };
  let mergeTimer: NodeJS.Timeout | undefined;
  let relayedPair: { id: string; hub: Awaited<ReturnType<HubSync["pairingHub"]>> } | undefined;
  const clients = new Map<Socket, ConnectionDiagnostics>();
  const summaryStops = new Set<() => void>();
  let remote: RemoteListener | undefined;
  let startReady!: () => void, startFailed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { startReady = resolve; startFailed = reject; });
  void ready.catch(() => undefined);
  let installing = false;
  let stopping = false;
  let shutdownFailure: unknown;
  let cleanupTimer: NodeJS.Timeout | undefined;
  const cleanup = async (): Promise<void> => {
    if (stopping) return;
    try { await owner.cleanupWorkspaces(); }
    catch (error) { console.error(JSON.stringify({ type: "workspace_cleanup", timestamp: new Date().toISOString(), error: diagnosticCode(error) })); }
    finally {
      if (!stopping) cleanupTimer = setTimeout(() => { void cleanup(); }, 24 * 60 * 60 * 1000);
    }
  };
  const server = createServer((socket) => {
    const diagnostics = new ConnectionDiagnostics(randomUUID(), "local");
    if (stopping || clients.size >= 64) { diagnostics.action("destroy", "admission_rejected"); socket.destroy(); return; }
    diagnostics.log("open");
    clients.set(socket, diagnostics);
    let rejected = false;
    void connection(socket, false, undefined, diagnostics.connectionId, diagnostics).catch((error) => {
      rejected = true; diagnostics.action("handler_rejected", "handler_rejected", error);
      diagnostics.action("destroy", "handler_rejected"); socket.destroy();
    }).finally(() => { if (!rejected) diagnostics.log("handler_complete"); clients.delete(socket); });
  });
  let resolveStopped!: () => void;
  const stopped = new Promise<void>((resolve) => { resolveStopped = resolve; });
  const shutdown = async (force: boolean, drain = false): Promise<void> => {
    if (stopping) throw new CommandError("thread_unavailable", "Service is already stopping");
    serviceDiagnostic("shutdown_requested");
    if (drain) {
      stopping = true;
      await owner.drain();
    }
    // HostOwner fences admissions in the same turn as the preflight.
    const task = owner.shutdown(force);
    stopping = true;
    if (owner.shutdownStarted) {
      clearTimeout(cleanupTimer);
      serviceDiagnostic("shutdown_started");
      remoteNotifications.stop();
      webPush?.close();
      owner.notifications.off("notification", deliverNotification);
      for (const stop of summaryStops) stop();
    }
    try { await task; serviceDiagnostic("shutdown_complete"); }
    catch (error) {
      // A preflight refusal leaves the owner usable. A cleanup failure retains
      // its fence/claim and terminates this owner after the diagnostic reply;
      // only explicit B2 reconciliation may authorize a later replacement.
      if (owner.shutdownStarted) shutdownFailure = error;
      else stopping = false;
      serviceDiagnostic(owner.shutdownStarted ? "shutdown_failed" : "shutdown_refused", { code: diagnosticCode(error) });
      throw error;
    }
  };
  async function connection(socket: Duplex, isRemote = false, onDetach?: (detach: (error?: Error) => void) => void,
    connectionId: string = randomUUID(), diagnostics = new ConnectionDiagnostics(connectionId, isRemote ? "ws" : "local"), access?: PeerAccess,
    localBrowser = false): Promise<void> {
    const writer = new RecordWriter(socket);
    const pages = new SnapshotPages();
    let handshaken = false;
    let plan: Awaited<ReturnType<typeof planInstall>> | undefined;
    let installedBuild: string | undefined;
    let subscription: ThreadSubscription | undefined;
    let thread: OwnedThread | undefined;
    let pending = 0, viewGeneration = 0;
    type WindowView = { target: OwnedThread; view: ThreadSubscription };
    let opening: { id: string; task: Promise<WindowView> } | undefined;
    const detach = () => { viewGeneration++; pages.clear(); subscription?.close(); subscription = undefined; thread = undefined; };
    let summaryFeed: { previous: string; timer?: NodeJS.Timeout } | undefined;
    const stopSummaries = () => {
      if (summaryFeed?.timer) clearTimeout(summaryFeed.timer);
      summaryFeed = undefined;
      summaryStops.delete(stopSummaries);
    };
    let notificationListener: ((notification: OriginNotification) => void) | undefined;
    const stopNotifications = () => {
      if (notificationListener) owner.notifications.off("notification", notificationListener);
      notificationListener = undefined;
      summaryStops.delete(stopNotifications);
    };
    const closeViews = () => { stopSummaries(); stopNotifications(); detach(); };
    let closing = false;
    let closeDeadline: NodeJS.Timeout | undefined;
    const closed = new Promise<void>((resolve) => socket.once("close", resolve));
    const disconnect = (error: Error & { code?: string }, code = "service_connection_error") => {
      if (closing) return;
      closing = true;
      const record = { type: "disconnected", connectionId, code: error.code ?? code, message: error.message.slice(0, 1024) };
      diagnostics.action("disconnect", "service_disconnect", { code: record.code });
      // Revoke authority immediately. A diagnostic must never keep a dead/slow viewer alive.
      closeViews();
      if (socket.destroyed) return;
      closeDeadline = setTimeout(() => { diagnostics.action("destroy", "disconnect_deadline"); socket.destroy(); }, 100);
      void writer.send(record).then(() => {
        diagnostics.action("end", "disconnect_sent"); socket.end();
      }, (error) => { diagnostics.action("destroy", "disconnect_write_failed", error); socket.destroy(); });
    };
    onDetach?.((error) => { if (error) disconnect(error); else closeViews(); });
    const revoke = () => {
      if (closing) return;
      closing = true;
      closeViews();
      diagnostics.action("destroy", "service_disconnect", { code: "peer_revoked" });
      // Do not drain buffered thread data after authorization changes.
      socket.destroy();
    };
    const remoteAdmission = (statusOnly = false) => {
      if (access && !access(statusOnly)) { revoke(); throw new CommandError("peer_revoked", "Peer disconnected or unpaired"); }
      if (closing || socket.destroyed) throw new CommandError("attachment_closed", "Connection closed");
    };
    const checkAccess = access ? setInterval(() => { if (!access(true)) revoke(); else if (!access()) closeViews(); }, 750) : undefined;
    checkAccess?.unref();
    const handshakeDeadline = setTimeout(() => disconnect(new Error("Service handshake timed out after 10 seconds"), "handshake_timeout"), 10000);
    socket.once("close", () => { clearInterval(checkAccess); clearTimeout(handshakeDeadline); clearTimeout(closeDeadline); });
    socket.on("error", (error: Error) => {
      if (!isRemote) {
        diagnostics.observed("socket_error"); diagnostics.log("error", { cause: "socket_error", code: diagnosticCode(error) });
      }
      disconnect(error, "transport_error");
    });
    if (!isRemote) {
      socket.once("end", () => { diagnostics.observed("stream_end"); diagnostics.log("end", { cause: "stream_end" }); });
      socket.once("close", () => { diagnostics.observed("stream_close"); diagnostics.log("close", { cause: "stream_close" }); });
    }
    socket.once("close", closeViews);
    const send = async (value: unknown, options: { control?: boolean; ordered?: boolean; started?: () => void; statusOnly?: boolean } = {}) => {
      if (access) remoteAdmission(options.statusOnly);
      const completed = pages.prepare(value);
      return writer.send(value, options).then(() => completed).catch((error: Error) => { disconnect(error, "output_error"); throw error; });
    };
    const discoverySummaries = (): HostSummaries & { desktopNotifications?: ReturnType<DesktopNotifications["preferences"]> } => {
      return { ...owner.summaries(), ...(!access && { registryGeneration: hubSync!.generation }), ...(!isRemote && { desktopNotifications: desktop.preferences() }) };
    };
    async function pumpSummaries(feed: NonNullable<typeof summaryFeed>, initial?: HostSummaries): Promise<void> {
      if (summaryFeed !== feed) return;
      if (socket.destroyed || owner.shutdownStarted) { stopSummaries(); return; }
      try {
        if (!initial) {
          await owner.refreshProjects();
          if (summaryFeed !== feed) return;
        }
        const result = initial ?? discoverySummaries();
        const serialized = JSON.stringify(result);
        if (serialized !== feed.previous) {
          await send({ type: "summaries", result });
          feed.previous = serialized;
        }
        // Schedule only after the previous write drains. Slow peers retain at
        // most one summary write, and intermediate changes coalesce naturally.
        if (summaryFeed === feed) feed.timer = setTimeout(() => { void pumpSummaries(feed); }, 750);
      } catch (error) { disconnect(error instanceof Error ? error : new Error("Thread discovery failed"), "discovery_error"); }
    }
    async function pump(view: ThreadSubscription): Promise<void> {
      try {
        while (!socket.destroyed && subscription === view) {
          const update = await view.next();
          if (subscription !== view) break;
          await send({ type: "update", update });
        }
      } catch (error) {
        if (subscription === view) disconnect(error instanceof Error ? error : new Error("Thread update stream failed"));
      }
    }
    async function request(record: Record<string, unknown>): Promise<void> {
      const receivedAt = performance.now();
      const control = record.method === "heartbeat" || record.method === "grant";
      const statusOnly = record.method === "hello" || record.method === "hub.status" || record.method === "hub.merge.status" && !!access && merge.allowsStatus(record.payload, access.hostId);
      let stopAfterReply = false;
      if (closing) return;
      try {
        exact(record, ["id", "method", "payload"]);
        if (!identifier(record.id) || typeof record.method !== "string" || !object(record.payload)) throw new CommandError("invalid_command", "Invalid IPC request");
        const p = record.payload;
        if (socket.destroyed) throw new CommandError("attachment_closed", "Connection closed");
        if (isRemote && !REMOTE_METHODS.has(record.method)
          && !(localBrowser && record.method === "hub.leave")
          && !(access && BROWSER_METHODS.has(record.method))) {
          throw new CommandError("unsupported_command", "Method is not available on remote transport");
        }
        if (access && !access() && !statusOnly) throw new CommandError("permission_denied", "Only network status is available to this peer");
        remoteAdmission(true);
        const hubAdmission = () => { remoteAdmission(); if (access) hubSync!.assertFromHub(access.hostId); };
        if (HUB_METHODS.has(record.method)) hubAdmission();
        let result: unknown;
        if (!handshaken && record.method !== "hello") throw new CommandError("unsupported_command", "Handshake is required");
        switch (record.method) {
          case "hello":
            exact(p, ["version", "responseChunks"]);
            if (p.responseChunks !== undefined && typeof p.responseChunks !== "boolean") throw new CommandError("invalid_command", "Invalid transport negotiation");
            if (handshaken || p.version !== PROTOCOL) throw new CommandError("unsupported_command", "Incompatible protocol; select a compatible endpoint explicitly (no fallback)");
            handshaken = true;
            writer.chunks = p.responseChunks === true;
            clearTimeout(handshakeDeadline);
            result = { version: PROTOCOL, capabilities: [...CAPABILITIES.filter((c) => !isRemote || c !== "service.stop" && c !== "notifications.desktop.toggle"),
              ...(owner.projectHub ? ["projects.hub", "projects.proposals"] : []),
              ...((!isRemote || access) && browserDevices ? ["browser.devices", "browser.pair"] : [])],
              transport: isRemote ? "ws" : "local", connectionId, hostId: owner.hostId,
              buildId, appRoot: options.appRoot, serviceEpoch: owner.serviceEpoch, stopping: owner.shutdownStarted,
              network: listenerAddresses(port), rexHostId: await rexHost.current(), ...(!isRemote ? { endpoint: path } : {}) };
            break;
          case "peer.pair.start": {
            requireMergeProfile();
            exact(p, ["endpoint", "port", "receive"]);
            if (typeof p.receive !== "boolean" || p.receive && (p.endpoint !== undefined || p.port !== undefined)) throw new CommandError("invalid_command", "Arm locally without an address, or specify an address to dial");
            if (p.receive && access) throw new CommandError("permission_denied", "Arm Receive pairing on the machine itself");
            let endpoint: string | undefined;
            if (!p.receive) {
              try {
                endpoint = typeof p.endpoint === "string" && /^https?:\/\//i.test(p.endpoint) && p.port === undefined
                  ? peerEndpoint(p.endpoint) : hostOrigin(p.endpoint, p.port);
              }
              catch (error) { throw new CommandError("invalid_command", error instanceof Error ? error.message : "Invalid peer address"); }
              const hub = await hubSync!.pairingHub().catch(error => { throw new CommandError("resource_unavailable", error.message); });
              if (hub.hostId !== owner.hostId) {
                if (access) throw new CommandError("resource_conflict", "This machine is not the hub");
                result = await hubSync!.pairingRequest(hub, record.method, p, AbortSignal.timeout(20000));
                if (object(result) && typeof result.id === "string") relayedPair = { id: result.id, hub };
                break;
              }
            }
            const registry = await merge.ready(p.receive);
            remoteAdmission();
            result = pairing!.start(access?.hostId ?? owner.hostId, endpoint, hubOf(registry), registry.members.map(member => member.alias));
            break;
          }
          case "peer.pair.status":
          case "peer.pair.confirm":
          case "peer.pair.cancel": {
            requireMergeProfile();
            exact(p, record.method === "peer.pair.confirm" ? ["id", "code"] : ["id"]);
            if (!access && relayedPair?.id === p.id) {
              result = await hubSync!.pairingRequest(relayedPair!.hub, record.method, p, AbortSignal.timeout(20000));
              break;
            }
            const actor = access?.hostId ?? owner.hostId;
            result = record.method === "peer.pair.status" ? pairing!.status(actor, p.id)
              : record.method === "peer.pair.confirm" ? pairing!.confirm(actor, p.id, p.code) : await pairing!.cancel(actor, p.id);
            break;
          }
          case "hub.merge.admit":
            requireMergeProfile();
            if (!access) throw new CommandError("permission_denied", "Only a listed receiver can forward a pairing");
            exact(p, ["hostId", "fingerprint", "alias", "endpoint", "expiresAt"]);
            result = await merge.admit(p, access.hostId, remoteAdmission);
            break;
          case "hub.merge.start": case "hub.merge.status": case "hub.merge.cancel":
          case "hub.merge.complete": case "hub.merge.discard": case "hub.merge.recover":
            requireMergeProfile();
            if (!access && relayedPair && relayedPair.id === p.id) {
              result = await hubSync!.pairingRequest(relayedPair.hub, record.method, p, AbortSignal.timeout(20000));
            } else result = await merge.ui(record.method, p, access?.hostId ?? owner.hostId, remoteAdmission);
            break;
          case "browser.pair.preview":
            exact(p, ["code"]); result = browsers().preview(p.code); break;
          case "browser.pair.approve":
            exact(p, ["approvalId", "name", "origin", "confirmed"]);
            browsers().approve(p.approvalId, p.name, p.origin, p.confirmed); result = {}; break;
          case "browser.devices.list":
            exact(p, []); result = browsers().list(); break;
          case "browser.devices.revoke": {
            exact(p, ["id", "confirmed"]);
            if (p.confirmed !== true) throw new CommandError("invalid_command", "Confirm browser revocation");
            const id = await browsers().revoke(p.id);
            remote?.revokeBrowser(id); webPush?.forgetDevice(id);
            result = {};
            break;
          }
          case "health":
            exact(p, []);
            result = { threads: [], serviceEpoch: owner.serviceEpoch, buildId };
            break;
          case "threads":
            exact(p, []);
            result = { threads: owner.list(), serviceEpoch: owner.serviceEpoch, buildId };
            break;
          case "threads.subscribe": {
            exact(p, []);
            await owner.refreshProjects();
            remoteAdmission();
            if (owner.shutdownStarted) throw new CommandError("thread_unavailable", "Service is stopping");
            const summaries = discoverySummaries();
            const initial = !summaryFeed;
            const feed = summaryFeed ??= { previous: JSON.stringify(summaries) };
            summaryStops.add(stopSummaries);
            await send({ type: "response", id: record.id, success: true, result: summaries });
            if (initial) void pumpSummaries(feed, summaries);
            return;
          }
          case "notifications.desktop.toggle":
            exact(p, ["hostId", "threadId", "origin"]);
            if (!identifier(p.hostId) || !identifier(p.threadId) || p.origin !== undefined && p.origin !== "coordinator") throw new CommandError("invalid_command", "Invalid notification thread");
            if (owner.shutdownStarted) throw new CommandError("thread_unavailable", "Service is stopping");
            result = { enabled: await desktop.toggle(p.hostId, p.threadId, p.origin) };
            break;
          case "notifications.subscribe": {
            exact(p, []);
            if (owner.shutdownStarted) throw new CommandError("thread_unavailable", "Service is stopping");
            if (!notificationListener) {
              notificationListener = (notification) => {
                void send({ type: "desktop_notification", notification }).catch(() => undefined);
              };
              owner.notifications.on("notification", notificationListener);
              summaryStops.add(stopNotifications);
            }
            result = { hostId: owner.hostId, serviceEpoch: owner.serviceEpoch };
            break;
          }
          case "hub.status":
          case "hub.change":
          case "hub.edit":
          case "hub.file":
          case "hub.leave":
          case "hub.snapshot":
          case "hub.chunk":
          case "hub.ready":
            result = await hubSync!.request(record.method, p, access?.hostId, remoteAdmission);
            break;
          case "host.options":
            exact(p, ["serviceEpoch", "cwd", "refresh"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            result = await owner.optionsForHost(p.cwd, () => {
              if (socket.destroyed) throw new CommandError("attachment_closed", "Host options reader disconnected");
              remoteAdmission?.();
            }, p.refresh);
            break;
          case "host.complete": {
            exact(p, ["serviceEpoch", "cwd", "prefix", "offset"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            const { serviceEpoch: _epoch, cwd, ...query } = p;
            result = await owner.completeForHost(cwd, query, () => {
              if (socket.destroyed) throw new CommandError("attachment_closed", "Host completion reader disconnected");
              remoteAdmission?.();
            });
            break;
          }
          case "host.describeRepo": {
            if (access) throw new CommandError("permission_denied", "Generate descriptions on the local host");
            exact(p, ["serviceEpoch", "path", "url"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            result = await owner.describeRepo(p.path, p.url);
            break;
          }
          case "host.directories": {
            exact(p, ["serviceEpoch", "path", "offset", "origin"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            const { serviceEpoch: _epoch, ...query } = p;
            result = await owner.directories(query, () => {
              if (socket.destroyed) throw new CommandError("attachment_closed", "Directory reader disconnected");
              remoteAdmission?.();
            });
            break;
          }
          case "thread.board":
            exact(p, p.text === undefined ? ["serviceEpoch", "threadId"] : ["serviceEpoch", "threadId", "revision", "text"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            if (!identifier(p.threadId)) throw new CommandError("invalid_command", "Invalid thread identity");
            result = await owner.threadBoard(p.threadId, p, remoteAdmission);
            break;
          case "host.organize":
            await owner.organize(p, remoteAdmission);
            result = {};
            break;
          case "project.workspace":
            exact(p, ["serviceEpoch", "projectId"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            result = await owner.projectWorkspace(p.projectId);
            break;
          case "project.checkout":
          case "project.storage": {
            const checkout = record.method === "project.checkout";
            exact(p, checkout ? ["serviceEpoch", "projectId", "repo"] : ["serviceEpoch", "projectId"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            result = checkout ? await owner.checkoutProject(p.projectId, p.repo) : { ...await owner.projectStorage(p.projectId), ...await hubSync!.storage(p.projectId) };
            break;
          }
          case "project.read": {
            exact(p, ["projectId", "memory", "editor"]);
            if (p.editor !== undefined && typeof p.editor !== "boolean") throw new CommandError("invalid_command", "Expected a boolean editor flag");
            const project = await owner.readProject(p.projectId, p.memory);
            result = p.editor ? { ...project, toolSuggestions: projectTools } : project;
            break;
          }
          case "project.settings":
            exact(p, ["draft"]);
            result = projectSettingsDraft(p.draft);
            break;
          case "project.edit": result = await owner.editProject(p, remoteAdmission); break;
          case "project.board":
            exact(p, ["projectId", "messages"]);
            result = await owner.projectBoard(p.projectId, p.messages === true);
            break;
          case "project.proposal":
            exact(p, ["projectId", "action", "change", "revision", "save", "group"]);
            if (!access) throw new CommandError("permission_denied", "Project proposal relay requires a paired host");
            result = await owner.projectProposal(p, () => { remoteAdmission(); hubSync!.assertProjectRelay(p.group); });
            break;
          case "project.coordinator":
            exact(p, ["projectId"]);
            result = await owner.openCoordinator(p.projectId, remoteAdmission);
            break;
          case "project.mirror": result = await owner.projectThreads.mirror(p, hubAdmission); break;
          case "project.thread.start": result = await owner.projectThreads.start(p, hubAdmission); break;
          case "project.thread.message": result = owner.projectThreads.message(p); break;
          case "project.thread.configure": result = await owner.projectThreads.configure(p, hubAdmission); break;
          case "project.thread.cancel": owner.cancelThreadStart(p); result = {}; break;
          case "project.thread.read": result = await owner.projectThreads.read(p); break;
          case "project.thread.stop": result = await owner.projectThreads.stop(p, hubAdmission); break;
          case "project.thread.pending":
          case "project.thread.interaction":
            if (!access || localBrowser) throw new CommandError("permission_denied", "Only the hub can route pending project requests");
            if (record.method === "project.thread.pending") { exact(p, []); result = owner.projectThreads.pendingRequests(); }
            else result = await owner.projectThreads.interaction(p, hubAdmission);
            break;
          case "project.thread.report": result = await owner.projectThreads.summarize(p); break;
          case "project.thread.reports": exact(p, []); result = owner.projectThreads.reports(); break;
          case "project.thread.reports.ack": owner.projectThreads.acknowledge(p); result = {}; break;
          case "host.history": {
            exact(p, ["serviceEpoch", "threadId", "offset", "version"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            if (!identifier(p.threadId)) throw new CommandError("invalid_command", "Invalid history thread identity");
            const { serviceEpoch: _epoch, threadId, ...query } = p;
            result = await owner.history(threadId, query, () => {
              if (socket.destroyed) throw new CommandError("attachment_closed", "History reader disconnected");
              remoteAdmission?.();
            });
            break;
          }
          case "host.saved": {
            exact(p, ["serviceEpoch", "threadId", "threadIds"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            const ids = p.threadIds === undefined ? p.threadId : p.threadIds;
            if (Array.isArray(ids) ? p.threadId !== undefined || ids.length < 1 || ids.length > 128 || !ids.every(identifier) || new Set(ids).size !== ids.length
              : p.threadIds !== undefined || !identifier(ids)) throw new CommandError("invalid_command", "Invalid saved thread identities (maximum 128 per batch)");
            result = await owner.saved(ids as string | string[], () => {
              if (socket.destroyed) throw new CommandError("attachment_closed", "Saved-thread reader disconnected");
              remoteAdmission?.();
            });
            break;
          }
          case "window.open": {
            const command = hostCommand(p);
            if (command.operation !== "host.create" || command.payload.provisional !== true) throw new CommandError("invalid_command", "Window open requires a provisional allocation");
            detach();
            const generation = viewGeneration;
            let opened: WindowView | undefined;
            const allocation = owner.command(command, remoteAdmission, (target) => {
              const view = target.subscribe("neovim window");
              opened = { target, view };
              if (socket.destroyed || closing || generation !== viewGeneration) { view.close(); return; }
              thread = target; subscription = view;
              void view.closed.then((reason) => { if (subscription === view) disconnect(reason, "subscription_closed"); });
            });
            const task = allocation.then(() => {
              if (!opened) throw new CommandError("thread_unavailable", "Window allocation did not produce a thread");
              return opened;
            });
            // Capture allocation synchronously, so a following send can wait for
            // this exact window without waiting for its acknowledgment or Pi.
            opening = { id: command.id, task };
            void task.catch(() => undefined);
            const receipt = await allocation;
            const { target, view } = await task;
            await send({ type: "response", id: record.id, success: true,
              result: { ...receipt, attachmentId: view.attachmentId, snapshot: target.snapshot() } });
            if (subscription === view) void pump(view);
            return;
          }
          case "window.submit": {
            exact(p, ["id", "serviceEpoch", "createId", "text", "settings"]);
            if (!identifier(p.id) || !identifier(p.createId) || !opening || opening.id !== p.createId) throw new CommandError("invalid_command", "Submission does not target this window's allocation");
            const { target, view } = await opening.task;
            remoteAdmission();
            result = await target.submitWindow(p, view.attachmentId);
            break;
          }
          case "host.command": result = await owner.command(p, remoteAdmission); break;
          case "thread.manage": result = await owner.manage(p, () => {
            if (socket.destroyed) throw new CommandError("attachment_closed", "Management client disconnected");
            remoteAdmission?.();
          }); break;
          case "thread.manage.status":
            exact(p, ["serviceEpoch", "commandId", "threadId"]);
            if (!identifier(p.serviceEpoch) || !identifier(p.commandId) || !identifier(p.threadId)) throw new CommandError("invalid_command", "Invalid management lookup");
            result = owner.managementStatus(p.serviceEpoch, p.commandId, p.threadId); break;
          case "host.status":
            exact(p, ["serviceEpoch", "commandId"]);
            if (!identifier(p.serviceEpoch) || !identifier(p.commandId)) throw new CommandError("invalid_command", "Invalid command lookup");
            result = owner.hostStatus(p.serviceEpoch, p.commandId); break;
          case "attach": {
            exact(p, ["threadId", "label", "known"]);
            if (!identifier(p.threadId) || typeof p.label !== "string") throw new CommandError("invalid_command", "Invalid attachment");
            // A reattaching frontend names the snapshot it still holds and receives only changed sections.
            const known = snapshotCursor(p.known);
            const target = owner.attachmentTarget(p.threadId);
            if (!target) throw new CommandError("thread_unavailable", "Thread is not live; reconnect to restore a suspended thread, or explicitly reopen it");
            detach();
            thread = target;
            const view = target.subscribe(p.label, known);
            subscription = view;
            void view.closed.then((reason) => { if (subscription === view) disconnect(reason, "subscription_closed"); });
            await send({ type: "response", id: record.id, success: true,
              result: { attachmentId: view.attachmentId, snapshot: view.snapshot } });
            void pump(view);
            return;
          }
          case "detach": exact(p, []); detach(); result = {}; break;
          case "service.install": {
            exact(p, ["hostId", "serviceEpoch", "action", "confirmed"]);
            if (p.hostId !== owner.hostId || p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            const restart = await restarts.latest();
            remoteAdmission();
            if (installing || stopping || restart?.status === "accepted") throw new CommandError("thread_busy", "Install or restart pending");
            const recovery = ` Check for leftover processes, then ${forcedRestart(options.root)}`;
            if (p.action === "check" && p.confirmed === false && !plan && !installedBuild) {
              const preview = await planInstall(options.appRoot);
              // Already-current hosts keep working while other hosts catch up.
              if (!preview.summary.upToDate) owner.checkShutdown(false, recovery);
              plan = preview;
              result = preview.summary;
              break;
            }
            owner.checkShutdown(false, recovery);
            // Older clients cannot confirm the local snapshot replacement warning.
            if (plan && p.action === (plan.summary.replacesLocal ? "replace-local" : "install") && p.confirmed === true && !installedBuild) {
              // Consume this connection's preview before awaiting the installer.
              const preview = plan;
              plan = undefined;
              installing = true;
              try { installedBuild = await preview.install(); }
              finally { installing = false; }
              result = { buildId: installedBuild };
            } else if (p.action === "ready" && p.confirmed === false && installedBuild) {
              const { application } = await serviceInstallation(options.appRoot);
              if (await serviceBuild(application) !== installedBuild) throw new Error("Selected build changed. Check again.");
              result = { buildId: installedBuild };
            } else throw new CommandError("invalid_command", "Check first, then confirm installation on the same connection");
            break;
          }
          case "service.restart": {
            exact(p, ["id", "serviceEpoch", "hostId", "force", "confirmed"]);
            if (installing || stopping) throw new CommandError("thread_busy", "Service is installing or stopping");
            result = await restarts.request(p, remoteAdmission);
            break;
          }
          case "service.restart.status":
            exact(p, ["serviceEpoch", "id"]);
            if (p.serviceEpoch === undefined && p.id === undefined) result = await restarts.latest();
            else {
              if (!identifier(p.serviceEpoch) || !identifier(p.id)) throw new CommandError("invalid_command", "Invalid restart lookup");
              result = await restarts.status(p.serviceEpoch, p.id);
            }
            break;
          case "service.stop":
            exact(p, ["serviceEpoch", "force"]);
            if (p.serviceEpoch !== owner.serviceEpoch) throw serverRestarted();
            if (installing) throw new CommandError("thread_busy", "An installation is in progress");
            if (typeof p.force !== "boolean") throw new CommandError("invalid_command", "Stop requires an intentional force boolean");
            await shutdown(p.force); result = { stopped: true }; stopAfterReply = true; break;
          default: {
            const target = thread;
            const view = subscription;
            if (!target || !view) throw new CommandError("attachment_closed", "Attach before using thread operations");
            switch (record.method) {
              case "snapshot": exact(p, ["known"]); result = target.snapshotSince(snapshotCursor(p.known)); break;
              case "snapshot.history": result = pages.read(p); break;
              case "thread.read":
                result = await target.read(p, () => {
                  if (socket.destroyed || subscription !== view || thread !== target) throw new CommandError("attachment_closed", "Read attachment changed");
                  remoteAdmission?.();
                });
                break;
              case "resource.read": case "resource.complete":
                result = await target.resource(record.method, p, () => {
                  if (socket.destroyed || subscription !== view || thread !== target) throw new CommandError("attachment_closed", "Resource attachment changed");
                  remoteAdmission?.();
                });
                break;
              case "command":
                exact(p, ["version", "id", "threadId", "serviceEpoch", "runtimeRevision", "controlToken", "operation", "payload"]);
                if (p.threadId !== target.id) throw new CommandError("invalid_command", "Command targets another attachment");
                result = await target.command({ ...p, attachmentId: view.attachmentId } as Parameters<OwnedThread["command"]>[0], remoteAdmission);
                break;
              case "grant": exact(p, []); result = target.controlGrant(view.attachmentId) ?? null; break;
              case "heartbeat":
                exact(p, ["controlToken", "reservationId"]);
                if (typeof p.controlToken !== "string" || p.reservationId !== undefined && !identifier(p.reservationId)) throw new CommandError("invalid_command", "Invalid heartbeat");
                result = target.heartbeat(view.attachmentId, p.controlToken, p.reservationId as string | undefined); break;
              case "response.viewed":
                exact(p, ["serviceEpoch", "runtimeRevision", "completionSeq", "controlToken"]);
                if (!identifier(p.serviceEpoch) || !Number.isSafeInteger(p.runtimeRevision) || Number(p.runtimeRevision) < 0
                  || !Number.isSafeInteger(p.completionSeq) || Number(p.completionSeq) < 1
                  || typeof p.controlToken !== "string" || !p.controlToken.length || p.controlToken.length > 128) {
                  throw new CommandError("invalid_command", "Invalid viewing acknowledgement");
                }
                target.responseViewed(view.attachmentId, p.controlToken, p.serviceEpoch, Number(p.runtimeRevision), Number(p.completionSeq));
                result = {}; break;
              case "command.status":
                exact(p, ["serviceEpoch", "commandId"]);
                if (!identifier(p.serviceEpoch) || !identifier(p.commandId)) throw new CommandError("invalid_command", "Invalid command lookup");
                result = target.commandStatus(p.serviceEpoch, p.commandId);
                break;
              case "effect.inspect":
                exact(p, ["controlToken", "update"]);
                if (typeof p.controlToken !== "string" || !object(p.update) || !object(p.update.effect)) throw new CommandError("invalid_command", "Invalid effect offer");
                result = target.inspectEffect(view.attachmentId, p.controlToken, p.update as OwnedThreadUpdate) ?? null;
                break;
              default: throw new CommandError("unsupported_command", `Unavailable in B3: ${record.method}`);
            }
          }
        }
        const handledAt = performance.now();
        const queuedBytes = writer.queuedBytes;
        let writeStartedAt: number | undefined;
        const diagnostic = (event: "delayed" | "confirmed") => renewalDiagnostic("server", event, {
          connectionId, handlingMs: handledAt - receivedAt, writeDelayMs: (writeStartedAt ?? performance.now()) - handledAt,
          responseQueueMs: performance.now() - handledAt, queuedBytes: writer.queuedBytes,
          writableBytes: socket.writableLength, readableBytes: socket.readableLength });
        const warning = control ? setTimeout(() => diagnostic("delayed"), 1000) : undefined;
        try {
          await send({ type: "response", id: record.id, success: true, result,
            ...(control ? { renewal: { handlingMs: handledAt - receivedAt, queuedBytes } } : {}) },
            { control, statusOnly, ordered: record.method === "snapshot.history", started: () => { writeStartedAt = performance.now(); } });
          if (control && performance.now() - receivedAt >= 1000) diagnostic("confirmed");
        } finally { clearTimeout(warning); }
      } catch (error) {
        await send({ type: "response", id: record.id, success: false, error: {
          code: error instanceof CommandError ? error.code : "service_error", message: error instanceof Error ? error.message : "Service request failed",
          ...(error instanceof CommandError && error.delivery ? { delivery: error.delivery } : {}),
          ...(error instanceof HostsConflict ? { current: error.current } : {}) } }, { control, statusOnly: true });
      } finally {
        if (stopAfterReply || shutdownFailure) finish();
      }
    }
    try {
      await ready;
      if (socket.destroyed) return;
      for await (const record of records(socket, MAX_REQUEST)) {
        if (closing) continue;
        if (++pending > 32) {
          disconnect(new Error("Too many concurrent IPC requests"), "request_limit");
          break;
        }
        void request(record).catch((error: Error) => disconnect(error)).finally(() => { pending--; });
      }
    } catch {
      // Parser errors can quote input; never put request contents in diagnostics.
      if (!stopping) disconnect(new Error(socket.destroyed ? "Transport closed while reading IPC input" : "Invalid or oversized IPC input"),
        socket.destroyed ? "transport_closed" : "input_error");
    } finally {
      if (closing && !socket.destroyed) await closed;
      clearInterval(checkAccess); clearTimeout(handshakeDeadline); clearTimeout(closeDeadline); closeViews();
      if (socket.destroyed) diagnostics.observed("stream_close");
      diagnostics.action("destroy", "connection_cleanup"); socket.destroy();
    }
  }
  function finish(): void {
    clearTimeout(cleanupTimer);
    serviceDiagnostic("finish");
    remoteNotifications.stop();
    hubSync?.close();
    owner.closeHub();
    webPush?.close();
    owner.notifications.off("notification", deliverNotification);
    for (const stop of summaryStops) stop();
    pairing?.close();
    clearInterval(mergeTimer); merge?.state.close();
    remote?.close();
    server.close();
    for (const [socket, diagnostics] of clients) { diagnostics.action("destroy", "service_shutdown"); socket.destroy(); }
    resolveStopped();
  }
  // Only the successfully claimed catalog owner may remove a leftover endpoint.
  try {
    hubSync = await HubSync.open(owner);
    trust = new PeerTrust(options.root, hubSync.identity);
    merge = new HubMerge(owner, hubSync, addresses.urls);
    await merge.state.open();
    pairing = new PeerPairing(hubSync.identity, owner.hostId, merge.offer.bind(merge), merge.preview.bind(merge));
    desktop = await DesktopNotifications.open(options.root, settings.notifications?.default !== "disabled");
    try {
      const stat = await lstat(path);
      if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error("Refusing to replace a non-owned Unix endpoint");
      await unlink(path);
    } catch (error) { if (!object(error) || error.code !== "ENOENT") throw error; }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => { server.off("error", reject); resolve(); });
    });
    await chmod(path, 0o600);
    if (webRoot) {
      browserDevices = await BrowserDevices.open(options.root, owner.hostId);
      webPush = await WebPushNotifications.open(options.root, owner.hostId, browserDevices);
    }
    owner.notifications.on("notification", deliverNotification);
    remote = new RemoteListener(port, trust, pairing, merge, hubSync.removed.bind(hubSync), (stream, onDetach, connectionId, diagnostics, access, localBrowser) => connection(stream, true, onDetach, connectionId, diagnostics, access, localBrowser),
      webRoot && browserDevices && webPush ? { root: webRoot, serviceRoot: options.root, hostId: owner.hostId,
        devices: browserDevices, push: webPush } : undefined,
      { hostId: owner.hostId, available: () => !stopping && !owner.shutdownStarted, run: (command, timeout, signal) => owner.runPeerBash(command, timeout, signal) });
    await remote.listen();
    await owner.openProjects(hubSync.isHub, hubSync.canBeReplaced, merge.state.installing);
    hubSync.start();
    merge.state.start();
    mergeTimer = setInterval(() => { void merge.pollRun().catch(() => undefined); }, 1200);
    remoteNotifications.start();
    console.log(JSON.stringify({ network: listenerAddresses(port) }));
    serviceDiagnostic("ready");
    startReady();
    // Cleanup skips its turn while a thread is starting.
    void owner.reopenThreads().catch((error: unknown) => console.error("Could not reopen threads", error))
      .finally(() => { if (!stopping) cleanupTimer = setTimeout(() => { void cleanup(); }, 30_000); });
  } catch (error) {
    serviceDiagnostic("startup_failed", { code: diagnosticCode(error) });
    startFailed(error); hubSync?.close(); remoteNotifications.stop(); webPush?.close();
    owner.notifications.off("notification", deliverNotification);
    pairing?.close(); clearInterval(mergeTimer); merge?.state.close(); remote?.close(); server.close();
    for (const [socket, diagnostics] of clients) { diagnostics.action("destroy", "service_shutdown"); socket.destroy(); }
    await owner.close(); throw error;
  }
  const signal = (name: "SIGTERM" | "SIGINT") => {
    serviceDiagnostic("signal", { signal: name });
    void shutdown(true, true).then(finish, (error) => { shutdownFailure = error; serviceDiagnostic("shutdown_failed", { code: diagnosticCode(error) }); finish(); });
  };
  const sigterm = () => signal("SIGTERM"), sigint = () => signal("SIGINT");
  process.once("SIGTERM", sigterm); process.once("SIGINT", sigint);
  try { await stopped; }
  finally { process.off("SIGTERM", sigterm); process.off("SIGINT", sigint); }
  if (shutdownFailure) throw new Error(`The server stopped, but its cleanup didn't finish.\n${recoverySteps(options.root)}`, { cause: shutdownFailure });
}
