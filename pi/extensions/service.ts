import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerServiceHistory } from "./shared/service-history";
import { registerServiceOperation } from "./shared/service-operation";
import { createSessionHandoff, finishWorkspaceHandoff, type PreparedHandoff } from "./shared/session-handoff";
import { assertManagedResources } from "../scripts/managed-process.mjs";
import { startServiceRuntime, stopServiceRuntime } from "./shared/service-ui";
import { initializeModelReadiness, modelReady, recordModelSelection } from "./shared/model-readiness";
import { registerFirstModelOutputTimeout } from "./shared/first-model-output";

/** Extra lifecycle status for service-owned RPC processes; ordinary Pi is unchanged. */
export default function serviceExtension(pi: ExtensionAPI): void {
  if (process.env.UBIPI_SERVICE !== "1") return;
  registerFirstModelOutputTimeout(pi);
  pi.on("before_agent_start", event => {
    event.systemPromptOptions.promptGuidelines.push("ubipi renders HTML previews in assistant responses. Use the html-preview skill when a visual would communicate more clearly than text.");
  });
  registerServiceHistory(pi);
  pi.on("session_before_switch", (_event, ctx) => {
    try { assertManagedResources(); }
    catch (error) { ctx.ui.notify(String(error), "error"); return { cancel: true }; }
  });
  const lifetime = new AbortController();
  let aborted: boolean | undefined;
  pi.on("agent_settled", event => { aborted = event.aborted; });
  let prepared: { invocationId: string; result: PreparedHandoff } | undefined;
  registerServiceOperation(pi, "thread.handoff", async ({ instructions }, ctx, { invocationId }) => {
    prepared = undefined;
    aborted = undefined;
    const result = await createSessionHandoff(pi.sendMessage, ctx, instructions, invocationId, lifetime.signal, () => aborted);
    if (!result || "refusal" in result) return result;
    if (result.workspaceId) prepared = { invocationId, result };
    const { sessionFile, cwd, workspaceId } = result;
    return { sessionFile, cwd, workspaceId };
  });
  registerServiceOperation(pi, "thread.handoff-finish", async (_payload, ctx, { invocationId }) => {
    const destination = prepared;
    prepared = undefined;
    if (!destination || destination.invocationId !== invocationId || lifetime.signal.aborted || aborted) return;
    return finishWorkspaceHandoff(ctx, destination.result);
  });
  let initialized = false;
  pi.on("session_start", async (_event, ctx) => {
    if (!initialized) {
      initialized = true;
      await initializeModelReadiness(pi, ctx, lifetime.signal);
    }
    if (lifetime.signal.aborted) return;
    startServiceRuntime(ctx);
    if (!modelReady(ctx)) ctx.ui.notify("Model unavailable. Select the intended model before continuing; no prompt was replayed.", "error");
  });
  pi.on("model_select", (_event, ctx) => recordModelSelection(ctx));
  pi.on("session_shutdown", () => { lifetime.abort(); stopServiceRuntime(); });
}
