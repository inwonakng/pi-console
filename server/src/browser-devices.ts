import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { join } from "node:path";
import { privateJson, replacePrivateJson } from "./catalog-storage.js";
import { object } from "./pi-records.js";
import { CommandError } from "./session-commands.js";
import type { Channel } from "./session-catalog.js";

const MAX_PENDING = 8;
const MAX_MISSES = 5;
const MAX_DEVICES = 64;
const STORAGE_LIMIT = 64 * 1024;
const PAIR_MS = 5 * 60 * 1000;
const DEVICE_SECONDS = 180 * 24 * 60 * 60;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");

type Attempt = { approvalId: string; origin: string; codeDigest: string; expiresAt: number; name?: string };
export type BrowserDevice = { id: string; origin: string; name: string; expiresAt: number };
type StoredDevice = BrowserDevice & { tokenDigest: string };

// Use the browser-facing Host (including port), not proxy-supplied forwarded headers.
export function browserOrigin(host: string | undefined): string | undefined {
  if (!host || host.length > 255 || !/^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[1-9][0-9]{0,4})?$/.test(host)) return;
  try {
    const url = new URL(`https://${host}`);
    const authority = host.toLowerCase();
    if (url.host === authority || !url.port && `${url.host}:443` === authority) return url.origin;
  } catch { /* Invalid host or port. */ }
}

function validName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 80 && name === name.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name);
}

/** Only digests of claims, codes, and browser bearer tokens are kept. Pending approvals never survive restart. */
export class BrowserDevices {
  private readonly pending = new Map<string, Attempt>();
  private misses: number[] = [];
  private devices = new Map<string, StoredDevice>();
  private writes: Promise<void> = Promise.resolve();
  private constructor(private readonly path: string, private readonly channel: Channel, private readonly hostId: string) {}

