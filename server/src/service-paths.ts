import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const endpoint = (root: string): string => join(root, "service.sock");
export const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
/** Mentions --root only for a non-default profile. */
export const serverCommand = (root: string, action: string): string =>
  `ubipi server ${action}`
  + (root === defaultRoot() ? "" : ` --root ${shellQuote(root)}`);
/** `start` in a terminal offers recovery when the last server didn't shut down cleanly. */
export const recoverySteps = (root: string, port?: number): string => `To recover, run in a terminal: ${startCommand(root, port)}`;
export const startCommand = (root: string, port?: number): string => serverCommand(root, port === undefined ? "start" : `start --port ${port}`);
/** For a live server with work it couldn't confirm stopped. The reader may be on another host. */
export const forcedRestart = (root: string): string =>
  `run on ${hostname()}: ${serverCommand(root, "restart --force")} (this interrupts active work)`;
export const applicationRoot = (): string => fileURLToPath(new URL("../../", import.meta.url));
// Service profiles are HOME-based, independent of XDG_STATE_HOME; --root is explicit.
export const defaultRoot = (): string => join(homedir(), ".local/state/ubipi/service");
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
export async function serviceInstallation(appRoot: string): Promise<{
  owner: string; application: string; versions?: string;
}> {
  const root = await realpath(appRoot);
  let managed = true;
  try { await readFile(join(root, ".ubipi-install"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; managed = false; }
  const versions = dirname(root);
  if (!managed || !versions.endsWith("/versions")) return { owner: root, application: root };
  const installation = dirname(versions);
  const application = join(installation, "current");
  if (dirname(await realpath(application)) !== versions) throw new Error("Selected runtime is outside its installation");
  return { owner: installation, application, versions };
}
export function requireNode(): void {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || major === 22 && minor < 19) throw new Error("Service/bridge requires Node >=22.19.0");
}
