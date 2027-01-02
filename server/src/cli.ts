import { lstat, realpath } from "node:fs/promises";
import { manageService, ServiceRecoveryRequired, type ManagementAction } from "./service-management.js";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ownerLease, unreconciledEpochs } from "../../pi/scripts/managed-process.mjs";
import { resolve, join, isAbsolute, basename, dirname } from "node:path";
import { listenerPort } from "./remote-transport.js";
import { randomUUID } from "node:crypto";
import { catalogOwnerEpochs } from "./catalog-storage.js";
import { object } from "./pi-records.js";
import { hubOf, validateRegistry } from "./network.js";
import { LocalClient } from "./local-client.js";
import { runService } from "./local-service.js";
import { applicationRoot, defaultRoot, recoverySteps, requireNode, serverCommand, serviceBuild, serviceInstallation, startCommand } from "./service-paths.js";
import { ServiceSupervisor } from "./service-supervisor.js";
import { LiveProcessesBlockRecovery, reconcileService } from "./service-recovery.js";

process.umask(0o077);

function terminalText(text: string, style: string, stream: NodeJS.WriteStream): string {
  return stream.isTTY && process.env.TERM !== "dumb" && !process.env.NO_COLOR
    ? `\x1b[${style}m${text}\x1b[0m` : text;
}

function row(label: string, value: string, style?: string): void {
  console.log(`  ${terminalText(label.padEnd(12), "2", process.stdout)} ${style ? terminalText(value, style, process.stdout) : value}`);
}

/** A live server holds its lease even when it doesn't answer. */
function serverProcessRunning(root: string): boolean {
  try { ownerLease(root).close(); return false; }
  catch { return true; }
}

/** Terminal-only progress: redirected launcher startup and machine output stay quiet. */
function lifecycleProgress(): { step: (message: string) => void; finish: () => void } {
  const enabled = !!process.stdout.isTTY && !!process.stderr.isTTY;
  let current = "";
  let timer: NodeJS.Timeout | undefined;
  return {
    step(message) {
      if (!enabled || message === current) return;
      clearInterval(timer);
      current = message;
      const started = performance.now();
      console.error(`  ${message}...`);
      timer = setInterval(() => console.error(`  Still waiting (${((performance.now() - started) / 1000).toFixed(0)}s)...`), 5000);
      timer.unref();
    },
    finish() { clearInterval(timer); },
  };
}

function displayVersion(hello: Record<string, unknown>): string {
  const version = typeof hello.appRoot === "string" && basename(dirname(hello.appRoot)) === "versions"
    ? basename(hello.appRoot) : String(hello.buildId ?? "Unknown");
  return version.replace(/-(?:full|server-only)-[a-zA-Z0-9]{6}$/, "").replace(/\b[a-f0-9]{40,64}\b/g, (hash) => hash.slice(0, 12));
}

function reportStartup(startup: Record<string, unknown>): void {
  const manager = startup.supervisor === "launchd" ? "launchd" : startup.supervisor === "user-systemd" ? "user systemd" : undefined;
  const description = startup.enabled ? `Enabled (at login${manager ? ` via ${manager}` : ""})`
    : startup.registered ? `Disabled (${startup.definitionPresent ? "registration retained" : "startup file missing"})` : "Disabled";
  row("Startup", description, startup.enabled ? "32" : "33");
}

// The IPC transport is always local. The running owner's URLs describe its
// network listener, including on builds that predate TLS pairing.
function listenerScheme(network: Record<string, unknown>): "http" | "https" | undefined {
  const urls = Array.isArray(network.urls) ? network.urls : [];
  const http = urls.some((url) => typeof url === "string" && url.startsWith("http://"));
  const https = urls.some((url) => typeof url === "string" && url.startsWith("https://"));
  if (http !== https) return http ? "http" : "https";
}

