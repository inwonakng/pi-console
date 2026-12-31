import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { accessGeneration, onAccessInvalidated } from "./access-state";
import { requestPermission } from "./permissions";
import { PROJECT_ROLE } from "./project-tools.mjs";
import { REMOTE_BASH_CANCEL, REMOTE_BASH_REQUEST, REMOTE_BASH_TIMEOUT, remoteBashCommand, remoteBashHost, remoteBashResult, type RemoteBashResult } from "./remote-bash-wire.mjs";
import { serviceRuntimeId } from "./service-ui";

export async function runRemoteBash(ctx: ExtensionContext, params: Record<string, unknown>, signal?: AbortSignal): Promise<RemoteBashResult> {
  const runtimeId = serviceRuntimeId(ctx);
  const generation = accessGeneration();
  const available = () => runtimeId && serviceRuntimeId(ctx) === runtimeId && !process.env.UBIPI_SPAWN_AGENT
    && !process.env.UBIPI_SIDE_AGENT && !process.env[PROJECT_ROLE] && accessGeneration() === generation;
  if (!available()) throw new Error("Remote Bash requires an eligible service-managed thread");
  const { host, command, timeout = REMOTE_BASH_TIMEOUT } = params;
  if (Object.keys(params).some(key => !["host", "command", "timeout", "background"].includes(key))
    || (params.background !== undefined && params.background !== false)) {
    throw new Error("Remote Bash is foreground only and accepts no local sandbox options");
  }
  if (!remoteBashHost(host) || !remoteBashCommand(command, timeout)) throw new Error("Invalid remote Bash alias, command or timeout");
  const preview = { text: command as string, filetype: "sh" };
  // Before the broker prepares a connection: its deadlines must not run while the user decides.
  const authorization = await requestPermission(ctx, { kind: "remote", scope: host }, "bash", preview, () => {}, true, { modelPreview: preview });
  const id = randomUUID();
  const wait = new AbortController();
  const runtimeSignal = ctx.signal;
  const cancelled = () => {
    if (wait.signal.aborted) return;
    wait.abort();
    ctx.ui.setStatus(REMOTE_BASH_CANCEL, JSON.stringify({ id, runtimeId }));
  };
  const off = onAccessInvalidated(cancelled);
  signal?.addEventListener("abort", cancelled, { once: true });
  if (runtimeSignal !== signal) runtimeSignal?.addEventListener("abort", cancelled, { once: true });
  const check = () => {
    if (wait.signal.aborted || signal?.aborted || runtimeSignal?.aborted || !available()) throw new Error("Remote Bash cancelled or access mode changed");
  };
  const request = async (payload: Record<string, unknown>, deadline: number): Promise<unknown> => {
    // No await between the live authority check and entering the private RPC channel.
    check();
    const response = await ctx.ui.input(REMOTE_BASH_REQUEST + JSON.stringify({ ...payload, id, runtimeId }), undefined, { signal: wait.signal, timeout: deadline });
    check();
    if (response === undefined) throw new Error("Remote Bash broker did not confirm the request; do not retry automatically");
    const envelope = JSON.parse(response);
    if (typeof envelope?.error === "string") throw new Error(envelope.error);
    return envelope?.result;
  };
  try {
    if (await request({ stage: "prepare", host }, 12000) !== true) throw new Error("Invalid remote Bash broker response");
    await authorization.validate();
    const result = await request({ stage: "run", command, timeout }, Number(timeout) * 1000 + 18000);
    if (!remoteBashResult(result)) throw new Error("Invalid remote Bash result; execution outcome is unknown");
    return result;
  } finally {
    off();
    signal?.removeEventListener("abort", cancelled);
    runtimeSignal?.removeEventListener("abort", cancelled);
    // Idempotent; also retires a prepared or orphaned transport if the dialog expired.
    cancelled();
  }
}
