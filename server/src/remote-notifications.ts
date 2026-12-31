import { validDesktopNotification } from "../../pi/extensions/shared/desktop-notification.mjs";
import { otherHosts, requireNetwork, type RegisteredHost } from "./network.js";
import { LocalClient } from "./local-client.js";
import { identifier } from "./host-commands.js";
import { object } from "./pi-records.js";
import type { OriginNotification } from "./host-owner.js";

type Follower = {
  target: RegisteredHost;
  abort: AbortController;
  client?: LocalClient;
  connecting: boolean;
  retryAt: number;
  attempts: number;
  error?: string;
};

/** One consumer per local server, independent of frontend attachments or controllers. */
export class RemoteNotifications {
  private readonly followers = new Map<string, Follower>();
  private readonly seen = new Set<string>();
  private timer?: NodeJS.Timeout;
  private registryError?: string;

  constructor(private readonly onNotification: (event: OriginNotification) => void, private readonly sourceRoot: string) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.refresh(), 1000);
    this.refresh();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const follower of this.followers.values()) this.close(follower);
    this.followers.clear();
  }

  private close(follower: Follower): void {
    follower.abort.abort();
    follower.client?.close();
  }

  private current(follower: Follower): boolean {
    return !!this.timer && this.followers.get(follower.target.key) === follower && !follower.abort.signal.aborted;
  }

  private report(host: string, message: string): void {
    console.error(JSON.stringify({ type: "remote_notification_error", host, message }));
  }

  private refresh(): void {
    let targets: RegisteredHost[];
    try {
      targets = otherHosts(requireNetwork(this.sourceRoot)).filter((host) => host.enabled);
      this.registryError = undefined;
    } catch (error) {
      // Invalid configuration must revoke existing subscriptions, not leave stale targets active.
      for (const follower of this.followers.values()) this.close(follower);
      this.followers.clear();
      const message = error instanceof Error ? error.message : "Invalid host registry";
      if (message !== this.registryError) this.report("registry", message);
      this.registryError = message;
      return;
    }
    for (const [key, follower] of this.followers) {
      const target = targets.find((target) => target.key === key);
      if (!target || target.fingerprint !== follower.target.fingerprint || target.remote !== follower.target.remote) {
        this.close(follower);
        this.followers.delete(key);
      }
    }
    for (const target of targets) {
      let follower = this.followers.get(target.key);
      if (!follower) {
        follower = { target, abort: new AbortController(), connecting: false, retryAt: 0, attempts: 0 };
        this.followers.set(target.key, follower);
      }
      follower.target = target; // Alias edits do not require reconnecting.
      if (!follower.client && !follower.connecting && Date.now() >= follower.retryAt) void this.connect(follower);
    }
  }

  private async connect(follower: Follower): Promise<void> {
    follower.connecting = true;
    let failed = false;
    let identity: { hostId: string; serviceEpoch: string } | undefined;
    const fail = (error: Error): void => {
      if (failed || !this.current(follower)) return;
      failed = true;
      follower.client?.close();
      follower.client = undefined;
      follower.retryAt = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(follower.attempts++, 5));
      if (follower.error !== error.message) this.report(follower.target.alias, error.message);
      follower.error = error.message;
    };
    try {
      const { client, hello } = await LocalClient.openRemote(this.sourceRoot, follower.target.hostId, (record) => {
        if (!this.current(follower) || failed) return;
        if (record.type === "disconnected") { fail(new Error(String(record.message))); return; }
        if (record.type !== "desktop_notification") return;
        const event = record.notification;
        const threadId = object(event) ? event.threadId : undefined;
        const coordinated = object(event) && event.origin === "coordinator";
        if (!identity || !object(event) || event.hostId !== identity.hostId || event.serviceEpoch !== identity.serviceEpoch
          || !identifier(threadId) || !validDesktopNotification(event)) {
          fail(new Error("Invalid origin notification"));
          return;
        }
        const key = JSON.stringify([identity.hostId, identity.serviceEpoch, event.id]);
        if (this.seen.has(key)) return;
        this.seen.add(key);
        if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!);
        // Separate consumers only; never republish into the owner's origin feed.
        this.onNotification({ id: event.id, kind: event.kind, title: event.title,
          body: `${follower.target.alias}\n${event.body}`, hostId: identity.hostId,
          serviceEpoch: identity.serviceEpoch, threadId, ...(coordinated ? { origin: "coordinator" as const } : {}) });
      }, follower.abort.signal);
      if (!this.current(follower) || failed) { client.close(); return; }
      follower.client = client;
      if (!identifier(hello.hostId) || !identifier(hello.serviceEpoch)
        || !(hello.capabilities as unknown[]).includes("notifications.subscribe")) {
        throw new Error("Remote server does not support notification subscriptions; update and restart it");
      }
      identity = { hostId: hello.hostId, serviceEpoch: hello.serviceEpoch };
      const deadline = setTimeout(() => client.close(), 10000);
      let result: unknown;
      try { result = await client.request("notifications.subscribe"); }
      finally { clearTimeout(deadline); }
      if (!object(result) || result.hostId !== identity.hostId || result.serviceEpoch !== identity.serviceEpoch) {
        throw new Error("Invalid notification subscription identity");
      }
      if (!failed) { follower.attempts = 0; follower.error = undefined; }
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Notification subscription failed"));
    } finally {
      follower.connecting = false;
    }
  }
}