function reportStatus(status: Record<string, unknown>, root: string): void {
  console.log(terminalText("ubipi", "1", process.stdout));
  row("Server", status.running ? status.stopping ? "Stopping" : "Running" : status.processRunning ? "Not responding" : status.recoveryRequired ? "Stopped unexpectedly" : "Stopped",
    status.running && !status.stopping ? "32" : "33");
  reportStartup(object(status.startup) ? status.startup : { enabled: false });
  row("Version", displayVersion(status.running ? status : { buildId: status.selectedBuildId }));
  if (status.running && object(status.state) && Array.isArray(status.state.threads)) {
    const threads = status.state.threads.filter(object);
    const live = threads.filter((thread) => object(thread.live));
    row("Threads", `${live.length} loaded, ${threads.length - live.length} saved`);
    const activity = new Map<string, number>();
    for (const thread of live) {
      const label = String((thread.live as Record<string, unknown>).status ?? "Unknown");
      activity.set(label, (activity.get(label) ?? 0) + 1);
    }
    if (activity.size) row("Activity", [...activity].map(([label, count]) => `${count} ${label.toLowerCase()}`).join(", "));
  }
  if (status.running && object(status.network)) {
    console.log();
    const scheme = listenerScheme(status.network);
    if (scheme) row("URL", `${scheme}://localhost:${status.network.port}`, "36");
    if (Array.isArray(status.network.urls)) {
      for (const url of status.network.urls) if (typeof url === "string" && !/^https?:\/\/(localhost|127\.[\d.]+):/.test(url)) row("Network", url, "36");
    }
    row("Listening", `${status.network.bind}:${status.network.port}`);
    if (scheme === "https") row("Access", "Hosts of this network and approved browsers; manage in :UbipiHosts", "36");
    else if (scheme === "http") row("Access", "Unauthenticated HTTP; restart to apply the selected build", "33");
    else row("Access", "Running owner did not report a network transport", "33");
  }
  console.log();
  row("Profile", root);
  row("Log", object(status.startup) && typeof status.startup.log === "string" ? status.startup.log : join(root, "service.log"));
  if (object(status.startup) && typeof status.startup.definition === "string") row("Startup file", status.startup.definition);
  if (status.restartRequired) {
    console.log();
    console.log(terminalText("Selected build differs. Run server restart to apply it (active work blocks restart).", "33", process.stdout));
  }
  if (status.processRunning) {
    console.log();
    console.log(terminalText("The server process is running but not answering. It may still be starting or stopping. If this continues, check the log.", "33", process.stdout));
  } else if (status.recoveryRequired) {
    console.log();
    console.log(terminalText(`The last server didn't shut down cleanly. ${recoverySteps(root)}`, "33", process.stdout));
  }
}

async function reportStarted(hello: Record<string, unknown>, alreadyRunning = false, startup?: Record<string, unknown>): Promise<void> {
  if (!object(hello.network) || typeof hello.network.port !== "number") throw new Error("Service did not report a listener port");
  const selectedBuildId = await serviceBuild();
  const scheme = listenerScheme(hello.network);
  const message = startup ? startup.enabled ? "Login startup enabled." : "Startup registration saved; login startup is not enabled."
    : alreadyRunning ? "Server is already running." : "Server started.";
  console.log(terminalText(message, startup && !startup.enabled ? "33" : "32", process.stdout));
  if (startup) row("Server", alreadyRunning ? "Already running (not restarted)" : "Started", "32");
  row("Version", displayVersion(hello));
  if (scheme) row("URL", `${scheme}://localhost:${listenerPort(hello.network.port)}`, "36");
  if (scheme === "http") row("Access", "Unauthenticated HTTP; restart to apply the selected build", "33");
  if (hello.buildId !== selectedBuildId) {
    console.error(terminalText("Warning: running build differs from the selected build. Use server restart to apply it.", "33", process.stderr));
  }
}

async function networkOf(client: LocalClient) {
  const status = await client.request("hub.status", {});
  if (!object(status)) throw new Error("Invalid network status");
  return { registry: validateRegistry(status.registry), waiting: status.mergeWaiting === true };
}

