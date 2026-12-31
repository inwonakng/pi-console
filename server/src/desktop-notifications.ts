import { join } from "node:path";
import { deliverDesktopNotification } from "../../pi/extensions/shared/desktop-notification.mjs";
import { privateJson, replacePrivateJson } from "./catalog-storage.js";
import { identifier } from "./host-commands.js";
import { object } from "./pi-records.js";
import type { OriginNotification } from "./host-owner.js";

const LIMIT = 256 * 1024;
/** These threads report to their coordinator, so they alert the user only after an explicit choice. */
const COORDINATOR_DEFAULT = false;
export const notificationThreadKey = (hostId: string, threadId: string): string => `${hostId}:${threadId}`;
export function validNotificationThreadKey(value: unknown): value is string {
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
    if (!object(stored) || !Object.entries(stored).every(([key, value]) => validNotificationThreadKey(key) && typeof value === "boolean")) {
      throw new Error("Invalid desktop-notifications.json");
    }
    result.overrides = stored as Record<string, boolean>;
    return result;
  }

  preferences(): { defaultEnabled: boolean; coordinatorDefaultEnabled: boolean; overrides: Record<string, boolean> } {
    return { defaultEnabled: this.defaultEnabled, coordinatorDefaultEnabled: COORDINATOR_DEFAULT, overrides: this.overrides };
  }

  private enabled(key: string, origin?: "coordinator"): boolean {
    return this.overrides[key] ?? (origin === "coordinator" ? COORDINATOR_DEFAULT : this.defaultEnabled);
  }

  toggle(hostId: string, threadId: string, origin?: "coordinator"): Promise<boolean> {
    const key = notificationThreadKey(hostId, threadId);
    const task = this.writes.then(async () => {
      const enabled = !this.enabled(key, origin);
      const next = { ...this.overrides, [key]: enabled };
      await replacePrivateJson(this.path, next, LIMIT);
      this.overrides = next;
      return enabled;
    });
    this.writes = task.catch(() => undefined);
    return task;
  }

  publish(event: OriginNotification): void {
    if (!this.enabled(notificationThreadKey(event.hostId, event.threadId), event.origin)) return;
    const report = (message: string) => console.error(JSON.stringify({ type: "desktop_notification_error", message }));
    const sent = deliverDesktopNotification({ ...event, onError: error => report(error.message) });
    if (!sent && !this.missingNotifier) report("No local desktop notifier available");
    this.missingNotifier = !sent;
  }
}
