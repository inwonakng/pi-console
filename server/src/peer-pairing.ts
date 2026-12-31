import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import type { TLSSocket } from "node:tls";
import { WebSocket } from "ws";
import { peerEndpoint } from "../../pi/extensions/shared/read-host-registry.mjs";
import { digest, hostAlias, validHostId, type Member } from "./network.js";
import { object } from "./pi-records.js";
import { peerConnection, type PeerIdentity, type TrustedPeer } from "./peer-trust.js";
import { CommandError } from "./thread-commands.js";

export const PAIR_PATH = "/v1/peer-pair";
const PAIR_MS = 120_000;
const EXPORTER_LABEL = "EXPORTER-ubipi-network-pair-v2";
const nonce = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const problem = (error: unknown) => error instanceof Error ? error.message : String(error);

type State = "waiting" | "compare" | "confirmed" | "paired" | "failed";
export type DialerClaim = TrustedPeer & { alias: string };
export type PairPreview = { preview: unknown; expiresAt: number; release: () => Promise<void> };
type Attempt = { id: string; actor: string; endpoint?: string; expiresAt: number; state: State; receive: boolean; timer: NodeJS.Timeout;
  abort: AbortController; ws?: WebSocket; code?: string; peer?: DialerClaim; remoteConfirmed?: boolean; message?: string;
  names: string[]; needsEndpoint: boolean; proposedEndpoint?: string; preview?: PairPreview; commitment?: string; nonceA?: string; nonceB?: string; working?: boolean };

/** Verifies a pairing on one TLS connection. No pairing grants access as a network member. */
export class PeerPairing {
  private attempt?: Attempt;
  constructor(private readonly identity: PeerIdentity, private readonly localHostId: string,
    private readonly offer: (peer: DialerClaim, expiresAt: number, signal: AbortSignal, proposedEndpoint?: string) => Promise<unknown>,
    private readonly preview: (peer: DialerClaim, offer: unknown, signal: AbortSignal, id: string, actor: string) => Promise<PairPreview>) {}

  start(actor: string, endpoint: string | undefined, self: Member, names: string[]): unknown {
    if (this.attempt && this.live(this.attempt)) throw new CommandError("resource_conflict", "A pairing is already open; cancel it before starting another");
    // An abandoned preview would keep the other hub reserved until it expires.
    void this.attempt?.preview?.release().catch(() => undefined);
    const a: Attempt = { id: randomUUID(), actor, endpoint, expiresAt: Date.now() + PAIR_MS, state: "waiting", receive: !endpoint,
      names, needsEndpoint: !self.remote, abort: new AbortController(), timer: setTimeout(() => this.stop(a, "Pairing expired"), PAIR_MS) };
    this.attempt = a;
    if (endpoint) {
      try {
        const url = new URL(PAIR_PATH, endpoint); url.protocol = "wss:";
        let fingerprint = "", tls: TLSSocket;
        const ws = new WebSocket(url, { followRedirects: false, handshakeTimeout: 10000, maxPayload: 4096,
          createConnection: peerConnection(endpoint, this.identity, (pin) => { fingerprint = pin; }) });
        ws.on("upgrade", (response) => { tls = response.socket as TLSSocket; });
        this.bind(a, ws, () => tls, () => fingerprint);
        ws.once("open", () => {
          a.nonceA = randomBytes(32).toString("hex");
          this.send(a, { type: "commit", commitment: digest(Buffer.from(a.nonceA, "hex")), hostId: self.hostId, alias: self.alias, endpoint: self.remote, receiverEndpoint: endpoint });
        });
      } catch (error) { this.stop(a, problem(error)); }
    }
    return this.view(a);
  }

  get receiving(): boolean {
    const a = this.attempt;
    return !!a && a.receive && a.state === "waiting" && !a.ws && Date.now() < a.expiresAt;
  }

  accept(ws: WebSocket, tls: TLSSocket, fingerprint: string): void {
    if (!this.receiving) { ws.terminate(); return; }
    this.bind(this.attempt!, ws, () => tls, () => fingerprint);
  }

  private send(a: Attempt, message: object): void {
    if (this.live(a)) a.ws!.send(JSON.stringify(message), error => { if (error) this.stop(a, "Pairing connection closed"); });
  }

  private compare(a: Attempt, tls: TLSSocket): void {
    const key = tls.exportKeyingMaterial(32, EXPORTER_LABEL, Buffer.alloc(0));
    const mac = createHmac("sha256", key).update(Buffer.from(a.nonceA! + a.nonceB!, "hex")).digest();
    a.code = String(mac.readBigUInt64BE() % 100_000_000n).padStart(8, "0");
    a.state = "compare";
  }

