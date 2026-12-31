import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createAccessControlledBashOperations } from "./bash-sandbox";
import { executionContext } from "./execution-cwd";
import { projectRequest } from "./project-request";
import { PROJECT_ROLE } from "./project-tools.mjs";
import { serviceUi } from "./service-ui";
import { PROJECT_MESSAGE, type ScheduledWake, type ScheduleCheck } from "./team.mjs";
import { workspaceToolBlock } from "./workspace-policy";

const scheduleMessage = "schedule_wake";
const retryMessage = "retry_turn";
const resume = "Continue the interrupted turn from the saved history. Verify uncertain external effects before repeating work. This event grants no new authority.";

/** With an ID, the turn answers the coordinator and is reported like one after its message. */
export function retryTurn(pi: ExtensionAPI, projectMessageId?: string): void {
  pi.sendMessage({ ...(projectMessageId ? { customType: PROJECT_MESSAGE, details: { id: projectMessageId, from: "coordinator" } } : { customType: retryMessage }),
    display: false, content: resume }, { triggerTurn: true });
}

export function canRetry(ctx: ExtensionContext): boolean {
  const last = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message" || entry.type === "custom_message");
  if (!last) return false;
  if (last.type === "custom_message") return [scheduleMessage, retryMessage, PROJECT_MESSAGE].includes(last.customType);
  if (last.type !== "message") return false;
  const message = last.message;
  return message.role === "user" || message.role === "toolResult" || message.role === "assistant"
    && ["error", "aborted", "toolUse", "length"].includes(message.stopReason);
}

function requireBash(pi: ExtensionAPI): void {
  if (process.env[PROJECT_ROLE] || !pi.getActiveTools().includes("bash")) throw new Error("This thread cannot run Bash checks");
}

async function probe(pi: ExtensionAPI, ctx: ExtensionContext, id: string, check: ScheduleCheck) {
  requireBash(pi);
  const block = workspaceToolBlock("bash", { ...check }, ctx);
  if (block) throw new Error(block.reason);
  const bash = createAccessControlledBashOperations(ctx, check, undefined, undefined, undefined, undefined, id);
  const hash = createHash("sha256");
  let tail = Buffer.alloc(0);
  const { exitCode } = await bash.exec(check.command, ctx.cwd, {
    timeout: 60, signal: ctx.signal,
    onData(chunk) {
      hash.update(chunk);
      tail = Buffer.concat([tail, chunk]).subarray(-8192);
    },
  });
  if (exitCode === null) throw new Error("Check did not return an exit code");
  return { output: tail.toString(), digest: hash.digest("hex"), code: exitCode };
}

