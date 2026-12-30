import { WebSocket } from "ws";
import { peerConnection, type PeerIdentity, type TrustedPeer } from "./peer-trust.js";
import { object } from "./pi-records.js";

export const MERGE_PATH = "/v1/merge";
export const MERGE_FRAME = 2 * 1024 * 1024;

export class MergeLink {
  private next = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly abort = new AbortController();
  get signal() { return this.abort.signal; }
  constructor(private readonly ws: WebSocket, readonly request: (method: string, payload: Record<string, unknown>) => Promise<unknown>, private readonly one = false) {
    ws.on("error", () => ws.terminate());
    ws.once("close", () => {
      this.abort.abort();
      for (const p of this.pending.values()) p.reject(new Error("Merge connection closed"));
      this.pending.clear();
    });
    let started = false;
    ws.on("message", (raw, binary) => {
      try {
        const m: unknown = JSON.parse(raw.toString());
        if (binary || !object(m) || typeof m.id !== "number" || !Number.isSafeInteger(m.id)) throw new Error("Invalid merge frame");
        if (typeof m.success === "boolean") {
          const p = this.pending.get(m.id);
          if (!p) throw new Error("Unexpected merge reply");
          this.pending.delete(m.id);
          if (m.success) p.resolve(m.result);
          else p.reject(new Error(typeof m.message === "string" ? m.message : "Merge request refused"));
        } else if (typeof m.method === "string" && m.method.startsWith("hub.merge.") && object(m.payload) && !(one && started)) {
          started = true;
          void request(m.method, m.payload).then(result => this.reply(m.id, { success: true, result }), error => this.reply(m.id, {
            success: false, code: object(error) && typeof error.code === "string" ? error.code : "resource_unavailable", message: error instanceof Error ? error.message : String(error),
          }));
        } else throw new Error("Invalid merge request");
      } catch { ws.terminate(); }
    });
  }
  private reply(id: unknown, value: object) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    let body = JSON.stringify({ id, ...value });
    if (Buffer.byteLength(body) > MERGE_FRAME) body = JSON.stringify({ id, success: false, message: "Merge frame exceeds the size limit" });
    this.ws.send(body, () => { if (this.one) this.ws.close(1000); });
  }
  call(method: string, payload: object): Promise<unknown> {
    if (this.ws.readyState !== WebSocket.OPEN || this.pending.size >= 8) return Promise.reject(new Error("Merge link unavailable"));
    const id = ++this.next, body = JSON.stringify({ id, method, payload });
    if (Buffer.byteLength(body) > MERGE_FRAME) return Promise.reject(new Error("Merge frame exceeds the size limit"));
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(body, error => { if (error) this.ws.terminate(); }); });
  }
  close() { this.ws.terminate(); }
  static async open(peer: TrustedPeer, identity: PeerIdentity, signal: AbortSignal, receive: MergeLink["request"]) {
    signal.throwIfAborted();
    const url = new URL(MERGE_PATH, peer.endpoint); url.protocol = "wss:";
    const ws = new WebSocket(url, { handshakeTimeout: 10000, maxPayload: MERGE_FRAME, followRedirects: false,
      createConnection: peerConnection(peer.endpoint, identity, pin => { if (pin !== peer.fingerprint) throw new Error("Merge peer certificate changed"); }) });
    const stop = () => ws.terminate();
    signal.addEventListener("abort", stop, { once: true });
    ws.once("close", () => signal.removeEventListener("abort", stop));
    const link = new MergeLink(ws, receive);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
      ws.once("close", () => reject(new Error("Merge connection closed")));
    });
    return link;
  }
}
