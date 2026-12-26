import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Channel } from "./session-catalog.js";

export const endpoint = (root: string): string => join(root, "service.sock");
export const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
/** Mentions --root only for a non-default profile. */
export const serverCommand = (channel: Channel, root: string, action: string): string =>
  `${channel === "dev" ? "pi-console-dev" : "pi-console"} server ${action}`
  + (root === defaultRoot(channel) ? "" : ` --root ${shellQuote(root)}`);
export const reconcileCommand = (channel: Channel, root: string): string => serverCommand(channel, root, "reconcile");
export const migrateCommand = (channel: Channel, root: string): string => serverCommand(channel, root, "migrate-projects");
export const applicationRoot = (): string => fileURLToPath(new URL("../../", import.meta.url));
// Service profiles are HOME-based, independent of XDG_STATE_HOME; --root is explicit.
export const defaultRoot = (channel: Channel): string => join(homedir(), ".local/state/pi-console/service", channel);
// Managed snapshot names carry the full commit even on older servers. The
// service build ID includes local paths and cannot be compared across hosts.
export function snapshotCommit(appRoot: unknown): string | undefined {
  if (typeof appRoot !== "string") return;
  return appRoot.match(/\/versions\/([0-9a-f]{40})(?:-(?:full|server-only)-[a-zA-Z0-9]{6})?\/?$/)?.[1];
}
export async function serviceBuild(appRoot = applicationRoot()): Promise<string> {
  const root = await realpath(join(appRoot, "server/dist"));
  const hash = createHash("sha256").update(root);
  for (const file of (await readdir(root)).filter((file) => file.endsWith(".js")).sort()) hash.update(file).update(await readFile(join(root, file)));
  return `sha256:${hash.digest("hex")}`;
}
/** Snapshots belong to their installation. An unpackaged checkout owns only itself. */
export async function serviceInstallation(appRoot: string, channel: Channel): Promise<{
  owner: string; application: string; versions?: string;
}> {
  const root = await realpath(appRoot);
  let marker: string | undefined;
  try { marker = await readFile(join(root, ".pi-console-install"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const markerChannel = marker === undefined ? "dev" : marker.match(/^channel=(.+)$/m)?.[1];
  if (!markerChannel) throw new Error(`Missing installation channel: ${root}`);
  if (markerChannel !== channel) throw new Error(`This ${markerChannel} runtime cannot administer the ${channel} channel`);
  const versions = dirname(root);
  if (marker === undefined || !versions.endsWith("/versions")) return { owner: `${channel}:${root}`, application: root };
  const installation = dirname(versions);
  const application = join(installation, "current");
  if (dirname(await realpath(application)) !== versions) throw new Error("Selected runtime is outside its installation");
  return { owner: `${channel}:${installation}`, application, versions };
}
export function requireNode(): void {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || major === 22 && minor < 19) throw new Error("Service/bridge requires Node >=22.19.0");
}
