import { userInfo } from "node:os";
import { WebSocket, type RawData } from "ws";
import { managedSpawn, managedResult, stopManaged } from "../../pi/scripts/managed-process.mjs";
import { peerEndpoint, readHostRegistry } from "../../pi/extensions/shared/read-host-registry.mjs";
import {
  REMOTE_BASH_CANCEL, REMOTE_BASH_REQUEST, REMOTE_BASH_MAX_OUTPUT, REMOTE_BASH_MAX_LINES,
  remoteBashCommand, remoteBashHost, remoteBashResult, type RemoteBashResult,
} from "../../pi/extensions/shared/remote-bash-wire.mjs";
import { outboundPeer, peerConnection } from "./peer-trust.js";
import { object, type PiEvent } from "./pi-records.js";
import type { Channel } from "./session-catalog.js";

export const PEER_BASH_PATH = "/v1/peer/bash";
export const PEER_BASH_FRAME = 6 * REMOTE_BASH_MAX_OUTPUT + 1024;
const VERSION = 1;
const PREPARE_MS = 10000;
const CLEANUP_MS = 15000;
const TRUST_MS = 750;
const UUID = /^[a-f0-9-]{36}$/;

const aliasEndpoint = (channel: Channel, alias: string): string => {
  const matches = readHostRegistry(channel, true).filter(entry => entry.alias === alias);
  if (matches.length !== 1) throw new Error(matches.length ? "Ambiguous host alias" : "Unknown host alias");
  const entry = matches[0]!;
  if (!entry.enabled || !entry.remote) throw new Error("Host alias is disabled or is not a remote peer");
  return peerEndpoint(entry.remote);
};

function frame(data: RawData, binary: boolean): Record<string, unknown> {
  if (binary || !Buffer.isBuffer(data) || data.length > PEER_BASH_FRAME) throw new Error("Invalid remote Bash frame");
  const value: unknown = JSON.parse(data.toString("utf8"));
  if (!object(value)) throw new Error("Invalid remote Bash frame");
  return value;
}

function receive(ws: WebSocket, signal: AbortSignal, ms: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", message).off("close", closed).off("error", closed);
      signal.removeEventListener("abort", closed);
    };
    const closed = () => { cleanup(); reject(new Error("Remote Bash transport closed or was cancelled")); };
    const message = (data: RawData, binary: boolean) => {
      cleanup();
      try { resolve(frame(data, binary)); } catch (error) { reject(error); }
    };
    const timer = setTimeout(closed, ms);
    ws.once("message", message).once("close", closed).once("error", closed);
    signal.addEventListener("abort", closed, { once: true });
    if (signal.aborted || ws.readyState >= WebSocket.CLOSING) closed();
  });
}

type SourceOptions = { root: string; channel: Channel; check: (runtimeId: string) => void };
type Flight = { id: string; runtimeId: string; host: string; abort: AbortController; ws?: WebSocket; sending: boolean; admit?: () => void; dispose?: () => void };

/** Pi's private extension UI pipe is consumed here before public interaction projection. */
export class PeerBashSource {
  private flight?: Flight;
  constructor(private readonly options?: SourceOptions) {}

  close(): void {
    const flight = this.flight;
    this.flight = undefined;
    flight?.abort.abort();
    flight?.dispose?.();
    flight?.ws?.terminate();
  }

  event(event: PiEvent, reply: (value?: string) => void): boolean {
    if (event.type !== "extension_ui_request") return false;
    if (event.method === "setStatus" && event.statusKey === REMOTE_BASH_CANCEL) {
      try {
        const value: unknown = JSON.parse(event.statusText ?? "");
        if (object(value) && this.flight && value.id === this.flight.id && value.runtimeId === this.flight.runtimeId) this.close();
      } catch { /* A malformed cancellation cannot affect a live invocation. */ }
      return true;
    }
    if (event.method !== "input" || typeof event.title !== "string" || !event.title.startsWith(REMOTE_BASH_REQUEST)) return false;
    void this.request(event.title.slice(REMOTE_BASH_REQUEST.length)).then(
      result => reply(JSON.stringify({ result })),
      error => reply(JSON.stringify({ error: error instanceof Error ? error.message : "Remote Bash failed" })),
    );
    return true;
  }

