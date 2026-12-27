import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import type { TLSSocket } from "node:tls";
import { WebSocket } from "ws";
import { peerEndpoint, persistPeerPermissions } from "../../pi/extensions/shared/read-host-registry.mjs";
import { object } from "./pi-records.js";
import { peerConnection, PeerTrust, validHostId, type TrustedPeer } from "./peer-trust.js";

export const PAIR_PATH = "/v1/peer-pair";
const PAIR_MS = 120_000;
type State = "waiting" | "compare" | "confirmed" | "paired" | "failed";
type Attempt = { id: string; endpoint: string; expiresAt: number; state: State; receive: boolean; timer: NodeJS.Timeout;
  ws?: WebSocket; code?: string; peer?: TrustedPeer; remoteConfirmed?: boolean; message?: string };

/** Pairing commands are Unix-only. The network route exchanges identity and confirmations on one TLS session. */
export class PeerPairing {
  private attempt?: Attempt;
  constructor(private readonly trust: PeerTrust, private readonly localHostId: string) {}

  start(remote: unknown, receive: boolean): unknown {
    const endpoint = peerEndpoint(remote);
    if (this.attempt && this.live(this.attempt)) throw new Error("A pairing is already open; cancel it before starting another");
    this.trust.check(endpoint);
    persistPeerPermissions(this.trust.channel, endpoint);
    const a: Attempt = { id: randomUUID(), endpoint, expiresAt: Date.now() + PAIR_MS, state: "waiting", receive,
      timer: setTimeout(() => this.stop(a, "Pairing expired"), PAIR_MS) };
    this.attempt = a;
    if (!receive) {
      try {
        const url = new URL(PAIR_PATH, endpoint); url.protocol = "wss:";
        let fingerprint = "";
        const ws = new WebSocket(url, { followRedirects: false, handshakeTimeout: 10000, maxPayload: 1024,
          createConnection: peerConnection(endpoint, this.trust.identity, (pin) => {
            const trusted = this.trust.status(endpoint);
            if (trusted && trusted.fingerprint !== pin) throw new Error("Revoke the existing pairing before replacing a certificate");
            fingerprint = pin;
          }) });
        let tls: TLSSocket;
        ws.on("upgrade", (response) => { tls = response.socket as TLSSocket; });
        this.bind(a, ws, () => fingerprint);
        ws.once("open", () => this.hello(a, tls));
      } catch (error) { this.stop(a, error instanceof Error ? error.message : "Could not connect for pairing"); }
    }
    return this.view(a);
  }

  get receiving(): boolean {
    const a = this.attempt;
    return !!a && a.receive && a.state === "waiting" && !a.ws && Date.now() < a.expiresAt;
  }

  accept(ws: WebSocket, tls: TLSSocket, fingerprint: string): void {
    if (!this.receiving) { ws.terminate(); return; }
    const a = this.attempt!;
    this.bind(a, ws, () => fingerprint);
    this.hello(a, tls);
  }

  private hello(a: Attempt, tls: TLSSocket): void {
    if (!this.live(a)) return;
    try {
      const key = tls.exportKeyingMaterial(4, "EXPORTER-pi-console-host-pair-v1", Buffer.alloc(0));
      a.code = String(key.readUInt32BE() % 100_000_000).padStart(8, "0");
      a.ws!.send(JSON.stringify({ type: "hello", channel: this.trust.channel, hostId: this.localHostId }));
    } catch { this.stop(a, "Pairing TLS session is unavailable"); }
  }

  private bind(a: Attempt, ws: WebSocket, fingerprint: () => string): void {
    a.ws = ws;
    ws.on("error", () => this.stop(a, "Pairing connection failed; arm Receive pairing on the other host and retry"));
    ws.once("close", () => this.stop(a, "The other host closed or cancelled pairing"));
    ws.on("message", (raw, binary) => {
      if (!this.live(a)) return;
      try {
        if (binary || Date.now() >= a.expiresAt) throw new Error("Invalid or expired pairing message");
        const message: unknown = JSON.parse(raw.toString());
        if (!object(message)) throw new Error("Invalid pairing message");
        if (message.type === "hello" && Object.keys(message).length === 3 && a.state === "waiting" && a.code
          && validHostId(message.hostId) && message.channel === this.trust.channel && fingerprint()) {
          const peer = { endpoint: a.endpoint, hostId: message.hostId, fingerprint: fingerprint() };
          this.trust.checkCandidate(peer);
          a.peer = peer; a.state = "compare";
        } else if (message.type === "confirmed" && Object.keys(message).length === 1 && a.peer && !a.remoteConfirmed) {
          a.remoteConfirmed = true;
          this.complete(a);
        } else throw new Error("Invalid pairing message or different stable/dev channel");
      } catch (error) { this.stop(a, error instanceof Error ? error.message : "Invalid pairing message"); }
    });
  }

  status(id: unknown): unknown { return this.view(this.find(id)); }
  confirm(id: unknown, code: unknown): unknown {
    const a = this.find(id);
    if (a.state !== "compare" || !a.code || Date.now() >= a.expiresAt) throw new Error("Pairing is not awaiting confirmation");
    if (code !== a.code) { this.stop(a, "Pairing code did not match"); return this.view(a); }
    if (!a.peer || a.ws?.readyState !== WebSocket.OPEN) throw new Error("Pairing connection is closed");
    try {
      this.trust.checkCandidate(a.peer);
      a.state = "confirmed";
      a.ws.send('{"type":"confirmed"}');
      this.complete(a);
    } catch (error) { this.stop(a, error instanceof Error ? error.message : "Pairing failed"); }
    return this.view(a);
  }

  cancel(id: unknown): unknown {
    const a = this.find(id);
    this.stop(a, "Pairing cancelled");
    return this.view(a);
  }

  revoke(endpoint: string): void {
    if (this.attempt?.endpoint === endpoint) this.stop(this.attempt, "Pairing revoked");
    this.trust.revoke(endpoint);
  }

  close(): void { if (this.attempt) this.stop(this.attempt, "Service stopped"); }

  private complete(a: Attempt): void {
    if (a.state !== "confirmed" || !a.remoteConfirmed || !a.peer || Date.now() >= a.expiresAt) return;
    this.trust.save(a.peer);
    a.state = "paired";
    clearTimeout(a.timer);
    a.ws?.close(1000);
  }

  private live(a: Attempt): boolean { return a.state !== "paired" && a.state !== "failed"; }
  private stop(a: Attempt, message: string): void {
    if (!this.live(a)) return;
    a.state = "failed"; a.message = message;
    clearTimeout(a.timer);
    a.ws?.terminate();
  }

  private find(id: unknown): Attempt {
    if (!this.attempt || id !== this.attempt.id) throw new Error("Unknown pairing attempt");
    return this.attempt;
  }

  private view(a: Attempt): unknown {
    return { id: a.id, endpoint: a.endpoint, expiresAt: a.expiresAt, state: a.state,
      ...(a.state === "compare" && { code: a.code, hostId: a.peer?.hostId }),
      ...(a.state === "paired" && { hostId: a.peer?.hostId }), ...(a.message && { message: a.message }) };
  }
}
