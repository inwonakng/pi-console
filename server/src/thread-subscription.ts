import type { OwnedThreadPatch, OwnedThreadSnapshot, OwnedThreadUpdate } from "./host-owner.js";

/** Owner-internal pull stream. The owner decides whether a detached view
 * leaves accepted work running or releases an unused provisional process. */
export class ThreadSubscription {
  private queue: string[] = [];
  private bytes = 0;
  private waiting?: { resolve: (update: OwnedThreadUpdate) => void; reject: (error: Error) => void };
  private failure?: Error;
  private resolveClosed!: (reason: Error) => void;
  /** Independent of next()/socket writes, so a dropped backpressured view can be evicted. */
  readonly closed = new Promise<Error>((resolve) => { this.resolveClosed = resolve; });

  constructor(readonly attachmentId: string, readonly snapshot: OwnedThreadSnapshot | OwnedThreadPatch, private readonly detached: () => void,
    private readonly filter: (update: OwnedThreadUpdate) => OwnedThreadUpdate = (update) => update) {}

  next(): Promise<OwnedThreadUpdate> {
    if (this.failure) return Promise.reject(this.failure);
    const line = this.queue.shift();
    if (line !== undefined) {
      this.bytes -= Buffer.byteLength(line);
      return Promise.resolve(this.filter(JSON.parse(line) as OwnedThreadUpdate));
    }
    if (this.waiting) return Promise.reject(new Error("Only one subscription read may be pending"));
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; });
  }

  close(): void { this.drop(new Error("Thread subscription detached")); }

  /** Called synchronously by the owner; no viewer callback runs in its reducer. */
  push(line: string): void {
    if (this.failure) return;
    const waiting = this.waiting;
    if (waiting) {
      this.waiting = undefined;
      waiting.resolve(this.filter(JSON.parse(line) as OwnedThreadUpdate));
    } else {
      const bytes = Buffer.byteLength(line);
      if (this.queue.length >= 256 || this.bytes + bytes > 8 * 1024 * 1024) {
        this.drop(Object.assign(new Error("Thread viewer fell behind; resubscribe with a fresh snapshot"), { code: "slow_viewer" }));
        return;
      }
      this.queue.push(line);
      this.bytes += bytes;
    }
  }

  private drop(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.resolveClosed(error);
    this.queue = [];
    this.bytes = 0;
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.reject(error);
    this.detached();
  }
}
