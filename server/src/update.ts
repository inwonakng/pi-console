import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { hostname } from "node:os";
import { memberOf, otherHosts, readNetwork } from "./network.js";
import { LocalClient } from "./local-client.js";
import { object } from "./pi-records.js";
import { defaultRoot, snapshotCommit } from "./service-paths.js";

/** This machine has no `remote`. */
type UpdateHost = { alias: string; enabled: boolean; hostId?: string; remote?: string };

const frontend = process.argv[2] === "--frontend";
const restartOnly = frontend && process.argv[3] === "--restart";
const yes = process.argv[2] === "-y" || process.argv[2] === "--yes";
function progress(message: string) {
  console.log(frontend ? JSON.stringify({ type: "progress", message }) : message);
}
function reportError(message: string) {
  if (frontend) console.log(JSON.stringify({ type: "error", message }));
  else console.error(message);
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

function open(host: UpdateHost) {
  return host.remote ? LocalClient.openRemote(defaultRoot(), host.hostId!) : LocalClient.open(defaultRoot());
}

function updatePeer(host: UpdateHost, { client, hello }: Awaited<ReturnType<typeof open>>) {
  const { hostId, serviceEpoch, capabilities } = hello;
  if (typeof hostId !== "string" || typeof serviceEpoch !== "string" || host.hostId && host.hostId !== hostId) {
    client.close(); throw new Error("Server identity changed. Check :UbipiHosts first.");
  }
  if (!Array.isArray(capabilities) || !capabilities.includes(restartOnly ? "service.restart" : "service.install")) {
    client.close(); throw new Error(`Reinstall and restart this server manually to enable ${restartOnly ? "restarts" : "updates"}.`);
  }
  const identity = { hostId, serviceEpoch };
  return { client, identity, buildId: hello.buildId, commit: snapshotCommit(hello.appRoot),
    async install(action: "check" | "install" | "replace-local" | "ready") {
      const result = await client.request("service.install", { ...identity, action, confirmed: action === "install" || action === "replace-local" });
      if (!object(result)) throw new Error("Invalid update response");
      return result;
    } };
}

type Peer = ReturnType<typeof updatePeer>;
/** Without an expected build, accept the installed build that the restart selected. */
async function restart(host: UpdateHost, peer: Peer, expected?: string) {
  const id = randomUUID();
  const { hostId, serviceEpoch } = peer.identity;
  const disconnected = (error: unknown) => ["service_disconnected", "websocket_closed", "ECONNRESET", "ENOENT", "ECONNREFUSED", "EPIPE"]
    .includes((error as NodeJS.ErrnoException).code ?? "");
  try { await peer.client.request("service.restart", { id, hostId, serviceEpoch, confirmed: true, force: false }); }
  catch (error) { if (!disconnected(error)) throw error; }
  peer.client.close();
  // A lost acknowledgement is not permission to send another restart.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await delay(1000);
    let next: Peer | undefined;
    try {
      next = updatePeer({ ...host, hostId }, await open(host));
      const receipt = await next.client.request("service.restart.status", { id, serviceEpoch });
      if (!object(receipt) || receipt.id !== id || receipt.serviceEpoch !== serviceEpoch) throw new Error("Unknown restart outcome");
      if (receipt.status === "accepted") continue;
      if (receipt.status === "failed" && object(receipt.error)) throw new Error(String(receipt.error.message));
      if (receipt.status !== "completed" || !object(receipt.result) || next.identity.serviceEpoch === serviceEpoch
        || receipt.result.serviceEpoch !== next.identity.serviceEpoch || receipt.result.buildId !== next.buildId
        || expected !== undefined && next.buildId !== expected) {
        throw new Error("Running server does not match the selected build");
      }
      return;
    } catch (error) { if (!disconnected(error)) throw error; }
    finally { next?.client.close(); }
  }
  throw new Error("Restart unconfirmed. Inspect Last server restart in :UbipiHosts.");
}

async function confirm(prompt: string, warning: string): Promise<boolean> {
  if (frontend) console.log(JSON.stringify({ type: "confirm", prompt, warning }));
  else console.log(warning);
  if (yes) return true;
  const terminal = createInterface({ input: process.stdin, output: frontend ? undefined : process.stdout });
  const cancel = new AbortController();
  terminal.once("close", () => cancel.abort());
  try {
    const answer = await terminal.question(frontend ? "" : `${prompt} [y/N] `, { signal: cancel.signal });
    if (/^y(es)?$/i.test(answer.trim())) return true;
    progress("Cancelled.");
    return false;
  } finally { terminal.close(); }
}

