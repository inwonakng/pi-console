import { join } from "node:path";
import { deliverDesktopNotification } from "../../pi/extensions/shared/desktop-notification.mjs";
import { privateJson, replacePrivateJson } from "./catalog-storage.js";
import { identifier } from "./host-commands.js";
import { object } from "./pi-records.js";
import type { OriginNotification } from "./host-owner.js";

const LIMIT = 256 * 1024;
export const notificationSessionKey = (hostId: string, sessionId: string): string => `${hostId}:${sessionId}`;
export function validNotificationSessionKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = value.split(":");
  return parts.length === 2 && parts.every(identifier);
}

export class DesktopNotifications {
  private overrides: Record<string, boolean> = {};
  private writes: Promise<unknown> = Promise.resolve();
  private missingNotifier = false;
  private constructor(private readonly path: string, private readonly defaultEnabled: boolean) {}

  static async open(root: string, defaultEnabled: boolean): Promise<DesktopNotifications> {
    const result = new DesktopNotifications(join(root, "desktop-notifications.json"), defaultEnabled);
    let stored: unknown;
    try { stored = await privateJson(result.path, LIMIT); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
      throw error;
    }
    if (!object(stored) || !Object.entries(stored).every(([key, value]) => validNotificationSessionKey(key) && typeof value === "boolean")) {
      throw new Error("Invalid desktop-notifications.json");
    }
    result.overrides = stored as Record<string, boolean>;
    return result;
  }

  preferences(): { defaultEnabled: boolean; overrides: Record<string, boolean> } {
    return { defaultEnabled: this.defaultEnabled, overrides: this.overrides };
  }

  toggle(hostId: string, sessionId: string): Promise<boolean> {
    const key = notificationSessionKey(hostId, sessionId);
    const task = this.writes.then(async () => {
      const enabled = !(this.overrides[key] ?? this.defaultEnabled);
      const next = { ...this.overrides, [key]: enabled };
      await replacePrivateJson(this.path, next, LIMIT);
      this.overrides = next;
      return enabled;
    });
    this.writes = task.catch(() => undefined);
    return task;
  }

  publish(event: OriginNotification): void {
    if (!(this.overrides[notificationSessionKey(event.hostId, event.sessionId)] ?? this.defaultEnabled)) return;
    const report = (message: string) => console.error(JSON.stringify({ type: "desktop_notification_error", message }));
    const sent = deliverDesktopNotification({ ...event, onError: error => report(error.message) });
    if (!sent && !this.missingNotifier) report("No local desktop notifier available");
    this.missingNotifier = !sent;
  }
}
