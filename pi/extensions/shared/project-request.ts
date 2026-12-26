import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { serviceManaged } from "./service-ui";
import { WORKER_REQUEST } from "./team.mjs";

/** Ask this host's service about the session's project. It knows the calling session from the process that asks. */
export async function projectRequest<T>(ctx: ExtensionContext, call: string, params: unknown = {}, requestId?: string, signal?: AbortSignal): Promise<T> {
  if (!serviceManaged(ctx) || !ctx.hasUI) throw new Error("Project tools require their managed RPC runtime");
  const raw = await ctx.ui.input(WORKER_REQUEST + JSON.stringify({ action: "project", call, requestId, params }), undefined, { signal });
  if (!raw) throw new Error("Project request cancelled or transport closed");
  const { result, error } = JSON.parse(raw);
  if (error) throw new Error(String(error).replace(/^Error: /, ""));
  return result;
}

/** The same for every attempt of one tool call. Some providers reuse call IDs in later responses, so the response counts too. */
export function callId(ctx: ExtensionContext, toolCallId: string): string {
  const response = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant"
    && entry.message.content.some((block) => block.type === "toolCall" && block.id === toolCallId));
  if (!response) throw new Error("The tool call is not part of this conversation");
  return `${response.id}:${toolCallId}`;
}
