import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { lstat } from "node:fs/promises";
import { WebSocket, createWebSocketStream } from "ws";

import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { defaultRoot, endpoint } from "./service-paths.js";
import { peerEndpoint } from "../../pi/extensions/shared/read-host-registry.mjs";
import { outboundPeer, peerConnection } from "./peer-trust.js";
import { MAX_RESPONSE, PROTOCOL, records, RecordWriter, TransportChunks } from "./local-protocol.js";
import { performance } from "node:perf_hooks";
import type { Channel } from "./session-catalog.js";
import { object } from "./pi-records.js";

export type ControlTiming = { queuedAt: number; writeStartedAt?: number; writtenAt?: number; acknowledgedAt?: number; handlingMs?: number; serverQueuedBytes?: number };
export class LocalClient {
  private readonly pending = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void; timing?: ControlTiming }>();
  controlTiming?: ControlTiming;
  connectionId?: string;
  queueDiagnostics(): { queuedBytes: number; writableBytes: number; readableBytes: number } {
    return { queuedBytes: this.writer.queuedBytes, writableBytes: this.socket.writableLength, readableBytes: this.socket.readableLength };
  }
  private readonly writer: RecordWriter;
  private disconnected = false;
  private constructor(private readonly socket: Duplex, private readonly event: (record: Record<string, unknown>) => void,
    private readonly current?: () => boolean) {
    this.writer = new RecordWriter(socket);
    socket.on("error", (error: Error) => this.failed(error));
    void this.read().catch((error) => this.failed(error)).finally(() => this.failed(Object.assign(new Error("Service disconnected. Reconnect to check command status."), { code: "service_disconnected" })));
  }
  static async open(root: string, channel: Channel, event: (record: Record<string, unknown>) => void = () => undefined,
    signal?: AbortSignal): Promise<{ client: LocalClient; hello: Record<string, unknown> }> {
    const path = endpoint(root);
    const directory = await lstat(dirname(path));
    const socketStat = await lstat(path);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)
      || !socketStat.isSocket() || socketStat.uid !== process.getuid?.() || (socketStat.mode & 0o077)) throw new Error("Endpoint must be a private same-user Unix socket in a 0700 directory");
    signal?.throwIfAborted();
    const socket = connect({ path, signal });
    socket.on("error", () => undefined);
    const deadline = setTimeout(() => socket.destroy(new Error("Service handshake timed out")), 10000);
    try {
      await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
      const client = new LocalClient(socket, event);
      try {
        const hello = await client.request("hello", { version: PROTOCOL, channel, responseChunks: true });
        if (!object(hello) || hello.version !== PROTOCOL || hello.channel !== channel || !Array.isArray(hello.capabilities)) throw new Error("Incompatible service handshake");
        client.connectionId = typeof hello.connectionId === "string" ? hello.connectionId : undefined;
        return { client, hello };
      } catch (error) { client.close(); throw error; }
    } catch (error) { socket.destroy(); throw error; }
    finally { clearTimeout(deadline); }
  }
  static async openRemote(endpoint: string, channel: Channel,
    event: (record: Record<string, unknown>) => void = () => undefined,
    signal?: AbortSignal, sourceRoot = defaultRoot(channel)): Promise<{ client: LocalClient; hello: Record<string, unknown> }> {
    const origin = peerEndpoint(endpoint);
    const { identity, peer, current } = outboundPeer(sourceRoot, channel, origin);
    const url = new URL("/v1/stream", origin); url.protocol = "wss:";
    signal?.throwIfAborted();
    const ws = new WebSocket(url, {
      followRedirects: false, handshakeTimeout: 10000, perMessageDeflate: true, maxPayload: MAX_RESPONSE,
      allowSynchronousEvents: false, createConnection: peerConnection(origin, identity, (fingerprint) => {
        if (fingerprint !== peer.fingerprint || !current()) throw new Error("Peer TLS identity changed or pairing was revoked; verify in :PiHosts");
      }) });
    ws.on("error", () => undefined);
    const abort = () => ws.terminate();
    signal?.addEventListener("abort", abort, { once: true });
    ws.once("close", () => signal?.removeEventListener("abort", abort));
    try {
      await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    } catch (error) { ws.terminate(); throw error; }
    const client = new LocalClient(createWebSocketStream(ws, { highWaterMark: 64 * 1024 }), event, current);
    const pinCheck = setInterval(() => client.checkTrust(), 750);
    pinCheck.unref();
    ws.once("close", () => clearInterval(pinCheck));
    // A quiet notification subscription still needs to detect a vanished server.
    // Server pings arrive every 15s; a blackholed TCP socket may never emit close.
    let liveness: NodeJS.Timeout;
    const alive = () => {
      clearTimeout(liveness);
      liveness = setTimeout(() => {
        client.failed(Object.assign(new Error("Remote server heartbeat expired after 45 seconds"), { code: "heartbeat_timeout" }));
        ws.terminate();
      }, 45000);
      liveness.unref();
    };
    ws.on("ping", alive);
    ws.once("close", () => clearTimeout(liveness));
    alive();
    ws.on("error", (error: Error) => client.failed(error));
    ws.once("close", (code, reason) => client.failed(Object.assign(
      new Error(`WebSocket closed (${code})${reason.length ? `: ${reason.toString("utf8").slice(0, 512)}` : "; no server reason received"}`),
      { code: "websocket_closed" })));
    const deadline = setTimeout(() => client.failed(Object.assign(new Error("Service handshake timed out after 10 seconds"),
      { code: "handshake_timeout" })), 10000);
    try {
      const hello = await client.request("hello", { version: PROTOCOL, channel, responseChunks: true });
      if (!object(hello) || hello.version !== PROTOCOL || hello.channel !== channel || hello.hostId !== peer.hostId
        || hello.transport !== "ws" || !Array.isArray(hello.capabilities)
        || !["snapshot", "updates", "control.acquire", "command.status"].every((c) => (hello.capabilities as unknown[]).includes(c))) throw new Error("Incompatible remote service identity/protocol/channel/capabilities; no fallback");
      client.connectionId = typeof hello.connectionId === "string" ? hello.connectionId : undefined;
      return { client, hello: { ...hello, remoteEndpoint: origin } };
    } catch (error) { client.close(); throw error; }
    finally { clearTimeout(deadline); }
  }
  request(method: string, payload: unknown = {}, id: string = randomUUID()): Promise<unknown> {
    return this.send(method, payload, id, 30);
  }
  /** Keep two of the service's 32 request slots available for lease maintenance. */
  requestControl(method: "grant" | "heartbeat", payload: unknown = {}, id: string = randomUUID()): Promise<unknown> {
    const timing: ControlTiming = { queuedAt: performance.now() };
    this.controlTiming = timing;
    return this.send(method, payload, id, 32, timing);
  }
  private send(method: string, payload: unknown, id: string, limit: number, timing?: ControlTiming): Promise<unknown> {
    if (!this.checkTrust() || this.socket.destroyed || this.pending.size >= limit || this.pending.has(id)) return Promise.reject(Object.assign(
      new Error("Connection closed or request limit/conflict"), { code: "request_not_sent", delivery: "not_sent" }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, timing });
      void this.writer.send({ id, method, payload }, { control: !!timing,
        started: () => { if (timing) timing.writeStartedAt = performance.now(); } }).then(() => {
        if (timing) timing.writtenAt = performance.now();
      }, (error) => this.failed(error));
    });
  }
  close(): void { this.disconnected = true; this.socket.destroy(); }
  private checkTrust(): boolean {
    if (!this.current || this.current()) return true;
    this.failed(Object.assign(new Error("Peer pairing was revoked or is no longer valid"), { code: "peer_revoked" }));
    return false;
  }
  private async read(): Promise<void> {
    const chunks = new TransportChunks();
    for await (const frame of records(this.socket, MAX_RESPONSE)) {
      const record = chunks.consume(frame);
      if (!record) continue;
      if (!this.checkTrust()) return;
      if (record.type === "disconnected") {
        this.failed(Object.assign(new Error(typeof record.message === "string" ? record.message : "Service disconnected"), {
          code: typeof record.code === "string" ? record.code : "service_disconnected",
          connectionId: typeof record.connectionId === "string" ? record.connectionId : undefined,
        }));
        return;
      }
      if (record.type !== "response") { this.event(record); continue; }
      const request = typeof record.id === "string" && this.pending.get(record.id);
      if (!request) throw new Error("Uncorrelated service response");
      this.pending.delete(record.id as string);
      if (request.timing) {
        request.timing.acknowledgedAt = performance.now();
        if (object(record.renewal) && typeof record.renewal.handlingMs === "number" && typeof record.renewal.queuedBytes === "number") {
          request.timing.handlingMs = record.renewal.handlingMs;
          request.timing.serverQueuedBytes = record.renewal.queuedBytes;
        }
      }
      if (record.success === true) request.resolve(record.result);
      else request.reject(Object.assign(new Error(object(record.error) ? String(record.error.message) : "Service request failed"),
        object(record.error) ? record.error : { code: "service_error" }));
    }
    chunks.finish();
  }
  private failed(error: Error & { code?: string; connectionId?: string }): void {
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    if (!this.socket.destroyed) this.socket.destroy();
    if (!this.disconnected) {
      this.disconnected = true;
      this.event({ type: "disconnected", message: error.message, code: error.code, connectionId: error.connectionId });
    }
  }
}
