import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { readHostRegistry, type RegisteredHost } from "../../pi/extensions/shared/read-host-registry.mjs";
import { privateDirectory, type Channel } from "./catalog-storage.js";
import { LocalClient } from "./local-client.js";
import { object } from "./pi-records.js";
import { defaultRoot } from "./service-paths.js";
import { keyPath, updateChannel, updateKey } from "./update-channel.js";

const channel: Channel = process.env.PI_CONSOLE_CHANNEL === "dev" ? "dev" : "stable";
const root = defaultRoot(channel);
const command = channel === "dev" ? "pi-console-dev update" : "pi-console update";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

async function ask(prompt: string) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await terminal.question(prompt)).trim(); }
  finally { terminal.close(); }
}

async function pair() {
  await privateDirectory(root);
  try {
    const key = await updateKey(root);
    console.log(`Share only with trusted ${channel} hosts: ${key.toString("hex")}`);
    return;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const input = await ask("Paste the other machine's update key, or press Enter to generate one: ");
  const key = input || randomBytes(32).toString("hex");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid update key");
  await writeFile(keyPath(root), JSON.stringify(key), { flag: "wx", mode: 0o600 });
  if (!input) console.log(`Run ${command} pair on each trusted host and enter: ${key}`);
  console.log(`Remote ${channel} updates enabled. To revoke access remove ${keyPath(root)}.`);
}

async function connect(host: RegisteredHost, key?: Buffer) {
  const { client, hello } = host.remote ? await LocalClient.openRemote(host.remote, channel) : await LocalClient.open(host.root ?? root, channel);
  const { hostId, serviceEpoch, connectionId, capabilities } = hello;
  if (typeof hostId !== "string" || typeof serviceEpoch !== "string" || typeof connectionId !== "string"
    || !Array.isArray(capabilities) || !capabilities.includes("service.update")) {
    client.close(); throw new Error("Reinstall and restart this server manually to enable updates");
  }
  if (host.hostId && host.hostId !== hostId) {
    client.close(); throw new Error("Host identity changed. Confirm the replacement in :PiHosts first.");
  }
  return { client, hostId, serviceEpoch,
    async request(phase: string, id = randomUUID()) {
      const wire = updateChannel(host.remote ? key : undefined, channel, hostId, serviceEpoch, connectionId, id);
      const response = await client.request("service.update", wire.encode("request", { phase }), id);
      return wire.decode("reply", response);
    } };
}

type Peer = Awaited<ReturnType<typeof connect>>;
async function restart(host: RegisteredHost, peer: Peer, selected: string, key?: Buffer) {
  const id = randomUUID();
  try { await peer.request("restart", id); }
  catch (error) {
    // The departing server may have handed off the restart before disconnecting.
    if (!["service_disconnected", "websocket_closed", "ECONNRESET"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  peer.client.close();
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await delay(1000);
    let next: Peer;
    try { next = await connect({ ...host, hostId: peer.hostId }, key); }
    catch (error) {
      if (["ECONNREFUSED", "ENOENT", "ECONNRESET", "service_disconnected", "websocket_closed"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    try {
      const { restart, buildId } = await next.request("status");
      if (!object(restart) || restart.id !== id || restart.serviceEpoch !== peer.serviceEpoch) throw new Error("Restart outcome unknown");
      if (restart.status === "accepted") continue;
      if (restart.status === "failed" && object(restart.error)) throw new Error(String(restart.error.message));
      if (restart.status !== "completed" || next.serviceEpoch === peer.serviceEpoch || !object(restart.result)
        || restart.result.serviceEpoch !== next.serviceEpoch || restart.result.buildId !== selected || buildId !== selected) {
        throw new Error("Running server does not match the installed build");
      }
      return;
    } finally { next.client.close(); }
  }
  throw new Error("Restart unconfirmed. Inspect Last server restart in :PiHosts.");
}

async function update() {
  const hosts = readHostRegistry(channel, true);
  for (const host of hosts) if (!host.enabled) console.log(`${host.alias}: disabled, excluded`);
  const targets = hosts.filter(h => h.enabled).sort((a, b) => Number(!!b.remote) - Number(!!a.remote));
  if (!targets.length) throw new Error("No enabled hosts");
  const key = targets.some(h => h.remote) ? await updateKey(root).catch(() => {
    throw new Error(`Run ${command} pair on each machine to enable remote updates.`);
  }) : undefined;
  const peers = new Map<RegisteredHost, Peer>();
  const selected = new Map<RegisteredHost, string>();
  async function all(action: (host: RegisteredHost) => Promise<void>) {
    const results = await Promise.allSettled(targets.map(action));
    results.forEach((result, i) => {
      if (result.status === "rejected") console.error(`${targets[i].alias}: ${message(result.reason)}`);
    });
    if (results.some(result => result.status === "rejected")) throw new Error("Update stopped. No restarts requested. Fix the problem and retry.");
  }
  try {
    console.log(`Checking ${channel} hosts...`);
    const revisions = new Set<string>();
    await all(async host => {
      const peer = await connect(host, key);
      peers.set(host, peer);
      const { commit, tag, installed, running } = await peer.request("check");
      if (typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit) || typeof tag !== "string") throw new Error("Invalid update target");
      revisions.add(`${tag}:${commit}`);
      console.log(`${host.alias}: running ${running}  installed ${installed}  target ${tag || commit.slice(0, 10)}`);
    });
    if (new Set([...peers.values()].map(p => p.hostId)).size !== targets.length) throw new Error("Duplicate service in :PiHosts");
    if (revisions.size !== 1) throw new Error("Hosts resolved different commits. Check their upstream branches and retry.");
    console.log("Restart saves and stops idle sessions. Active work is never forced.");
    if (!/^y(es)?$/i.test(await ask("Install and restart all listed enabled hosts? [y/N] "))) {
      console.log("Cancelled."); process.exitCode = 2; return;
    }
    await all(async host => {
      console.log(`${host.alias}: installing...`);
      const { selected: build } = await peers.get(host)!.request("install");
      if (typeof build !== "string") throw new Error("Missing installed build ID");
      selected.set(host, build);
      console.log(`${host.alias}: installed`);
    });
    await all(async host => {
      const ready = await peers.get(host)!.request("ready");
      if (ready.selected !== selected.get(host)) throw new Error("Installed build changed");
    });
    for (const host of targets) {
      console.log(`${host.alias}: restarting...`);
      try { await restart(host, peers.get(host)!, selected.get(host)!, key); }
      catch (error) { throw new Error(`${host.alias}: ${message(error)}. Some hosts may have restarted. Inspect and retry.`); }
      console.log(`${host.alias}: restarted and verified`);
    }
  } finally { for (const { client } of peers.values()) client.close(); }
}

try {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Updates require an interactive terminal");
  if (process.argv.length === 2) await update();
  else if (process.argv.length === 3 && process.argv[2] === "pair") await pair();
  else throw new Error(`Usage: ${command} [pair]`);
} catch (error) { console.error(message(error)); process.exitCode = 1; }