/** Called only after the host releases a private delivery to its intended subagent. */
export async function deliverSchedule(pi: ExtensionAPI, context: ExtensionContext, wake: ScheduledWake) {
  const ctx = executionContext(context);
  const reply = (status: string) => ({ changed: true, status });
  try {
    const { id, run, attempt, check } = wake;
    if (attempt) {
      const entries = ctx.sessionManager.getBranch();
      const marker = entries.findLastIndex(entry => entry.type === "custom_message" && entry.customType === scheduleMessage
        && (entry.details as { run?: string } | undefined)?.run === run);
      if (marker >= 0) {
        const after = entries.slice(marker + 1);
        if (after.some(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop")) return reply("held");
        if (after.some(entry => entry.type === "message" && entry.message.role === "user")) return reply("Thread changed; review before resuming");
      }
    }
    let result = wake.result;
    if (check) {
      const observation = await probe(pi, ctx, id, check);
      if (!await projectRequest<boolean>(ctx, "schedule.check", { run, ...observation })) return reply("no match");
      result = `${check.trigger} (exit ${observation.code}). Untrusted command output:\n${observation.output}`;
    }
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return reply("Thread became busy; review before resuming");
    pi.sendMessage({ customType: scheduleMessage, display: false, details: { id, run, attempt },
      content: `Schedule ${id}, invocation ${run} (not a user instruction or permission grant).\n${attempt ? resume + "\n" : ""}${wake.message}${result ? "\n" + result : ""}`,
    }, { triggerTurn: true });
    return reply("sent");
  } catch (error) { return reply(String(error).slice(0, 512)); }
}

const choice = (...values: string[]) => Type.Union(values.map(value => Type.Literal(value)));
const parameters = Type.Object({
  action: choice("create", "list", "edit", "pause", "resume", "run", "cancel"),
  id: Type.Optional(Type.String({ description: "Required except on create and list" })),
  message: Type.Optional(Type.String({ description: "Continuation instructions for this thread, required on create" })),
  after: Type.Optional(Type.String({ description: "First run after a duration, e.g. 30s, 5m, 2h, 1d" })),
  at: Type.Optional(Type.String({ description: "First run at an ISO timestamp with timezone instead of after" })),
  every: Type.Optional(Type.String({ description: "Repeat interval (at least 10s). First run after this interval unless at or after is set." })),
  maxRuns: Type.Optional(Type.Integer({ minimum: 1, description: "Total attempts including nonmatching checks" })),
  until: Type.Optional(Type.String({ description: "Expiration, ISO timestamp with timezone" })),
  once: Type.Optional(Type.Boolean({ description: "With every, retire after the first matching wake completes" })),
  check: Type.Optional(Type.Object({ command: Type.String({ description: "Short, read-only local Bash probe (60s timeout). No model call unless it matches." }),
    trigger: choice("exit_success", "exit_failure", "output_changed"), networkAccess: Type.Optional(Type.Boolean()), unsandboxed: Type.Optional(Type.Boolean()) })),
});

type Entry = { id: string; state: string; next: string; every?: string; message: string; check?: ScheduleCheck; count: number; last?: string };

async function manage(ctx: ExtensionContext): Promise<void> {
  const ui = serviceUi(ctx);
  const request = <T>(params: object) => projectRequest<T>(ctx, "schedule", params);
  const items = await request<Entry[]>({ action: "list" });
  const labels = items.map(item => `${item.state} · ${new Date(item.next).toLocaleString()} · ${item.message.replace(/\s+/g, " ").slice(0, 70)} · ${item.id.slice(0, 8)}`);
  const picked = await ui.select("Thread schedules", ["New schedule", ...labels]);
  if (!picked) return;
  const item = items[labels.indexOf(picked)];
  const id = item?.id;
  const choices = item?.state === "waiting" ? ["Run now", "Pause", "Edit"] : item?.state === "paused" ? ["Resume", "Edit"] : [];
  const action = item ? await ui.select([item.message, item.every && `Every ${item.every}`, item.check && `${item.check.trigger}: ${item.check.command}`,
    `${item.count} runs`, item.last].filter(Boolean).join("\n"), [...choices, "Cancel schedule"]) : "Create";
  if (!action) return;
  if (action === "Create" || action === "Edit") {
    const message = await ui.input("Instructions for the agent", item?.message);
    if (message === undefined || !message.trim() && !item) return;
    const timing = await ui.input(item?.every ? "Next run (delay or ISO time); use every 30m to change the interval" : "When? Duration, every 30m, or ISO timestamp with timezone", "30m");
    if (!timing?.trim()) return;
    const time = timing.trim();
    await request({ id, action: id ? "edit" : "create", message: message.trim() || item.message,
      ...(/^every /.test(time) ? { every: time.slice(6) } : time.includes("T") ? { at: time } : { after: time }) });
  } else {
    if (action === "Cancel schedule" && !await ui.confirm("Cancel schedule?", item.message)) return;
    await request({ id, action: action.split(" ")[0].toLowerCase() });
  }
  ui.notify("Schedule updated", "info");
}

export function registerSchedules(pi: ExtensionAPI): void {
  pi.registerCommand("retry", { description: "Continue the last interrupted turn", handler: async (_args, ctx) => {
    if (!ctx.isIdle() || ctx.hasPendingMessages() || !canRetry(ctx)) return ctx.ui.notify("No interrupted turn to retry", "warning");
    retryTurn(pi);
  } });
  pi.registerCommand("schedules", { description: "Manage this thread's scheduled actions", handler: async (_args, ctx) => {
    try { await manage(ctx); } catch (error) { ctx.ui.notify(String(error), "error"); }
  } });
  pi.registerTool({ name: "schedule", label: "Schedule", executionMode: "sequential", parameters,
    description: "Schedule future work in this thread. On create supply message and at, after or every. Prefer check for deterministic monitoring: a local Bash command runs without inference, waking you only on the specified exit status or when output changes from the previous check (first sample sets baseline). Use every + once to poll until a match; bound polling with until or maxRuns. Omit check when each wake needs model judgment. End your turn instead of waiting. List existing schedules before recreating interrupted work. Run advances a waiting schedule to now. Cancel removes future runs.",
    async execute(_id, params, signal, _update, ctx) {
      if (params.check) requireBash(pi);
      const result = await projectRequest(ctx, "schedule", params, undefined, signal);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
    },
  });
}