/** The other machine runs the merge. This one only sees its network change. */
async function awaitMerge(client: LocalClient, peer: unknown, known: ReadonlySet<string>, signal: AbortSignal): Promise<void> {
  console.error("Pairing confirmed. Waiting for the other machine to finish the merge. Ctrl-C stops waiting, not the merge.");
  let announced = false;
  for (;;) {
    const { registry, waiting } = await networkOf(client);
    if (registry.members.some(member => member.hostId === peer) && registry.lineage.some(entry => !known.has(entry.mergeId))) {
      const hub = hubOf(registry).alias;
      if (!waiting) { console.log(terminalText(`Networks merged. Hub: ${hub}`, "32", process.stdout)); return; }
      if (!announced) console.error(`Networks merged. Waiting for the first sync with ${hub}, usually under 15 seconds.`);
      announced = true;
    }
    try { await delay(750, undefined, { signal }); }
    catch (error) {
      if (!signal.aborted) throw error;
      console.error("Stopped waiting. The other machine can still finish the merge.");
      return;
    }
  }
}

async function managePeer(action: string, client: LocalClient, endpoint?: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("Pairing requires a local terminal or :UbipiHosts");
  const abort = new AbortController();
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  prompt.on("SIGINT", () => abort.abort());
  prompt.on("close", () => abort.abort());
  let id: string | undefined, paired = false;
  try {
    const receive = action === "receive-pair";
    const before = receive ? await networkOf(client) : undefined;
    let status = await client.request("peer.pair.start", { endpoint, receive });
    if (!object(status) || typeof status.id !== "string") throw new Error("Invalid pairing response");
    id = status.id;
    console.error(receive ? "Waiting for another network to start pairing..." : `Connecting to ${endpoint} for pairing...`);
    let confirmed = false;
    for (;;) {
      if (!object(status) || !Number.isFinite(status.expiresAt)) throw new Error("Invalid pairing response");
      if (status.state === "failed") throw new Error(String(status.message ?? "Pairing failed"));
      if (status.state === "paired") {
        paired = true;
        if (before) await awaitMerge(client, status.hostId, new Set(before.registry.lineage.map(entry => entry.mergeId)), abort.signal);
        else {
          try { await chooseMerge(client, prompt, id, status.preview, abort.signal); }
          finally { await client.request("peer.pair.cancel", { id }).catch(() => undefined); }
        }
        return;
      }
      if (status.state === "compare" && !confirmed) {
        const remaining = Number(status.expiresAt) - Date.now();
        if (remaining <= 0) throw new Error("Pairing expired");
        if (receive) {
          console.error(`Dialer claims to be ${JSON.stringify(status.claimedAlias)} at ${status.claimedEndpoint}.`);
          console.error(`Your network: ${Array.isArray(status.networkNames) ? status.networkNames.join(", ") : ""}`);
          console.error(String(status.consequence));
        } else console.error("Pairing only previews the merge; it does not change either network.");
        console.error(`Verification code: ${status.code}`);
        console.error("Confirm on both machines only if the codes match.");
        const answer = await prompt.question("Does this code match the one on the other side? [y/N]: ", {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(remaining)]),
        });
        if (!/^y(es)?$/i.test(answer.trim())) { console.error("Pairing cancelled."); return; }
        status = await client.request("peer.pair.confirm", { id, code: status.code });
        confirmed = true;
        if (object(status) && status.state === "confirmed") {
          console.error("Confirmed locally. Waiting for the other side...");
        }
      } else {
        await delay(400, undefined, { signal: abort.signal });
        status = await client.request("peer.pair.status", { id });
      }
    }
  } finally {
    prompt.close();
    if (id && !paired) await client.request("peer.pair.cancel", { id }).catch(() => undefined);
  }
}