  private async request(text: string): Promise<true | RemoteBashResult> {
    const options = this.options;
    if (!options) throw new Error("Remote Bash is unavailable in this runtime");
    if (Buffer.byteLength(text) > 112 * 1024) throw new Error("Invalid remote Bash request");
    const value: unknown = JSON.parse(text);
    if (!object(value) || typeof value.runtimeId !== "string" || !UUID.test(value.runtimeId) || typeof value.id !== "string" || !UUID.test(value.id)) {
      throw new Error("Invalid remote Bash request");
    }
    const { stage, id, runtimeId } = value;
    options.check(runtimeId);
    if (stage === "prepare" && Object.keys(value).length === 4 && remoteBashHost(value.host)) {
      if (this.flight) throw new Error("Another remote Bash invocation is pending");
      const flight: Flight = { id, runtimeId, host: value.host, abort: new AbortController(), sending: false };
      this.flight = flight;
      try { await this.prepare(flight, options); return true; }
      catch (error) { if (this.flight === flight) this.close(); throw error; }
    }
    const flight = this.flight;
    if (stage !== "run" || Object.keys(value).length !== 5 || !flight?.ws || !flight.admit || flight.sending || flight.id !== id || flight.runtimeId !== runtimeId
      || !remoteBashCommand(value.command, value.timeout)) throw new Error("Invalid or expired remote Bash request");
    try {
      const ws = flight.ws;
      const timeout = Number(value.timeout);
      const request = JSON.stringify({ command: value.command, timeout });
      flight.admit();
      if (flight.abort.signal.aborted || ws.readyState !== WebSocket.OPEN) throw new Error("Remote Bash peer disconnected before dispatch");
      const response = receive(ws, flight.abort.signal, timeout * 1000 + CLEANUP_MS);
      flight.sending = true;
      try { ws.send(request); }
      catch { ws.terminate(); }
      let result: Record<string, unknown>;
      try { result = await response; }
      catch { throw new Error("Remote Bash outcome is unknown after disconnect, cancellation or deadline; do not retry automatically"); }
      if (Object.keys(result).length === 1 && typeof result.error === "string" && result.error.length <= 256) throw new Error(result.error);
      if (!remoteBashResult(result)) throw new Error("Invalid remote Bash result; execution outcome is unknown; do not retry automatically");
      return result;
    } finally { if (this.flight === flight) this.close(); }
  }

  private async prepare(flight: Flight, { root, channel, check }: SourceOptions): Promise<void> {
    const endpoint = aliasEndpoint(channel, flight.host);
    const { identity, peer, current } = outboundPeer(root, channel, endpoint);
    const url = new URL(PEER_BASH_PATH, endpoint); url.protocol = "wss:";
    const ws = new WebSocket(url, { handshakeTimeout: PREPARE_MS, followRedirects: false,
      perMessageDeflate: false, maxPayload: PEER_BASH_FRAME, createConnection: peerConnection(endpoint, identity, fingerprint => {
        if (fingerprint !== peer.fingerprint || !current()) throw new Error("Remote Bash peer trust is no longer valid");
      }) });
    ws.on("error", () => { /* receive() handles transport errors while waiting for an answer. */ });
    flight.ws = ws;
    const admission = () => {
      check(flight.runtimeId);
      if (!current() || aliasEndpoint(channel, flight.host) !== endpoint) throw new Error("Remote Bash peer authorization changed");
    };
    const tick = setInterval(() => {
      try { admission(); }
      catch { if (this.flight === flight) this.close(); }
    }, TRUST_MS);
    tick.unref();
    const deadline = setTimeout(() => { if (this.flight === flight && !flight.sending) this.close(); }, PREPARE_MS + 1000);
    flight.dispose = () => { clearInterval(tick); clearTimeout(deadline); };
    let hello: Record<string, unknown>;
    try { hello = await receive(ws, flight.abort.signal, PREPARE_MS); }
    catch { throw new Error("Remote Bash peer is offline or refused the connection; check pairing and the destination's incoming Bash permission"); }
    if (hello.version !== VERSION || hello.channel !== channel || hello.hostId !== peer.hostId || Object.keys(hello).length !== 3) {
      throw new Error("Incompatible remote Bash peer identity, channel or protocol");
    }
    admission();
    flight.admit = admission;
  }
}

