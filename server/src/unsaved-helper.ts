import { join } from "node:path";
import { PiProcess, type PiExit } from "./pi-process.js";
import type { HostResources } from "./host-resources.js";
import { forcedRestart } from "./service-paths.js";

const MAX_BYTES = 1024 * 1024;

/** Its processes were not confirmed finished. */
export class HelperUnresolved extends Error {
  constructor(root: string, cause: unknown) {
    super(`A background ubipi process may still be running. To recover, ${forcedRestart(root)}`, { cause });
  }
}

type HelperRun = {
  /** `pi/scripts/<name>.ts` registers `/ubipi-<name>` and answers once with the status `ubipi-<name>-result`. */
  name: "host-options" | "thread-report" | "repo-description";
  argument: string;
  deadlineMs: number;
  cwd?: string;
  /** The thread whose trust decision applies in `cwd`. Pi does not open it. */
  sessionFile?: string;
  ignoreProject?: boolean;
  provider?: string;
  model?: string;
  signal?: AbortSignal;
  assertExecutionAllowed: () => void;
};

/** Run one fixed command in a normally initialized, unsaved Pi process. */
export async function runHelper(resources: HostResources, environment: NodeJS.ProcessEnv,
  { name, argument, deadlineMs, cwd = resources.root, sessionFile, ignoreProject, provider, model, signal, assertExecutionAllowed }: HelperRun): Promise<unknown> {
  signal?.throwIfAborted();
  const command = `ubipi-${name}`;
  let value: unknown;
  let received = false;
  const helper = new PiProcess({ binary: resources.binary, appRoot: resources.appRoot, cwd,
    sessionDirectory: join(resources.root, "sessions"), workspaceRoot: join(resources.root, "workspaces"),
    session: sessionFile ? { file: sessionFile } : { id: name }, environment, provider, model, helper: name, ignoreProject,
    assertExecutionAllowed, onExit: () => {}, onEvent: event => {
      if (event.type !== "extension_ui_request" || event.method !== "setStatus" || event.statusKey !== `${command}-result`) return;
      if (received || typeof event.statusText !== "string" || Buffer.byteLength(event.statusText) > MAX_BYTES) {
        throw new Error("Invalid helper result");
      }
      received = true;
      value = JSON.parse(event.statusText);
    } });
  const stop = () => { void helper.stop(); };
  const deadline = setTimeout(stop, deadlineMs);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await helper.ready();
    const commands = await helper.request({ type: "get_commands" });
    if (commands.command !== "get_commands" || !commands.data.commands.some(({ name: registered, source, sourceInfo }) => registered === command
      && source === "extension" && sourceInfo?.path === join(resources.appRoot, "pi", "scripts", `${name}.ts`))) {
      throw new Error("Missing fixed helper capability");
    }
    const response = await helper.request({ type: "prompt", message: `/${command} ${argument}` });
    if (response.command !== "prompt" || response.data.disposition !== "handled" || !received) throw new Error("Missing helper result");
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", stop);
    let exit: PiExit;
    try {
      exit = await helper.stop();
      if (exit.descendantsUnresolved) throw new Error("Unresolved descendants");
    } catch (error) { throw new HelperUnresolved(resources.root, error); }
    if (exit.error) throw new Error("The helper process failed");
  }
  return value;
}