async function chooseMerge(client: LocalClient, prompt: ReturnType<typeof createInterface>, id: string, preview: unknown, signal: AbortSignal): Promise<void> {
  if (!object(preview) || !object(preview.local) || !object(preview.peer) || !Array.isArray(preview.candidateHubs)) throw new Error("Invalid merge preview");
  console.log(JSON.stringify(preview, null, 2));
  const [local, peer] = preview.candidateHubs;
  if (!object(local) || !object(peer)) throw new Error("Invalid candidate hubs");
  const ask = (q: string) => prompt.question(q, { signal });
  const choice = (await ask(`Which hub should the merged network use?\n1) Keep this network's hub: ${local.alias} (${local.remote})\n2) Follow the other network's hub: ${peer.alias} (${peer.remote})\n[1/2, Enter cancels]: `)).trim();
  if (choice !== "1" && choice !== "2") return;
  const winner = choice === "1" ? local.hostId : peer.hostId;
  const hostRenames: Record<string, string> = Object.create(null), projectRenames: Record<string, string> = Object.create(null);
  for (const [clashes, field, names] of [[preview.hostClashes, "peerHostId", hostRenames], [preview.projectClashes, "peerProjectId", projectRenames]] as const) {
    if (!Array.isArray(clashes)) continue;
    for (const clash of clashes) if (object(clash) && typeof clash[field] === "string" && !Object.hasOwn(names, clash[field])) {
      const name = (await ask(`Rename peer entry ${JSON.stringify(clash.name)} (${clash[field]}): `)).trim();
      if (!name) return;
      names[clash[field]] = name;
    }
  }
  if (await ask("Merge both entire networks? Type yes: ") !== "yes") return;
  const started = await client.request("hub.merge.start", { id, winner, hostRenames, projectRenames,
    localGeneration: preview.local.generation, peerGeneration: preview.peer.generation, confirmed: true });
  if (!object(started)) throw new Error("Invalid merge status");
  console.error(`Merge ${started.mergeId} started. You can inspect it in Hosts if this terminal disconnects.`);
  for (;;) {
    await delay(750, undefined, { signal });
    const state = await client.request("hub.merge.status", { id });
    if (!object(state)) throw new Error("Invalid merge status");
    if (state.state === "installed") { console.log("Networks merged."); return; }
    if (state.state === "failed" || state.state === "idle") throw new Error(String(state.message ?? "Merge not installed; inspect Hosts"));
  }
}

