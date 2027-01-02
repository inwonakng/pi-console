import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer, createWebSocketStream } from "ws";
import { MAX_REQUEST } from "./local-protocol.js";
import { memberOf, otherHosts, requireNetwork, type RegisteredHost } from "./network.js";
import { webRelay } from "./web-relay.js";
import type { WebPushNotifications } from "./web-push.js";
import { ConnectionDiagnostics, diagnosticCode, serviceDiagnostic } from "./connection-diagnostics.js";
import { NETWORK_HEADER, PeerTrust, peerFingerprint } from "./peer-trust.js";
import { PAIR_PATH, PeerPairing } from "./peer-pairing.js";
import { MERGE_FRAME, MERGE_PATH, type HubMerge } from "./hub-merge.js";
import { BrowserDevices, browserOrigin } from "./browser-devices.js";
import { object } from "./pi-records.js";
import { acceptPeerBash, PEER_BASH_FRAME, PEER_BASH_PATH } from "./peer-bash.js";

export type PeerAccess = ((statusOnly?: boolean) => boolean) & { hostId: string };

function browserReply(response: ServerResponse, status: number, value: object = {}, cookie?: string): void {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Cache-Control": "no-store", Connection: "close", "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body), "X-Content-Type-Options": "nosniff", ...(cookie && { "Set-Cookie": cookie }) });
  response.end(body);
}

async function browserPair(request: IncomingMessage, response: ServerResponse, devices: BrowserDevices, origin: string): Promise<void> {
  if (request.method !== "POST") { response.setHeader("Allow", "POST"); browserReply(response, 405); return; }
  if (request.headers["content-type"]?.split(";", 1)[0].trim() !== "application/json") { browserReply(response, 415); return; }
  let value: unknown;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 512) { browserReply(response, 413); return; }
      chunks.push(chunk);
    }
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { browserReply(response, 400); return; }
  if (!object(value)) { browserReply(response, 400); return; }
  const device = devices.authorize(request.headers.cookie, origin);
  if (request.url === "/v1/browser/status") {
    browserReply(response, device ? 200 : 401);
  } else if (request.url === "/v1/browser/start") {
    const attempt = !device && devices.start(origin);
    if (attempt) browserReply(response, 200, attempt);
    else browserReply(response, device ? 409 : 429);
  } else if (device) {
    browserReply(response, 409);
  } else {
    const claim = await devices.claim(value.claim, origin);
    if (claim === "pending") browserReply(response, 202);
    else if (claim === "expired") browserReply(response, 410);
    else browserReply(response, 200, {}, claim.cookie);
  }
}

export function listenerPort(value: string | number = 8443): number {
  if (!/^\d+$/.test(String(value)) || !Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error("Port must be an integer between 1 and 65535");
  }
  return Number(value);
}
export function listenerAddresses(port: number): { bind: string; port: number; urls: string[] } {
  const hosts = new Set([hostname()]);
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) if (address.family === "IPv4") hosts.add(address.address);
  }
  return { bind: "0.0.0.0", port, urls: [...hosts].map((host) => `https://${host}:${port}`) };
}

