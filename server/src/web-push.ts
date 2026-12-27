import { ECDH, createECDH } from "node:crypto";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import webpush, { type PushSubscription, type VapidKeys } from "web-push";
import { privateJson, replacePrivateJson } from "./catalog-storage.js";
import { notificationSessionKey, validNotificationSessionKey } from "./desktop-notifications.js";
import { identifier } from "./host-commands.js";
import { object } from "./pi-records.js";
import type { OriginNotification } from "./host-owner.js";
import type { BrowserDevices } from "./browser-devices.js";

const MAX_SUBSCRIPTIONS = 32;
const STORAGE_LIMIT = 256 * 1024;
type Device = { browserId: string; subscription: PushSubscription; sessions: string[] };

function pushEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4096) return false;
  try {
    const url = new URL(value);
    // Subscription URLs supplied by a device must not allow arbitrary HTTP requests.
    // web-push uses Node's legacy URL parser. Reject noncanonical URLs so its
    // authority cannot differ (e.g. an encoded dot hiding an internal IP).
    return url.href === value && url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash
      && (url.hostname === "fcm.googleapis.com" || url.hostname.endsWith(".push.apple.com")
        || url.hostname.endsWith(".push.services.mozilla.com"));
  } catch { return false; }
}
function key(value: unknown, length: number): value is string {
  return typeof value === "string" && /^[\w-]+={0,2}$/.test(value) && Buffer.from(value, "base64url").length === length;
}
function subscription(value: unknown): PushSubscription {
  if (!object(value) || !pushEndpoint(value.endpoint) || !object(value.keys)
    || !key(value.keys.p256dh, 65) || !key(value.keys.auth, 16)) throw new Error("Invalid push subscription");
  try { ECDH.convertKey(Buffer.from(value.keys.p256dh, "base64url"), "prime256v1"); }
  catch { throw new Error("Invalid push subscription key"); }
  return { endpoint: value.endpoint, keys: { p256dh: value.keys.p256dh, auth: value.keys.auth } };
}
function report(code: string): void {
  // Never log subscription capability URLs, keys, or message contents.
  console.error(JSON.stringify({ type: "web_push_error", code }));
}

export class WebPushNotifications {
  private devices = new Map<string, Device>();
  private writes: Promise<void> = Promise.resolve();
  private deliveries: Promise<void> = Promise.resolve();
  private readonly seen = new Set<string>();
  private pending = 0;
  private stopped = false;
  private constructor(private readonly root: string, private readonly hostId: string, private readonly keys: VapidKeys,
    private readonly browsers: BrowserDevices) {}