/** This WebSocket is one foreground call. Closing it owns cancellation. */
export function acceptPeerBash(ws: WebSocket, channel: Channel, hostId: string, allowed: () => boolean,
  run: (command: string, timeout: number, signal: AbortSignal) => Promise<RemoteBashResult>, closed: () => void): void {
  const abort = new AbortController();
  let task: Promise<void> | undefined;
  let awaitingPong = false;
  const stop = () => { abort.abort(); ws.terminate(); };
  const deadline = setTimeout(stop, PREPARE_MS);
  const check = setInterval(() => { if (!allowed()) stop(); }, TRUST_MS);
  // Detect blackholed links while a long command is running.
  const heartbeat = setInterval(() => {
    if (awaitingPong || ws.readyState !== WebSocket.OPEN) { stop(); return; }
    awaitingPong = true;
    ws.ping(undefined, false, error => { if (error) stop(); });
  }, 5000);
  const send = (value: object) => ws.send(JSON.stringify(value), error => { if (error) stop(); });
  ws.on("pong", () => { awaitingPong = false; });
  ws.on("error", stop);
  ws.once("close", () => {
    abort.abort(); clearTimeout(deadline); clearInterval(check); clearInterval(heartbeat);
    if (task) void task.finally(closed); else closed();
  });
  ws.on("message", (data, binary) => {
    if (task || abort.signal.aborted || !allowed()) { stop(); return; }
    let input: Record<string, unknown>;
    try { input = frame(data, binary); }
    catch { stop(); return; }
    if (Object.keys(input).length !== 2 || !remoteBashCommand(input.command, input.timeout)) { stop(); return; }
    clearTimeout(deadline);
    task = run(input.command as string, input.timeout as number, abort.signal).then(
      result => { if (!abort.signal.aborted && allowed()) send(result); else stop(); },
      error => { if (!abort.signal.aborted && allowed()) send({ error: error instanceof Error ? error.message : "Remote Bash failed" }); else stop(); },
    ).catch(stop);
    // The source closes after receiving the only result. Bound even a silent peer that leaves the socket open.
    void task.then(() => { if (!abort.signal.aborted) ws.close(1000); });
  });
  if (allowed()) send({ version: VERSION, channel, hostId }); else stop();
}

/** Run in the service account's OS home, with no inherited application secrets or ambient shell startup file. */
export async function executePeerBash(command: string, timeout: number, signal: AbortSignal, environment: NodeJS.ProcessEnv): Promise<RemoteBashResult> {
  const user = userInfo();
  signal.throwIfAborted();
  const start = performance.now();
  const { PATH, LANG } = environment;
  const child = managedSpawn("/bin/bash", ["--noprofile", "--norc", "-c", command], {
    cwd: user.homedir, env: environment, workloadEnv: { HOME: user.homedir, PATH, LANG, USER: user.username, LOGNAME: user.username, SHELL: "/bin/bash" },
    label: "peer-bash", stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => undefined);
  child.stdin.end();
  const output: Buffer[] = [];
  let bytes = 0, lines = 0, truncated = false, timedOut = false;
  const collect = (chunk: Buffer) => {
    if (truncated) return;
    let end = lines >= REMOTE_BASH_MAX_LINES ? 0 : Math.min(chunk.length, REMOTE_BASH_MAX_OUTPUT - bytes);
    for (let i = 0; i < end; i++) {
      if (chunk[i] === 10 && ++lines === REMOTE_BASH_MAX_LINES) { end = i + 1; break; }
    }
    truncated = end < chunk.length;
    if (end) { output.push(Buffer.from(chunk.subarray(0, end))); bytes += end; }
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const stop = () => { stopManaged(child); };
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeout * 1000);
  let drainTimer: NodeJS.Timeout | undefined;
  let pipesUnclosed = false;
  try {
    const exitAt = await new Promise<number>(resolve => {
      let ended: number | undefined;
      child.on("error", () => { /* managedResult supplies the authoritative terminal record. */ });
      child.once("exit", () => {
        const exitAt = performance.now();
        ended = exitAt;
        clearTimeout(timer);
        // Drain final output after the supervisor exits, but do not wait
        // indefinitely for inherited descriptors to close.
        drainTimer = setTimeout(() => {
          pipesUnclosed = true;
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          resolve(exitAt);
        }, 5000);
      });
      child.once("close", () => resolve(ended ?? performance.now()));
    });
    let exit: ReturnType<typeof managedResult>;
    try { exit = managedResult(child); } catch { /* No readable terminal record. */ }
    if (!exit || exit.managedUnresolved || pipesUnclosed) throw new Error("Remote Bash cleanup was not confirmed; inspect the destination service before retrying");
    if (timedOut) throw new Error(`Remote Bash timed out after ${timeout} seconds`);
    if (signal.aborted) throw new Error("Remote Bash was cancelled");
    if (exit.error) throw new Error("Remote Bash could not start or finish; inspect the destination service");
    if (exit.code === null) throw new Error("Remote Bash terminated without an exit code");
    let text = Buffer.concat(output, bytes).toString("utf8");
    const encoded = Buffer.from(text);
    if (encoded.length > REMOTE_BASH_MAX_OUTPUT) {
      truncated = true;
      text = new TextDecoder().decode(encoded.subarray(0, REMOTE_BASH_MAX_OUTPUT), { stream: true });
    }
    return { output: text, truncated, exit_code: exit.code, wall_time_seconds: Math.round((exitAt - start) / 100) / 10 };
  } finally {
    clearTimeout(timer);
    clearTimeout(drainTimer);
    signal.removeEventListener("abort", stop);
  }
}