/** HTTPS listener: pinned host streams, enrollment-only channel and separately authorized WebUI. */
export class RemoteListener {
  private readonly server: Server;
  // Transcripts compress about 5x; slow remote links otherwise queue renewals and pings behind bulk history.
  // Compression applies only when the client offers it, and messages under 1 KiB stay uncompressed.
  private readonly websocket = new WebSocketServer({ noServer: true, maxPayload: MAX_REQUEST,
    perMessageDeflate: true, allowSynchronousEvents: false, clientTracking: true });
  private readonly enrollment = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  private readonly merge = new WebSocketServer({ noServer: true, maxPayload: MERGE_FRAME });
  private readonly outcome = new WebSocketServer({ noServer: true, maxPayload: 512 });
  private readonly bash = new WebSocketServer({ noServer: true, maxPayload: PEER_BASH_FRAME });
  private bashCalls = 0;
  private readonly peers = new Map<Duplex, { detach: (error?: Error) => void; diagnostics: ConnectionDiagnostics; deviceId?: string }>();
  private readonly sockets = new Map<Duplex, ConnectionDiagnostics>();
  private readonly timer: NodeJS.Timeout;
  constructor(private readonly port: number, trust: PeerTrust, pairing: PeerPairing, merge: HubMerge,
    removed: (fingerprint: string, group: unknown) => boolean,
    connection: (stream: Duplex, onDetach: (detach: (error?: Error) => void) => void, connectionId: string,
      diagnostics: ConnectionDiagnostics, access?: PeerAccess, localBrowser?: boolean) => Promise<void>,
    web?: { root: string; serviceRoot: string; hostId: string;
      devices: BrowserDevices; push: WebPushNotifications },
    bash?: { hostId: string; available: () => boolean; run: Parameters<typeof acceptPeerBash>[3] }) {
    // Load the fixed asset set at startup; never resolve request paths on disk.
    const assets = new Map<string, { body: Buffer; type: string }>();
    const previewFramePath = "/html-preview-frame.html";
    if (web) {
      const previewCss = readFileSync(join(web.root, "html-preview.css"));
      for (const [path, file, type] of [
        ["/", "index.html", "text/html; charset=utf-8"],
        ["/app.js", "app.js", "text/javascript; charset=utf-8"],
        ["/browser-access.js", "browser-access.js", "text/javascript; charset=utf-8"],
        ["/notifications.js", "notifications.js", "text/javascript; charset=utf-8"],
        ["/sw.js", "sw.js", "text/javascript; charset=utf-8"],
        ["/manifest.webmanifest", "manifest.webmanifest", "application/manifest+json"],
        ["/projects.js", "projects.js", "text/javascript; charset=utf-8"],
        ["/hosts.js", "hosts.js", "text/javascript; charset=utf-8"],
        ["/client.js", "client.js", "text/javascript; charset=utf-8"],
        ["/diagnostics.js", "diagnostics.js", "text/javascript; charset=utf-8"],
        ["/snapshot.js", "snapshot.js", "text/javascript; charset=utf-8"],
        ["/model-picker.js", "model-picker.js", "text/javascript; charset=utf-8"],
        ["/history-tree.js", "history-tree.js", "text/javascript; charset=utf-8"],
        ["/markdown.js", "markdown.js", "text/javascript; charset=utf-8"],
        [previewFramePath, "html-preview-frame.html", "text/html; charset=utf-8"],
        ["/html-preview-frame.js", "html-preview-frame.js", "text/javascript; charset=utf-8"],
        ["/vendor/marked.js", "vendor/marked.js", "text/javascript; charset=utf-8"],
        ["/style.css", "style.css", "text/css; charset=utf-8"],
        ["/logo.svg", "logo.svg", "image/svg+xml"],
        ["/icon.png", "icon.png", "image/png"],
        ["/apple-touch-icon.png", "apple-touch-icon.png", "image/png"],
      ]) {
        let body = readFileSync(join(web.root, file));
        // Inline only the shared, trusted CSS. Preview markup cannot fetch any stylesheet.
        if (path === previewFramePath) {
          body = Buffer.from(body.toString("utf8").replace("{{UBIPI_PREVIEW_CSS}}", () => previewCss.toString("utf8")));
        }
        assets.set(path, { body, type });
      }
    }
    this.server = createServer({ cert: trust.identity.cert, key: trust.identity.key, minVersion: "TLSv1.3",
      requestCert: true, rejectUnauthorized: false, handshakeTimeout: 10000,
      maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 10000, connectionsCheckingInterval: 1000 }, (request, response) => {
      const path = request.url?.split("?", 1)[0] ?? "";
      const browserPath = ["/v1/browser/start", "/v1/browser/claim", "/v1/browser/status"].includes(request.url ?? "");
      const pushPath = ["/v1/push", "/v1/push/status", "/v1/push/subscription", "/v1/push/thread"].includes(request.url ?? "");
      const registryPath = request.url === "/v1/hosts";
      const failed = () => { if (!response.headersSent) browserReply(response, 503); else response.end(); };
      if (browserPath || pushPath || registryPath) {
        if (!web) { browserReply(response, 404); return; }
        const origin = browserOrigin(request.headers.host);
        // Same-origin GETs can omit Origin. All state-changing requests must supply it.
        const suppliedOrigin = request.headers.origin;
        if (!origin || ((request.method !== "GET" || browserPath || suppliedOrigin !== undefined) && origin !== suppliedOrigin)
          || (request.headers["sec-fetch-site"] !== undefined && request.headers["sec-fetch-site"] !== "same-origin")) {
          browserReply(response, 403); return;
        }
        if (browserPath) { void browserPair(request, response, web.devices, origin).catch(failed); return; }
        const device = web.devices.authorize(request.headers.cookie, origin);
        if (!device) { browserReply(response, 401); return; }
        if (pushPath) { void web.push.handle(request, response, device.id).catch(failed); return; }
      }
      if (web && registryPath) {
        if (request.method !== "GET") {
          response.writeHead(405, { Allow: "GET", Connection: "close" }); response.end(); return;
        }
        try {
          const network = requireNetwork(web.serviceRoot);
          const hosts = [{ key: "local", alias: memberOf(network.registry, web.hostId)?.alias ?? "localhost", enabled: true, hostId: web.hostId, stream: "/v1/stream" },
            ...otherHosts(network).map(({ key, alias, enabled, hostId }) => ({ key, alias, enabled, hostId, stream: `/v1/hosts/${key}/stream` }))];
          const clientAddress = request.socket.remoteAddress?.replace(/^::ffff:/, "");
          const body = JSON.stringify({ hosts, clientAddress });
          response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body),
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
          response.end(body);
        } catch {
          response.writeHead(503, { "Cache-Control": "no-store", Connection: "close" }); response.end();
        }
        return;
      }
      const asset = assets.get(path);
      if (!asset) { response.writeHead(404, { Connection: "close" }); response.end(); return; }
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD", Connection: "close" }); response.end(); return;
      }
      const websocketOrigin = browserOrigin(request.headers.host)?.replace(/^https:/, "wss:") ?? "";
      response.writeHead(200, {
        "Content-Type": asset.type, "Content-Length": asset.body.length,
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": path === previewFramePath
          ? "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts"
          : `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self' ${websocketOrigin}; worker-src 'self'; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      });
      response.end(request.method === "HEAD" ? undefined : asset.body);
    });
    // Remote capacity cannot consume the local IPC connection budget.
    this.server.maxConnections = 64;
    this.server.on("secureConnection", (socket) => {
      const diagnostics = new ConnectionDiagnostics(randomUUID(), "tcp");
      socket.on("error", (error) => {
        const current = this.sockets.get(socket) ?? diagnostics;
        current.observed("socket_error"); current.log("error", { cause: "socket_error", code: diagnosticCode(error) });
      });
      socket.setTimeout(15000, () => {
        (this.sockets.get(socket) ?? diagnostics).action("destroy", "tcp_idle_timeout"); socket.destroy();
      });
      this.sockets.set(socket, diagnostics);
      socket.once("close", () => {
        (this.sockets.get(socket) ?? diagnostics).log("close");
        this.sockets.delete(socket);
      });
    });
    this.server.on("upgrade", (request, socket, head) => {
      const deny = (status = "403 Forbidden") => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n`);
      // TLS also accepts browsers without a cert; peer routes verify the presented client certificate.
      const tls = request.socket as TLSSocket;
      const origin = request.headers.origin;
      let fingerprint: string | undefined;
      try { if (origin === undefined) fingerprint = peerFingerprint(tls); }
      catch { deny(); return; }
      if (request.url === PAIR_PATH) {
        if (!fingerprint || !pairing.receiving) { deny(); return; }
        try { this.enrollment.handleUpgrade(request, socket, head, (ws) => { tls.setTimeout(0); pairing.accept(ws, tls, fingerprint!); }); }
        catch { socket.destroy(); }
        return;
      }
      if (request.url === MERGE_PATH) {
        if (!fingerprint) { deny(); return; }
        try {
          const session = merge.hasSession(fingerprint);
          (session ? this.merge : this.outcome).handleUpgrade(request, socket, head, ws => {
            tls.setTimeout(0);
            merge.accept(ws, fingerprint!, session);
          });
        } catch { socket.destroy(); }
        return;
      }
      const peer = fingerprint ? trust.incoming(fingerprint) : undefined;
      const access: PeerAccess | undefined = peer ? Object.assign((statusOnly?: boolean) => trust.allows(peer, statusOnly), { hostId: peer.hostId }) : undefined;
      if (request.url === PEER_BASH_PATH) {
        const allowed = () => {
          try { return !tls.destroyed && bash?.available() === true && access?.() === true && peerFingerprint(tls) === fingerprint; }
          catch { return false; }
        };
        if (!bash || this.bashCalls >= 8 || !allowed()) { deny(); return; }
        try { this.bash.handleUpgrade(request, socket, head, ws => {
          request.socket.setTimeout(0);
          this.bashCalls++;
          acceptPeerBash(ws, bash.hostId, allowed, bash.run, () => { this.bashCalls--; });
        }); } catch { socket.destroy(); }
        return;
      }
      if (request.url === "/v1/stream" && fingerprint && !peer && removed(fingerprint, request.headers[NETWORK_HEADER])) { deny("410 Gone"); return; }
      let target: RegisteredHost | undefined;
      const relayKey = /^\/v1\/hosts\/([\w-]{1,128})\/stream$/.exec(request.url ?? "")?.[1];
      const browser = web && origin && origin === browserOrigin(request.headers.host) ? web.devices.authorize(request.headers.cookie, origin) : undefined;
      if (web && origin && origin === browserOrigin(request.headers.host) && !browser && (relayKey || request.url === "/v1/stream")) { deny("401 Unauthorized"); return; }
      if (browser && web && relayKey) {
        try { target = otherHosts(requireNetwork(web.serviceRoot)).find((host) => host.key === relayKey && host.enabled); }
        catch { /* Invalid or inaccessible configuration fails closed. */ }
      }
      if (!(request.url === "/v1/stream" && (peer || browser) || target) || this.peers.size + this.upgrading >= 32) { deny(); return; }
      // Reserve admission before any upstream handshake can suspend.
      this.upgrading++;
      let reserved = true;
      const release = () => { if (reserved) { reserved = false; this.upgrading--; } };
      socket.once("close", release);
      try { this.websocket.handleUpgrade(request, socket, head, (ws) => {
        release(); socket.off("close", release);
        request.socket.setTimeout(0);
        const connectionId = randomUUID();
        const diagnostics = new ConnectionDiagnostics(connectionId, "ws");
        this.sockets.set(socket, diagnostics);
        diagnostics.log("open");
        // Observe the transport before stream cleanup can finish the handler.
        ws.once("close", (code, reason) => {
          diagnostics.observed("peer_close"); diagnostics.log("close", { closeCode: code, reason: reason.length ? "omitted" : "empty" });
        });
        const stream = createWebSocketStream(ws, { highWaterMark: 64 * 1024 });
        stream.on("error", (error) => {
          diagnostics.observed("stream_error"); diagnostics.log("error", { cause: "stream_error", code: diagnosticCode(error) });
        });
        ws.on("error", (error) => {
          diagnostics.observed("websocket_error"); diagnostics.log("error", { cause: "websocket_error", code: diagnosticCode(error) });
        });
        stream.once("end", () => { diagnostics.observed("stream_end"); diagnostics.log("end", { cause: "stream_end" }); });
        stream.once("close", () => { diagnostics.observed("stream_close"); diagnostics.log("close", { cause: "stream_close" }); });
        const peer = { detach: (_error?: Error) => undefined as void, diagnostics, deviceId: browser?.id };
        this.peers.set(stream, peer);
        const connected = target && web
          ? webRelay(stream, target, web.serviceRoot, (detach) => { peer.detach = detach; }, diagnostics)
          : connection(stream, (detach) => { peer.detach = detach; }, connectionId, diagnostics, access, !!browser);
        let rejected = false;
        void connected
          .catch((error) => { rejected = true; diagnostics.action("handler_rejected", "handler_rejected", error);
            diagnostics.action("destroy", "handler_rejected"); stream.destroy(); })
          .finally(() => {
            if (!rejected) diagnostics.log("handler_complete", { cause: "handler_complete" });
            peer.detach(); this.peers.delete(stream);
            if (stream.destroyed) diagnostics.observed("stream_close");
            diagnostics.action("terminate", "handler_cleanup"); ws.terminate(); });
        // Detect dead connections, including half-open controllers. No reconnect/replay.
        let alive = true;
        let pongDeadline: NodeJS.Timeout | undefined;
        ws.on("pong", () => { alive = true; clearTimeout(pongDeadline); diagnostics.pong(); });
        const ping = () => {
          if (!alive) return;
          alive = false;
          // A ping can sit behind bulk data in the socket. Start its deadline
          // after it is written, not while it is still queued locally.
          ws.ping(undefined, false, error => {
            if (error) {
              diagnostics.action("disconnect", "websocket_error", error);
              peer.detach(error); stream.destroy(); ws.terminate();
              return;
            }
            diagnostics.ping();
            // A fast peer may pong before the write callback runs.
            if (alive || stream.destroyed) return;
            pongDeadline = setTimeout(() => {
              const error = Object.assign(new Error("WebSocket heartbeat expired: no pong within 15 seconds of sending ping"), { code: "heartbeat_timeout" });
              diagnostics.action("disconnect", "heartbeat_timeout", error);
              peer.detach(error); diagnostics.action("destroy", "heartbeat_timeout"); stream.destroy();
              diagnostics.action("terminate", "heartbeat_timeout"); ws.terminate();
            }, 15000);
            pongDeadline.unref();
          });
        };
        this.pings.add(ping); ws.once("close", () => { clearTimeout(pongDeadline); peer.detach(); this.pings.delete(ping); });
      }); } catch (error) { release();
        this.sockets.get(socket)?.action("destroy", "upgrade_failed", error); socket.destroy(); }
    });
    this.timer = setInterval(() => {
      if (web) for (const [stream, peer] of this.peers) {
        if (peer.deviceId && !web.devices.active(peer.deviceId)) this.closeBrowserStream(stream, peer);
      }
      for (const ping of this.pings) ping();
    }, 15000);
    this.timer.unref();
  }
  private upgrading = 0;
  private readonly pings = new Set<() => void>();
  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, "0.0.0.0", () => { this.server.off("error", reject); resolve(); });
    });
  }
  revokeBrowser(id: string): void {
    for (const [stream, peer] of this.peers) if (peer.deviceId === id) this.closeBrowserStream(stream, peer);
  }
  private closeBrowserStream(stream: Duplex, peer: { detach: () => void; diagnostics: ConnectionDiagnostics }): void {
    peer.diagnostics.action("destroy", "service_disconnect", { code: "browser_device_inactive" });
    peer.detach(); stream.destroy();
  }
  close(): void {
    serviceDiagnostic("listener_shutdown");
    clearInterval(this.timer);
    for (const [stream, peer] of this.peers) {
      peer.diagnostics.action("destroy", "listener_shutdown"); peer.detach(); stream.destroy();
    }
    for (const [socket, diagnostics] of this.sockets) { diagnostics.action("destroy", "listener_shutdown"); socket.destroy(); }
    this.enrollment.close(); this.merge.close(); this.outcome.close(); this.websocket.close(); this.bash.close(); this.server.close();
  }
}