  static async open(root: string, channel: Channel, hostId: string): Promise<BrowserDevices> {
    const path = join(root, "browser-devices.json");
    const result = new BrowserDevices(path, channel, hostId);
    let stored: unknown;
    try { stored = await privateJson(path, STORAGE_LIMIT); }
    catch (error) { if (object(error) && error.code === "ENOENT") return result; throw error; }
    if (!object(stored) || stored.version !== 1 || stored.channel !== channel || stored.hostId !== hostId
      || !Array.isArray(stored.devices) || stored.devices.length > MAX_DEVICES) throw new Error("Invalid browser-devices.json");
    const hashes = new Set<string>();
    for (const row of stored.devices) {
      if (!object(row) || typeof row.id !== "string" || !UUID.test(row.id) || result.devices.has(row.id)
        || typeof row.origin !== "string" || !row.origin.startsWith("https://") || browserOrigin(row.origin.slice(8)) !== row.origin
        || !validName(row.name) || typeof row.expiresAt !== "number" || !Number.isSafeInteger(row.expiresAt) || row.expiresAt <= 0
        || typeof row.tokenDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.tokenDigest) || hashes.has(row.tokenDigest)) {
        throw new Error("Invalid browser device");
      }
      hashes.add(row.tokenDigest);
      result.devices.set(row.id, row as StoredDevice);
    }
    return result;
  }

  private cookieName(origin: string): string {
    return `__Host-pi-${this.channel}-${digest(JSON.stringify([this.hostId, origin])).slice(0, 32)}`;
  }
  authorize(cookie: string | undefined, origin: string): BrowserDevice | undefined {
    if (!cookie) return;
    const prefix = `${this.cookieName(origin)}=`;
    const matches = cookie.split(";").map(part => part.trim()).filter(part => part.startsWith(prefix));
    if (matches.length !== 1) return;
    const secret = matches[0].slice(prefix.length);
    if (!TOKEN.test(secret)) return;
    const hash = digest(secret);
    for (const device of this.devices.values()) if (device.tokenDigest === hash && device.origin === origin && this.active(device.id)) return device;
  }
  active(id: string): boolean {
    return (this.devices.get(id)?.expiresAt ?? 0) > Date.now();
  }
  list(): BrowserDevice[] {
    return [...this.devices.values()].filter(device => this.active(device.id))
      .map(({ id, origin, name, expiresAt }) => ({ id, origin, name, expiresAt }));
  }

  start(origin: string): { claim: string; code: string; expiresAt: number } | undefined {
    const now = Date.now();
    for (const [key, attempt] of this.pending) if (attempt.expiresAt <= now) this.pending.delete(key);
    if (this.pending.size >= MAX_PENDING || this.list().length >= MAX_DEVICES) return;
    const claim = token();
    let code: string, codeDigest: string;
    do {
      code = String(randomInt(10000)).padStart(4, "0");
      codeDigest = digest(code);
    } while ([...this.pending.values()].some(attempt => attempt.codeDigest === codeDigest));
    const expiresAt = now + PAIR_MS;
    this.pending.set(digest(claim), { approvalId: randomUUID(), origin, codeDigest, expiresAt });
    return { claim, code, expiresAt };
  }
  preview(code: unknown): { origin: string; approvalId: string } {
    const now = Date.now();
    // Shared across local prompts and peer connections, including reconnects.
    this.misses = this.misses.filter(time => time + PAIR_MS > now);
    if (this.misses.length >= MAX_MISSES) throw new CommandError("command_limit", "Too many incorrect codes. Wait five minutes and get a new code.");
    const value = typeof code === "string" ? code.trim() : "";
    if (!/^\d{4}$/.test(value)) throw new CommandError("invalid_command", "Enter the four digits shown in the browser");
    const hash = digest(value);
    const attempt = [...this.pending.values()].find(item => item.codeDigest === hash && !item.name && item.expiresAt > now);
    if (!attempt) {
      this.misses.push(now);
      throw new CommandError("invalid_command", "Code expired, already used, or incorrect. Check the code and host in the browser.");
    }
    return { origin: attempt.origin, approvalId: attempt.approvalId };
  }
  approve(approvalId: unknown, name: unknown, origin: unknown, confirmed: unknown): void {
    // A delayed confirmation must not approve another browser that reused the short code.
    const attempt = [...this.pending.values()].find(item => item.approvalId === approvalId);
    if (!attempt || attempt.name || attempt.expiresAt <= Date.now()) throw new CommandError("invalid_command", "Pairing expired or already used. Get a new code.");
    if (!validName(name)) throw new CommandError("invalid_command", "Enter a device name of up to 80 characters without control characters");
    if (confirmed !== true || origin !== attempt.origin) throw new CommandError("invalid_command", "Confirm the browser origin and owner access");
    attempt.name = name;
  }
  async claim(claim: unknown, origin: string): Promise<"expired" | "pending" | { cookie: string }> {
    if (typeof claim !== "string" || !TOKEN.test(claim)) return "expired";
    const hash = digest(claim);
    const attempt = this.pending.get(hash);
    if (!attempt || attempt.origin !== origin || attempt.expiresAt <= Date.now()) return "expired";
    if (!attempt.name) return "pending";
    // Consume before the first await. Retrying a lost response needs approval again.
    this.pending.delete(hash);
    const secret = token();
    const device = { id: randomUUID(), name: attempt.name, origin, expiresAt: Date.now() + DEVICE_SECONDS * 1000, tokenDigest: digest(secret) };
    await this.change(devices => {
      if (devices.size >= MAX_DEVICES) throw new Error("Browser device limit reached");
      devices.set(device.id, device);
    });
    return { cookie: `${this.cookieName(origin)}=${secret}; Path=/; Max-Age=${DEVICE_SECONDS}; Secure; HttpOnly; SameSite=Strict` };
  }
  async revoke(id: unknown): Promise<string> {
    if (typeof id !== "string" || !UUID.test(id)) throw new CommandError("invalid_command", "Invalid browser device ID");
    await this.change(devices => {
      if (!devices.delete(id)) throw new CommandError("invalid_command", "Browser device is no longer enrolled");
    });
    return id;
  }
  private change(update: (devices: Map<string, StoredDevice>) => void): Promise<void> {
    const task = this.writes.then(async () => {
      const next = new Map([...this.devices].filter(([id]) => this.active(id)));
      update(next);
      await replacePrivateJson(this.path, { version: 1, channel: this.channel, hostId: this.hostId, devices: [...next.values()] }, STORAGE_LIMIT);
      this.devices = next;
    });
    this.writes = task.catch(() => undefined);
    return task;
  }
}
