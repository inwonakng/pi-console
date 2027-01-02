import type { ExtensionAPI, MessageStartEvent } from "@earendil-works/pi-coding-agent";

const FIRST_OUTPUT_TIMEOUT_MS = 180_000;
export const NO_MODEL_OUTPUT_ERROR = "The model produced no output for 3 minutes. Try again.";

export function registerFirstModelOutputTimeout(pi: ExtensionAPI): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const reset = () => {
    clear();
    timedOut = false;
  };

  // Each model step starts a turn, including the next request after a tool runs.
  pi.on("turn_start", (_event, ctx) => {
    reset();
    const signal = ctx.signal;
    if (!signal || signal.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (ctx.signal !== signal || signal.aborted) return;
      timedOut = true;
      ctx.abort();
    }, FIRST_OUTPUT_TIMEOUT_MS);
  });

  const onOutput = ({ message }: Pick<MessageStartEvent, "message">) => {
    if (timer === undefined || message.role !== "assistant") return;
    // An open stream with an empty assistant message is not model output.
    if (message.content.some(part => part.type === "text" ? part.text.length > 0
      : part.type === "thinking" ? part.thinking.length > 0 : part.type === "toolCall" && part.name.length > 0)) clear();
  };
  pi.on("message_start", onOutput);
  pi.on("message_update", onOutput);
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    const expired = timedOut;
    reset();
    // Preserve Pi's cancellation semantics while reporting why the turn stopped.
    if (expired && message.stopReason === "aborted") {
      return { message: { ...message, errorMessage: NO_MODEL_OUTPUT_ERROR } };
    }
  });
  pi.on("agent_end", reset);
  pi.on("session_shutdown", reset);
}
