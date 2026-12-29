import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkPi } from "../../pi/scripts/check-pi.mjs";
import { unreconciledEpochs } from "../../pi/scripts/managed-process.mjs";
import { LocalClient } from "./local-client.js";
import { object } from "./pi-records.js";
import { reconcileCommand, serverCommand, serviceBuild, serviceInstallation } from "./service-paths.js";
import { catalogOwnerEpochs } from "./catalog-storage.js";
import { listenerPort } from "./remote-transport.js";
import { managementLock, ServiceSupervisor } from "./service-supervisor.js";
import type { HostOwnerOptions } from "./host-owner.js";

export type ManagementAction = "start" | "stop" | "restart" | "enable" | "disable";
export class ServiceRecoveryRequired extends Error {
  constructor(readonly reason: string, root: string) {
    super(`${reason}\nRun explicit recovery: ${reconcileCommand(root)}, then ${serverCommand(root, "start")}\nDo not delete ownership files. No recovery was attempted.`);
  }
}
/** Shared CLI/frontend lifecycle path. Supervised Linux startup handles crash recovery. */
export async function manageService(action: ManagementAction, options: HostOwnerOptions & { root: string }, config: {
  force: boolean; port?: number; supervisorDirectory?: string; path?: string; expectedEpoch?: string;
  progress?: (step: string) => void;
}): Promise<{ hello?: Record<string, unknown>; alreadyRunning?: boolean; startup?: Record<string, unknown>; message?: string }> {
  const { root, binary } = options;
  const { force, supervisorDirectory, path, expectedEpoch, progress } = config;
  const explicitPort = config.port !== undefined;
  const port = listenerPort(config.port);
  const extraArgs: string[] = [];
  if (explicitPort) extraArgs.push("--port", String(port));
  if (options.provider) extraArgs.push("--provider", options.provider);
  if (options.model) extraArgs.push("--model", options.model);
  progress?.("Checking installation identity");
  const { owner: selected } = await serviceInstallation(options.appRoot);
  const assertManagementOwner = async (hello: Record<string, unknown>): Promise<void> => {
    const running = typeof hello.appRoot === "string" ? (await serviceInstallation(hello.appRoot)).owner : undefined;
    if (running !== selected) throw new Error(`Profile belongs to another installation/checkout (${running}); refusing management from ${selected}. Use a separate --root or its launcher. Explicit compatible frontend attachment remains allowed.`);
  };
  const connect = async (allowDisconnect = false): Promise<Awaited<ReturnType<typeof LocalClient.open>> | undefined> => {
    try { return await LocalClient.open(root); }
    catch (error) {
      const code = String((error as NodeJS.ErrnoException).code);
      if (["ENOENT", "ECONNREFUSED"].includes(code) || allowDisconnect && ["service_disconnected", "ECONNRESET", "EPIPE"].includes(code)) return;
      throw error;
    }
  };
  let supervisor: ServiceSupervisor | undefined;
  // Set when the old server began shutdown but could not finish its cleanup.
  let stopFailure: string | undefined;
  const requireNoClaim = async (): Promise<void> => {
    progress?.("Checking that previous service ownership is released");
    const claimPath = join(root, "owner.lock");
    let claimPresent = false;
    try { await lstat(claimPath); claimPresent = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let reason = claimPresent ? `Service owner lock remains without a reachable service: ${claimPath}.`
      : (await catalogOwnerEpochs(root)).length || unreconciledEpochs(join(root, "processes.sqlite")).length
        ? "Catalog or process registry retains ownership from an interrupted service, even though owner.lock is missing." : undefined;
    if (reason && stopFailure) reason = `The server stopped, but ${stopFailure}. ${reason}`;
    if (reason && !(supervisor?.config.platform === "linux" && ["start", "restart", "enable"].includes(action))) {
      throw new ServiceRecoveryRequired(reason, root);
    }
  };
  const privateLog = async () => {
    const file = await open(join(root, "service.log"), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077) {
      await file.close(); throw new Error("service.log must be a private same-user regular file (0600)");
    }
    return file;
  };
  progress?.("Acquiring management lock (waiting for other lifecycle commands)");
  const unlock = await managementLock(root);
  try {
    progress?.("Checking supervisor registration and current server");
    supervisor = await ServiceSupervisor.load(root, options.appRoot, supervisorDirectory);
    if (supervisor) await supervisor.loaded();
    // Epoch-bound restarts must never follow a replacement service.
    const restartSupervisor = action === "restart" && !expectedEpoch ? supervisor : undefined;
    let existing = await connect(!!restartSupervisor);
    if (expectedEpoch && (!existing || existing.hello.serviceEpoch !== expectedEpoch)) {
      existing?.client.close();
      throw new Error("Service instance changed; restart was not sent");
    }
    // A supervisor can be retrying a failed launch before the socket is ready.
    let waited = false;
    if (restartSupervisor) {
      const deadline = Date.now() + 60_000;
      while (!existing || existing.hello.stopping) {
        if (existing) {
          existing.client.close();
          await assertManagementOwner(existing.hello);
        } else if (!await restartSupervisor.running()) break;
        if (!waited) progress?.("Waiting for the supervised server to become ready or stop");
        waited = true;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for the supervised server to become ready or stop.\nInspect: ${restartSupervisor.logLocation()}`);
        }
        await delay(500);
        existing = await connect(true);
      }
    }
    let startupExit: string | undefined;
    let startupLogOffset = 0;
    const startupError = async (summary: string, failure?: string): Promise<Error> => {
      if (supervisor) {
        const diagnostic = failure ?? await supervisor.startupFailure();
        if (supervisor.config.platform === "linux") return new Error(diagnostic ?? `${summary}\nInspect: ${supervisor.logLocation()}`);
        summary = diagnostic ?? summary;
      }
      let details = "";
      try {
        const log = await open(join(root, "service.log"), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await log.stat();
          if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.mode & 0o077) throw new Error("service.log is not a private same-user regular file");
          const start = Math.max(startupLogOffset, stat.size - 16 * 1024);
          const buffer = Buffer.alloc(Math.max(0, stat.size - start));
          const { bytesRead } = await log.read(buffer, 0, buffer.length, start);
          details = buffer.subarray(0, bytesRead).toString("utf8").trim();
        } finally { await log.close(); }
      } catch (error) { details = `Log excerpt unavailable: ${(error as Error).message}`; }
      return new Error(summary + (details ? `\n${details}` : "") + `\nInspect: ${join(root, "service.log")}`);
    };
    const startSupervised = async (start: () => Promise<void>): Promise<void> => {
      const log = await privateLog();
      try { startupLogOffset = (await log.stat()).size; } finally { await log.close(); }
      try { await start(); }
      catch (error) { throw await startupError(`Service launch failed: ${(error as Error).message}`); }
    };
    if (existing) {
      try {
        await assertManagementOwner(existing.hello);
        if (existing.hello.stopping) throw new Error("Service is stopping; wait for closure and retry explicitly");
        if (waited && supervisor && !explicitPort && existing.hello.buildId === await serviceBuild(supervisor.config.application)) {
          existing.client.close();
          return { hello: existing.hello, alreadyRunning: true };
        }
        if (action === "restart" && !supervisor && !explicitPort && object(existing.hello.network)
          && typeof existing.hello.network.port === "number") extraArgs.push("--port", String(listenerPort(existing.hello.network.port)));
      }
      catch (error) { existing.client.close(); throw error; }
    }
    // Check the saved Node/PATH before stopping a healthy supervised owner.
    // Disable/stop and discovery of an already-running owner remain possible
    // even if the registered runtime has disappeared.
    if (supervisor && (action === "enable" || action === "restart" || action === "start" && !existing)) {
      try {
        progress?.("Checking registered Node runtime and saved PATH");
        await supervisor.validateRuntime();
      } catch (error) { existing?.client.close(); throw error; }
    }
    // Check start configuration before stopping a healthy owner.
    if ((action === "enable" || action === "restart" || action === "start" && !existing) && !supervisor) {
      try {
        progress?.("Checking Pi version and launch configuration");
        if (!binary || !isAbsolute(binary)) throw new Error("Pi >=1.3.0 is required to start a local server. Install Pi and make sure pi is available on PATH.");
        checkPi(binary);
      } catch (error) { existing?.client.close(); throw error; }
    }
    // A retained claim is ownership even when no endpoint is reachable. Fence
    // registration as well as launch; never let another checkout claim startup.
    if (action === "enable" && !existing) await requireNoClaim();
    if (action === "enable" && !supervisor) {
      progress?.("Registering login startup and requesting server launch if stopped");
      existing?.client.close();
      await (await privateLog()).close();
      supervisor = await ServiceSupervisor.create({ ...options, binary: binary!, directory: supervisorDirectory, path, extraArgs });
      if (existing) await supervisor.enable(false);
      else await startSupervised(() => supervisor!.enable(true));
    } else if (action === "enable") {
      progress?.("Enabling login startup and requesting server launch if stopped");
      existing?.client.close();
      if (!existing) await supervisor!.configurePort(explicitPort ? port : undefined);
      if (existing) await supervisor!.enable(false);
      else await startSupervised(() => supervisor!.enable(true));
    } else if (action === "stop" || action === "restart" || action === "disable") {
      if (existing) {
        progress?.(force ? "Requesting forced shutdown: interrupting owned work and saving thread state"
          : "Requesting shutdown: checking for active work, stopping idle threads and saving state");
        try { await existing.client.request("service.stop", { serviceEpoch: existing.hello.serviceEpoch, force }); }
        catch (error) {
          existing.client.close();
          // A refused preflight leaves the same server running and accepting
          // connections. A cleanup failure exits while retaining its claim.
          const view = await connect(true).catch(() => undefined);
          view?.client.close();
          if (view && view.hello.serviceEpoch === existing.hello.serviceEpoch && !view.hello.stopping) {
            if (force || (error as NodeJS.ErrnoException).code !== "thread_busy") throw error;
            throw Object.assign(new Error(`${(error as Error).message}\nThe server is still running. To interrupt that work, run: ${serverCommand(root, `${action} --force`)}`),
              { code: "thread_busy" });
          }
          stopFailure = `cleanup of its threads failed: ${(error as Error).message}`;
        }
        finally { existing.client.close(); }
        progress?.("Waiting for the old server endpoint to close");
        // Do not mistake the old listener for the replacement during restart.
        let closed = false;
        for (let n = 0; n < 600; n++) {
          let view: Awaited<ReturnType<typeof connect>>;
          try { view = await connect(); }
          catch (error) {
            if (!["service_disconnected", "ECONNRESET", "EPIPE"].includes(String((error as NodeJS.ErrnoException).code))) throw error;
            await delay(100); continue;
          }
          if (!view) { closed = true; break; }
          view.client.close();
          if (view.hello.serviceEpoch !== existing.hello.serviceEpoch) throw new Error("Service instance changed during shutdown; refusing further management");
          await delay(100);
        }
        if (!closed) throw new Error("Old service endpoint remains; refusing supervisor teardown/replacement");
        if (supervisor) {
          progress?.("Waiting for the supervisor to confirm process exit");
          await supervisor.waitStopped();
        }
      } else await supervisor?.assertStopped();
      await requireNoClaim();
      if (action === "disable" && supervisor) {
        progress?.("Removing login startup registration");
        await supervisor.disable();
      }
      if (action !== "restart") {
        const message = action === "disable" ? "Server shut down successfully; startup disabled."
          : existing ? "Server shut down successfully." : "Server is already stopped.";
        return { message };
      }
    } else if (existing) {
      existing.client.close();
      return { hello: existing.hello, alreadyRunning: true };
    }
    if (action !== "enable") {
      await requireNoClaim();
      if (supervisor) {
        progress?.(`Launching server via ${supervisor.config.platform === "linux" ? "user systemd" : "launchd"}`);
        await supervisor.configurePort(explicitPort ? port : undefined);
        await startSupervised(() => supervisor!.start());
      }
      else {
        progress?.("Launching detached server process");
        const log = await privateLog();
        try {
          startupLogOffset = (await log.stat()).size;
          const child = spawn(process.execPath, [join(options.appRoot, "server/dist/cli.js"), "run", "--root", root, "--app-root", options.appRoot, ...extraArgs],
            { detached: true, cwd: options.appRoot, stdio: ["ignore", log.fd, log.fd], env: { ...process.env, PI_BINARY: binary! } });
          child.once("exit", (code, signal) => { startupExit = `code ${code}, signal ${signal}`; });
          await new Promise<void>((done, fail) => { child.once("spawn", done); child.once("error", fail); });
          child.unref();
        } finally { await log.close(); }
      }
    }
    progress?.(action === "enable" && existing ? "Confirming running server and startup registration"
      : "Waiting for server readiness: Pi/resource fingerprint checks, catalog ownership and listeners");
    for (let n = 0; n < 600; n++) {
      if (startupExit) throw await startupError(`Service exited during startup (${startupExit}).`);
      const view = await connect(true);
      if (view) {
        view.client.close(); await assertManagementOwner(view.hello);
        if (view.hello.stopping) throw new Error("Discovered service is stopping; no replacement started");
        if (expectedEpoch && view.hello.serviceEpoch === expectedEpoch) throw new Error("Old service instance is still running");
        return { hello: view.hello, alreadyRunning: action === "enable" && !!existing,
          startup: action === "enable" ? await supervisor!.status() : undefined };
      }
      if (supervisor && n % 5 === 0) {
        const failure = await supervisor.startupFailure();
        if (failure) throw await startupError(failure, failure);
      }
      await delay(100);
    }
    throw new Error(`Service did not become ready within the readiness wait.\nInspect: ${supervisor?.logLocation() ?? join(root, "service.log")}`);
  } finally { await unlock(); }
}