async function manageBrowser(action: string, client: LocalClient, id?: string): Promise<void> {
  if (action === "browsers") {
    console.log(JSON.stringify(await client.request("browser.devices.list")));
    return;
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("Browser pairing and revocation require a local terminal or :UbipiHosts");
  if (action === "revoke-browser" && !id) throw new Error("Use server browsers to find the ID, then pass --device ID");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const cancel = new AbortController();
  prompt.on("SIGINT", () => cancel.abort());
  prompt.on("close", () => cancel.abort());
  const ask = (text: string) => prompt.question(text, { signal: cancel.signal });
  try {
    if (action === "revoke-browser") {
      const devices = await client.request("browser.devices.list");
      const device = Array.isArray(devices) ? devices.find(row => object(row) && row.id === id) : undefined;
      if (!device) throw new Error("Browser device is not enrolled");
      if (await ask(`Revoke ${device.name} at ${device.origin}? Type yes: `) !== "yes") return;
      await client.request("browser.devices.revoke", { id, confirmed: true });
      console.log("Browser access revoked.");
    } else {
      const code = await ask("4-digit browser code (Enter to cancel): ");
      if (!code) return;
      const attempt = await client.request("browser.pair.preview", { code });
      if (!object(attempt) || typeof attempt.origin !== "string" || typeof attempt.approvalId !== "string") throw new Error("Invalid browser pairing response");
      const name = (await ask("Name this device (or Enter to cancel): ")).trim();
      if (!name) return;
      if (await ask(`Give ${name} at ${attempt.origin} owner access to this service? Verify the address in the browser. Type yes: `) !== "yes") return;
      await client.request("browser.pair.approve", { approvalId: attempt.approvalId, name, origin: attempt.origin, confirmed: true });
      console.log("Approved. Return to the browser to finish pairing.");
    }
  } finally { prompt.close(); }
}

async function main(): Promise<void> {
  requireNode();
  const args = process.argv.slice(2);
  const action = args.shift();
  const flags = new Map<string, string>();
  let force = false;
  let json = false;
  let systemd = false;
  while (args.length) {
    const key = args.shift()!;
    if (key === "--force") { force = true; continue; }
    if (key === "--systemd" && action === "run" && !systemd) { systemd = true; continue; }
    if (key === "--json" && action === "status" && !json) { json = true; continue; }
    if (!["--root", "--app-root", "--cwd", "--session", "--id", "--provider", "--model", "--port", "--supervisor-dir", "--path", "--peer", ...(action === "revoke-browser" ? ["--device"] : [])].includes(key) || !args.length || flags.has(key)) throw new Error(`Invalid service argument: ${key}`);
    flags.set(key, args.shift()!);
  }
  const root = resolve(flags.get("--root") ?? defaultRoot());
  const binary = process.env.PI_BINARY;
  const options = { root, binary: binary ?? "", appRoot: await realpath(flags.get("--app-root") ?? applicationRoot()),
    provider: flags.get("--provider") ?? process.env.PI_PROVIDER, model: flags.get("--model") ?? process.env.PI_MODEL };
  const connect = async (allowDisconnect = false): Promise<Awaited<ReturnType<typeof LocalClient.open>> | undefined> => {
    try { return await LocalClient.open(root); }
    catch (error) {
      const code = String((error as NodeJS.ErrnoException).code);
      if (["ENOENT", "ECONNREFUSED"].includes(code) || allowDisconnect && ["service_disconnected", "ECONNRESET", "EPIPE"].includes(code)) return;
      throw error;
    }
  };
  const port = listenerPort(flags.get("--port"));
  if (action === "reconcile") {
    if (force) console.error("Commands from the last server may keep running.");
    await reconcileService({ root, appRoot: options.appRoot, force });
    console.log(`Recovery finished. To start the server, run: ${serverCommand(root, "start")}`); return;
  }
  if (action === "run") {
    await serviceInstallation(options.appRoot);
    if (!binary || !isAbsolute(binary)) throw new Error("Pi >=1.3.0 is required to run a local server. Install Pi and make sure pi is available on PATH.");
    let systemdUnit: string | undefined;
    if (systemd) {
      const supervisor = await ServiceSupervisor.load(root, options.appRoot);
      if (!supervisor) throw new Error("Systemd startup registration is missing");
      systemdUnit = await supervisor.systemdStartupUnit();
      await reconcileService({ root, appRoot: options.appRoot }, systemdUnit);
    }
    await runService({ ...options, port, systemdUnit }); return;
  }
  if (["start", "stop", "restart", "enable", "disable"].includes(action ?? "")) {
    const manage = async (port?: number) => {
      const progress = lifecycleProgress();
      try {
        return await manageService(action as ManagementAction, options, { force,
          port, supervisorDirectory: flags.get("--supervisor-dir"), path: flags.get("--path"),
          progress: progress.step });
      } finally { progress.finish(); }
    };
    let result;
    const requestedPort = flags.has("--port") ? port : undefined;
    try { result = await manage(requestedPort); }
    catch (error) {
      if (!(error instanceof ServiceRecoveryRequired) || !["start", "restart"].includes(action!)
        || !process.stdin.isTTY || !process.stderr.isTTY) throw error;
      // Management has released its lock. Recovery acquires its own locks and
      // rechecks ownership; the retry then performs normal startup checks again.
      const progress = lifecycleProgress();
      progress.step("Checking for commands that are still running");
      try { await reconcileService({ root, appRoot: options.appRoot }); }
      catch (blocked) {
        progress.finish();
        if (!(blocked instanceof LiveProcessesBlockRecovery)) throw blocked;
        console.error(terminalText(error.stopFailure ?? `The last server didn't shut down cleanly. ${blocked.reason}`, "33", process.stderr));
        console.error("If you continue, any commands still running won't be stopped and may keep changing files.");
        const prompt = createInterface({ input: process.stdin, output: process.stderr });
        let answer: string;
        try { answer = await prompt.question("Start the server anyway? [y/N] "); }
        finally { prompt.close(); }
        if (!/^(y|yes)$/i.test(answer.trim())) {
          console.error(`The server is stopped. To start it later, run: ${startCommand(root, requestedPort ?? error.port)}`);
          process.exitCode = 1;
          return;
        }
        await reconcileService({ root, appRoot: options.appRoot, force: true });
      } finally { progress.finish(); }
      result = await manage(requestedPort ?? error.port);
    }
    if (result.hello) await reportStarted(result.hello, result.alreadyRunning, result.startup);
    else if (result.message) console.log(terminalText(result.message, "22;32", process.stdout));
    return;
  }
  if (action === "status") {
    const supervisor = await ServiceSupervisor.load(root, options.appRoot, flags.get("--supervisor-dir"));
    const selectedBuildId = await serviceBuild();
    const view = await connect();
    if (!view) {
      let claimPresent = false;
      try { await lstat(join(root, "owner.lock")); claimPresent = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const recoveryRequired = claimPresent || (await catalogOwnerEpochs(root)).length > 0 || unreconciledEpochs(join(root, "processes.sqlite")).length > 0;
      const status = { running: false, endpoint: join(root, "service.sock"), selectedBuildId, claimPresent, recoveryRequired,
        processRunning: claimPresent && serverProcessRunning(root), startup: supervisor ? await supervisor.status() : { enabled: false } };
      if (json) console.log(JSON.stringify(status)); else reportStatus(status, root);
      return;
    }
    try {
      const status = { ...view.hello, running: true, state: await view.client.request("threads"), selectedBuildId,
        restartRequired: view.hello.buildId !== selectedBuildId, startup: supervisor ? await supervisor.status() : { enabled: false },
        stopNotice: "Normal stop saves idle threads and the next start reopens them; active work refuses unless --force is intentional." };
      if (json) console.log(JSON.stringify(status)); else reportStatus(status, root);
    }
    finally { view.client.close(); }
    return;
  }
  if (action && ["pair", "receive-pair"].includes(action)) {
    const endpoint = flags.get("--peer");
    if (action === "receive-pair" ? endpoint !== undefined : !endpoint) {
      throw new Error(action === "receive-pair" ? "Usage: ubipi server receive-pair" : "Usage: ubipi server pair --peer HOST (default port 8443) or --peer https://HOST:PORT");
    }
    const { client } = await LocalClient.open(root);
    try { await managePeer(action, client, endpoint); } finally { client.close(); }
    return;
  }
  if (action && ["pair-browser", "browsers", "revoke-browser"].includes(action)) {
    const { client, hello } = await LocalClient.open(root);
    try {
      if (action === "pair-browser" && (!Array.isArray(hello.capabilities) || !hello.capabilities.includes("browser.pair"))) {
        throw new Error("Browser pairing unavailable. Enable the WebUI and restart the updated server.");
      }
      await manageBrowser(action, client, flags.get("--device"));
    } finally { client.close(); }
    return;
  }
  if (!["create", "resume", "list"].includes(action ?? "")) throw new Error("Usage: ubipi server {run|start|status|stop|restart|enable|disable|reconcile|list|create|resume|pair|receive-pair|pair-browser|browsers|revoke-browser} [--root PATH] [--port PORT] [--force] [--cwd PATH|--thread ID] [--id COMMAND_ID]");
  const { client, hello } = await LocalClient.open(root);
  try {
    let result: unknown;
    if (action === "create" || action === "resume") result = await client.request("host.command", { id: flags.get("--id") ?? randomUUID(),
      serviceEpoch: hello.serviceEpoch, operation: `host.${action}`, payload: action === "create" ? { cwd: resolve(flags.get("--cwd") ?? process.cwd()) } : { threadId: flags.get("--session") } });
    else {
      result = await client.request("threads");
    }
    console.log(JSON.stringify(result));
  } finally { client.close(); }
}
void main().catch((error) => {
  // Management refusals are expected outcomes; stacks are for the owner or debugging.
  console.error(process.argv[2] === "run" || process.env.UBIPI_DEBUG === "1" || !(error instanceof Error)
    ? error : `Error: ${error.message}`);
  // A failed owner cleanup must terminate, not leave a fenced-but-listening
  // process alive. Claims/SQLite remain; supervisors observe owner death.
  if (process.argv[2] === "run") process.exit(1);
  process.exitCode = 1;
});