  private bind(a: Attempt, ws: WebSocket, tls: () => TLSSocket, fingerprint: () => string): void {
    a.ws = ws;
    ws.on("error", () => this.stop(a, "Pairing connection failed; arm Receive pairing on the other host and retry"));
    ws.once("close", () => { if (!a.working || a.receive) this.stop(a, "The other host closed or cancelled pairing"); });
    ws.on("message", (raw, binary) => {
      if (!this.live(a)) return;
      try {
        if (binary || Date.now() >= a.expiresAt) throw new Error("Invalid or expired pairing message");
        const m: unknown = JSON.parse(raw.toString());
        if (!object(m)) throw new Error("Invalid pairing message");
        const identify = (endpoint: string, alias: string) => {
          if (!validHostId(m.hostId) || !fingerprint()) throw new Error("Invalid pairing identity");
          if (m.hostId === this.localHostId || fingerprint() === this.identity.fingerprint) throw new Error("Cannot pair this host with itself");
          a.peer = { hostId: m.hostId, fingerprint: fingerprint(), endpoint, alias };
        };
        if (a.receive && a.state === "waiting" && !a.commitment && m.type === "commit" && nonce(m.commitment)) {
          identify(peerEndpoint(m.endpoint), hostAlias(m.alias));
          if (a.needsEndpoint) {
            if (!m.receiverEndpoint) throw new Error("Update the initiating host or set this machine's endpoint before pairing");
            a.proposedEndpoint = peerEndpoint(m.receiverEndpoint);
          }
          a.commitment = m.commitment;
          a.nonceB = randomBytes(32).toString("hex");
          this.send(a, { type: "challenge", nonce: a.nonceB, hostId: this.localHostId });
        } else if (!a.receive && a.state === "waiting" && a.nonceA && m.type === "challenge" && nonce(m.nonce)) {
          identify(a.endpoint!, "");
          a.nonceB = m.nonce;
          this.send(a, { type: "reveal", nonce: a.nonceA });
          this.compare(a, tls());
        } else if (a.receive && a.state === "waiting" && a.commitment && m.type === "reveal" && nonce(m.nonce)) {
          if (digest(Buffer.from(m.nonce, "hex")) !== a.commitment) throw new Error("Pairing nonce did not match the commitment");
          a.nonceA = m.nonce;
          this.compare(a, tls());
        } else if (m.type === "confirmed" && (a.state === "compare" || a.state === "confirmed") && !a.remoteConfirmed) {
          a.remoteConfirmed = true;
          this.completeReceiver(a);
        } else if (!a.receive && a.state === "confirmed" && a.remoteConfirmed && !a.working && m.type === "offer") {
          a.working = true;
          void this.preview(a.peer!, m.offer, a.abort.signal, a.id, a.actor).then(preview => {
            if (this.live(a)) { a.preview = preview; a.expiresAt = preview.expiresAt; this.paired(a); }
            else void preview.release().catch(() => undefined);
          }, error => this.stop(a, problem(error)));
        } else if (!a.receive && a.state === "confirmed" && a.remoteConfirmed && m.type === "failed" && typeof m.message === "string") {
          this.stop(a, m.message);
        } else throw new Error("Invalid or incompatible pairing message");
      } catch (error) { this.stop(a, problem(error)); }
    });
  }

  status(actor: string, id: unknown): unknown {
    const a = this.find(actor, id);
    if (a.preview && Date.now() >= a.expiresAt) {
      a.state = "failed"; a.message = "Merge preview expired"; a.preview = undefined;
    }
    return this.view(a);
  }
  confirm(actor: string, id: unknown, code: unknown): unknown {
    const a = this.find(actor, id);
    if (a.state !== "compare" || !a.code || Date.now() >= a.expiresAt) throw new CommandError("resource_conflict", "Pairing is not awaiting confirmation");
    if (code !== a.code) { this.stop(a, "Pairing code did not match"); return this.view(a); }
    if (a.ws?.readyState !== WebSocket.OPEN) throw new CommandError("resource_unavailable", "Pairing connection is closed");
    a.state = "confirmed";
    this.send(a, { type: "confirmed" });
    this.completeReceiver(a);
    return this.view(a);
  }

  async cancel(actor: string, id: unknown): Promise<unknown> {
    const a = this.find(actor, id), preview = a.preview;
    this.stop(a, "Pairing cancelled");
    if (preview) {
      a.state = "failed"; a.message = "Pairing cancelled"; a.preview = undefined;
      await preview.release().catch(() => undefined);
    }
    return this.view(a);
  }

  close(): void { if (this.attempt) this.stop(this.attempt, "Service stopped"); }

  private completeReceiver(a: Attempt): void {
    if (!a.receive || a.state !== "confirmed" || !a.remoteConfirmed || a.working) return;
    a.working = true;
    void this.offer(a.peer!, a.expiresAt, a.abort.signal, a.proposedEndpoint).then(offer => {
      if (this.live(a)) { this.send(a, { type: "offer", offer }); this.paired(a); }
    }, error => {
      if (!this.live(a)) return;
      a.message = problem(error);
      this.send(a, { type: "failed", message: a.message });
      a.state = "failed";
      clearTimeout(a.timer);
      a.ws?.close(1000);
    });
  }

  private paired(a: Attempt): void {
    a.state = "paired";
    clearTimeout(a.timer);
    a.ws?.close(1000);
  }

  private live(a: Attempt): boolean { return a.state !== "paired" && a.state !== "failed"; }
  private stop(a: Attempt, message: string): void {
    if (!this.live(a)) return;
    a.state = "failed"; a.message = message;
    clearTimeout(a.timer);
    a.abort.abort();
    a.ws?.terminate();
  }

  private find(actor: string, id: unknown): Attempt {
    if (!this.attempt || id !== this.attempt.id || actor !== this.attempt.actor) throw new CommandError("resource_unavailable", "Unknown pairing attempt");
    return this.attempt;
  }

  private view(a: Attempt): unknown {
    return { id: a.id, endpoint: a.endpoint, expiresAt: a.expiresAt, state: a.state, receive: a.receive,
      ...(a.state === "compare" && { code: a.code, hostId: a.peer?.hostId,
        ...(a.receive && { claimedAlias: a.peer?.alias, claimedEndpoint: a.peer?.endpoint, networkNames: a.names,
          consequence: (a.proposedEndpoint ? `The merge will use ${a.proposedEndpoint} for this machine. ` : "")
            + "The other side chooses the hub and names. After merging, all machines in both networks can control each other." }) }),
      ...(a.state === "paired" && { hostId: a.peer?.hostId, preview: a.preview?.preview }), ...(a.message && { message: a.message }) };
  }
}