async function update() {
  const network = readNetwork(defaultRoot());
  const hosts: UpdateHost[] = [{ alias: network && memberOf(network.registry, network.hostId)?.alias || hostname(), enabled: true, hostId: network?.hostId },
    ...network ? otherHosts(network) : []];
  for (const host of hosts) if (!host.enabled) progress(`${host.alias}: disabled, excluded`);
  const enabled = hosts.filter(host => host.enabled).sort((a, b) => Number(!!b.remote) - Number(!!a.remote));
  if (!enabled.length) throw new Error("No enabled hosts");
  const current = new Set<UpdateHost>();
  const peers = new Map<UpdateHost, Peer>();
  const builds = new Map<UpdateHost, string>();
  async function all(targets: UpdateHost[], action: (host: UpdateHost) => Promise<void>,
    failure = "No restarts requested. Fix the problem and retry.") {
    let failed = false;
    await Promise.all(targets.map(async host => {
      try { await action(host); }
      catch (error) { failed = true; reportError(`${host.alias}: ${message(error)}`); }
    }));
    if (failed) throw new Error(failure);
  }
  const restartAll = (targets: UpdateHost[]) => all(targets, async host => {
    progress(`${host.alias}: restarting...`);
    await restart(host, peers.get(host)!, builds.get(host));
    progress(`${host.alias}: restarted and verified`);
  }, "Some hosts may have restarted. Inspect and retry.");
  try {
    progress("Checking hosts...");
    const revisions = new Map<UpdateHost, { commit: string; tag: string; replacesLocal: boolean }>();
    await all(enabled, async host => {
      const connection = await open(host).catch(error => {
        progress(`${host.alias}: skipped, not connected (${message(error)})`);
      });
      if (!connection) return;
      const peer = updatePeer(host, connection);
      peers.set(host, peer);
      if (restartOnly) return;
      const { commit, tag, installed, running, upToDate, replacesLocal } = await peer.install("check");
      if (typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit) || typeof tag !== "string"
        || tag !== "" && !/^v\d+(\.\d+)+$/.test(tag)) throw new Error("Invalid update target");
      if (!tag && typeof replacesLocal !== "boolean") {
        throw new Error("This server still updates a checkout. Reinstall with --dev and restart it first.");
      }
      revisions.set(host, { commit, tag, replacesLocal: replacesLocal === true });
      // Older installers mark dirty snapshots with a trailing '*'. Never
      // decide to skip based on an abbreviated commit alone.
      if (upToDate === true || (upToDate === undefined && peer.commit === commit && running === commit.slice(0, 10))) {
        current.add(host);
        progress(`${host.alias}: already current (${commit.slice(0, 10)})`);
      } else progress(message(`${host.alias}: running ${running}, installed ${installed}, target ${commit.slice(0, 10)}`));
    });
    const connected = enabled.filter(host => peers.has(host));
    if (!connected.length) { progress(`No connected hosts to ${restartOnly ? "restart" : "update"}.`); return; }
    if (new Set([...peers.values()].map(p => p.identity.hostId)).size !== connected.length) throw new Error("Duplicate server in :UbipiHosts");
    const idle = "Idle threads will be saved and reopened. Active work won't be interrupted.";
    if (restartOnly) {
      if (!await confirm(`Restart the servers on ${connected.map(host => host.alias).join(", ")}?`, idle)) return;
      await restartAll(connected);
      progress("Restart finished.");
      return;
    }
    // Stable hosts follow the latest release and dev hosts follow main.
    const [releases, commits] = [true, false].map(stable => new Set([...revisions.values()].filter(({ tag }) => !!tag === stable).map(({ commit }) => commit)));
    if (releases.size > 1 || commits.size > 1) throw new Error("Hosts resolved different revisions. Check for updates again.");
    const targets = connected.filter(host => !current.has(host));
    if (!targets.length) { progress("All connected hosts are up to date."); return; }
    const localBuilds = targets.filter(host => revisions.get(host)!.replacesLocal);
    const warning = (localBuilds.length
      ? `This will replace the local build on: ${localBuilds.map(host => host.alias).join(", ")}. Source checkouts stay unchanged.\n`
      : "") + idle;
    const names = targets.map(host => {
      const { commit, tag } = revisions.get(host)!;
      return `${host.alias} to ${tag || `main (${commit.slice(0, 10)})`}`;
    }).join(", ");
    if (!await confirm(`Update and restart ${names}?`, warning)) return;
    await all(targets, async host => {
      progress(`${host.alias}: installing...`);
      const { buildId } = await peers.get(host)!.install(revisions.get(host)!.replacesLocal ? "replace-local" : "install");
      if (typeof buildId !== "string") throw new Error("Missing installed build ID");
      builds.set(host, buildId);
      progress(`${host.alias}: installed`);
    });
    await all(connected, async host => {
      if (current.has(host)) {
        await peers.get(host)!.client.request("health");
        return;
      }
      const ready = await peers.get(host)!.install("ready");
      if (ready.buildId !== builds.get(host)) throw new Error("Selected build changed");
    });
    await restartAll(targets);
    if (frontend) {
      const localHost = connected.find(host => !host.remote);
      if (localHost) console.log(JSON.stringify({ type: "updated", commit: revisions.get(localHost)!.commit }));
    } else console.log("Open installed frontends restart themselves when their host is ready.");
  } finally { for (const peer of peers.values()) peer.client.close(); }
}

try {
  if (!frontend && !yes && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("Updates require an interactive terminal, or -y to skip confirmation");
  await update();
} catch (error) { reportError(message(error)); process.exitCode = 1; }