  static async open(root: string, hostId: string, browsers: BrowserDevices): Promise<WebPushNotifications> {
    let stored: unknown;
    try { stored = await privateJson(join(root, "web-push.json"), STORAGE_LIMIT); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (stored === undefined) {
      const result = new WebPushNotifications(root, hostId, webpush.generateVAPIDKeys(), browsers);
      await result.save(result.devices);
      return result;
    }
    if (!object(stored) || (stored.version !== 1 && stored.version !== 2) || stored.hostId !== hostId
      || !key(stored.publicKey, 65) || !key(stored.privateKey, 32)
      || !Array.isArray(stored.devices) || stored.devices.length > MAX_SUBSCRIPTIONS) throw new Error("Invalid web-push.json");
    const signer = createECDH("prime256v1");
    signer.setPrivateKey(Buffer.from(stored.privateKey, "base64url"));
    if (!signer.getPublicKey().equals(Buffer.from(stored.publicKey, "base64url"))) throw new Error("Invalid Web Push signing keys");
    const result = new WebPushNotifications(root, hostId, { publicKey: stored.publicKey, privateKey: stored.privateKey }, browsers);
    if (stored.version === 2) for (const value of stored.devices) {
      if (!object(value) || !identifier(value.browserId) || !Array.isArray(value.sessions)
        || !value.sessions.every(validNotificationSessionKey)) throw new Error("Invalid Web Push device or sessions");
      const device = { browserId: value.browserId, subscription: subscription(value.subscription), sessions: value.sessions };
      if (result.devices.has(device.subscription.endpoint)) throw new Error("Duplicate Web Push device");
      if (browsers.active(device.browserId)) result.devices.set(device.subscription.endpoint, device);
    }
    // Older registrations have no approved device. Leave them inert until a new device subscribes.
    if (stored.version === 2 && result.devices.size !== stored.devices.length) await result.save(result.devices);
    return result;
  }

  get publicKey(): string { return this.keys.publicKey; }
  private status(endpoint: string, browserId: string): { enabled: boolean; sessions: string[] } {
    const device = this.devices.get(endpoint);
    return device?.browserId === browserId ? { enabled: true, sessions: device.sessions } : { enabled: false, sessions: [] };
  }

  private async subscribe(value: unknown, browserId: string): Promise<string> {
    const push = subscription(value);
    await this.change(devices => {
      const previous = devices.get(push.endpoint);
      if (previous && previous.browserId !== browserId) throw new Error("Subscription belongs to another device");
      if (!previous && devices.size >= MAX_SUBSCRIPTIONS) throw new Error("Web Push device limit reached");
      devices.set(push.endpoint, { browserId, subscription: push, sessions: previous?.sessions ?? [] });
    }, browserId);
    return push.endpoint;
  }
  private async setSession(endpoint: string, browserId: string, session: string, enabled: boolean): Promise<void> {
    await this.change(devices => {
      const device = devices.get(endpoint);
      if (device?.browserId !== browserId) return;
      if (device.sessions.includes(session) === enabled) return;
      const sessions = enabled ? [...device.sessions, session] : device.sessions.filter(key => key !== session);
      devices.set(endpoint, { ...device, sessions });
    }, browserId);
  }
  private async unsubscribe(endpoint: string, browserId: string): Promise<void> {
    await this.change(devices => { if (devices.get(endpoint)?.browserId === browserId) devices.delete(endpoint); }, browserId);
  }
  forgetDevice(id: string): void {
    void this.change(devices => {
      for (const [endpoint, device] of devices) if (device.browserId === id) devices.delete(endpoint);
    }).catch(() => report("device_cleanup_failed"));
  }
  close(): void { this.stopped = true; }

  async handle(request: IncomingMessage, response: ServerResponse, browserId: string): Promise<void> {
    const reply = (status: number, value: unknown) => {
      const body = JSON.stringify(value);
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Connection: "close" });
      response.end(body);
    };
    if (request.url === "/v1/push" && request.method === "GET") { reply(200, { publicKey: this.publicKey }); return; }
    if (!(request.url === "/v1/push/status" && request.method === "POST")
      && !(request.url === "/v1/push/subscription" && ["POST", "DELETE"].includes(request.method ?? ""))
      && !(request.url === "/v1/push/session" && request.method === "PUT")) {
      reply(405, { error: "Unsupported push settings method." }); return;
    }
    if (request.headers["content-type"]?.split(";", 1)[0].trim() !== "application/json") {
      reply(415, { error: "Push settings require JSON." }); return;
    }
    let value: unknown;
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        request.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 8192) { reject(new Error("Push settings body too large")); return; }
          chunks.push(chunk);
        });
        request.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        request.once("error", reject);
        request.once("aborted", () => reject(new Error("Push settings request aborted")));
      });
      value = JSON.parse(body);
      if (!object(value)) throw new Error("Invalid push settings");
      if (request.method === "POST" && request.url === "/v1/push/subscription") subscription(value.subscription);
      else if (!pushEndpoint(value.endpoint)) throw new Error("Invalid push endpoint");
      if (request.url === "/v1/push/session" && (!identifier(value.hostId) || !identifier(value.sessionId) || typeof value.enabled !== "boolean")) {
        throw new Error("Invalid push session preference");
      }
    } catch { reply(400, { error: "Invalid push settings request." }); return; }
    try {
      const data = value as Record<string, unknown>;
      const endpoint = data.endpoint as string;
      const stillAuthorized = () => this.browsers.active(browserId);
      if (!stillAuthorized()) { reply(401, {}); return; }
      if (request.url === "/v1/push/session") {
        await this.setSession(endpoint, browserId, notificationSessionKey(data.hostId as string, data.sessionId as string), data.enabled as boolean);
      } else if (request.url === "/v1/push/subscription") {
        if (request.method === "POST") {
          const registered = await this.subscribe(data.subscription, browserId);
          if (stillAuthorized()) reply(200, this.status(registered, browserId));
          else reply(401, {});
          return;
        }
        await this.unsubscribe(endpoint, browserId);
      }
      if (!stillAuthorized()) reply(401, {});
      else reply(200, this.status(endpoint, browserId));
    } catch {
      if (!this.browsers.active(browserId)) reply(401, {});
      else { report("subscription_update_failed"); reply(503, { error: "Could not save push settings. Check the service log and device limit." }); }
    }
  }

  publish(event: OriginNotification): void {
    if (this.stopped || !this.devices.size) return;
    const id = JSON.stringify([event.hostId, event.serviceEpoch, event.id]);
    if (this.seen.has(id)) return;
    this.seen.add(id);
    if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!);
    const session = notificationSessionKey(event.hostId, event.sessionId);
    // Snapshot opt-ins now so subscribing can't deliver earlier queued events.
    const recipients = [...this.devices.values()].filter(device => this.browsers.active(device.browserId) && device.sessions.includes(session));
    if (!recipients.length) return;
    if (this.pending >= 64) { report("delivery_queue_full"); return; }
    // Keep the encrypted record below push services' 4 KiB payload limit,
    // including JSON escaping and multibyte session titles/directories.
    let body = event.body.slice(0, 8192);
    const payload = () => JSON.stringify({ title: event.title, body,
      tag: `${event.hostId}:${event.id}`, path: `/#sessions/${event.hostId}/${event.sessionId}` });
    while (Buffer.byteLength(payload()) > 3000) body = body.slice(0, Math.floor(body.length / 2));
    const message = payload();
    this.pending++;
    this.deliveries = this.deliveries.then(async () => {
      if (this.stopped) return;
      await Promise.all(recipients.map(async device => {
        const current = this.devices.get(device.subscription.endpoint);
        if (this.stopped || !this.browsers.active(device.browserId) || current?.subscription !== device.subscription || !current.sessions.includes(session)) return;
        try {
          await webpush.sendNotification(device.subscription, message, { TTL: 3600, urgency: "high", timeout: 10000,
            vapidDetails: { ...this.keys, subject: "https://github.com/inwonakng/pi-console" } });
        } catch (error) {
          const status = object(error) ? error.statusCode : undefined;
          if (status === 404 || status === 410) {
            await this.change(devices => {
              if (devices.get(device.subscription.endpoint)?.subscription === device.subscription) devices.delete(device.subscription.endpoint);
            });
          } else report(typeof status === "number" ? `push_http_${status}` : "push_delivery_failed");
        }
      }));
    }).catch(() => report("push_delivery_failed")).finally(() => { this.pending--; });
  }

  private change(update: (devices: Map<string, Device>) => void, browserId?: string): Promise<void> {
    const task = this.writes.then(async () => {
      if (this.stopped || (browserId && !this.browsers.active(browserId))) throw new Error("Web Push device unavailable");
      const next = new Map([...this.devices].filter(([, device]) => this.browsers.active(device.browserId)));
      update(next);
      if (next.size === this.devices.size && [...next].every(([endpoint, device]) => this.devices.get(endpoint) === device)) return;
      await this.save(next);
      this.devices = next;
    });
    this.writes = task.catch(() => undefined);
    return task;
  }
  private save(devices: Map<string, Device>): Promise<void> {
    return replacePrivateJson(join(this.root, "web-push.json"),
      { version: 2, hostId: this.hostId, ...this.keys, devices: [...devices.values()] }, STORAGE_LIMIT);
  }
}
