import { join } from "node:path";
import { object, type PiEvent } from "./pi-records.js";
import { nativeCommand, validNative, type NativeOperation } from "./thread-operations.js";
import type { PiProcess, PiProcessOptions } from "./pi-process.js";

// Only the owning Pi process has this channel. Thread subscribers see normal
// conversation events, never assignment RPC, permission grants or dialog IDs.
export type SubagentLaunch = {
  id: string; runtimeId: string; parentRuntimeId: string; cwd: string; executionCwd?: string;
  model: string; provider: string; accessMode: string; workspaceId: string; name: string;
  tools?: string[]; profile: boolean; resume: boolean;
};

export function subagentLaunch(value: unknown): SubagentLaunch {
  if (!object(value) || typeof value.id !== "string" || !/^[a-f0-9-]{36}$/.test(value.id)
    || ![value.runtimeId, value.parentRuntimeId, value.model, value.provider, value.cwd, value.name].every(v => typeof v === "string" && !!v)
    || typeof value.workspaceId !== "string" || typeof value.accessMode !== "string" || !["readonly", "ask", "edit", "full"].includes(value.accessMode)
    || typeof value.resume !== "boolean" || typeof value.profile !== "boolean"
    || value.executionCwd !== undefined && typeof value.executionCwd !== "string"
    || value.tools !== undefined && (!Array.isArray(value.tools) || !value.tools.every(v => typeof v === "string"))) {
    throw new Error("Invalid subagent launch");
  }
  return value as SubagentLaunch;
}

export class SubagentThread {
  private events: unknown[] = [];
  private waiting?: (event: unknown) => void;
  private dialogs = new Map<string, (value?: string) => void>();
  private terminal?: unknown;
  private authority?: PiEvent;
  private stopped = false;
  private assigned?: { process: PiProcess; id: string };
  started!: () => void;
  private failed!: (error: Error) => void;
  readonly ready = new Promise<void>((resolve, reject) => { this.started = resolve; this.failed = reject; });

  constructor(readonly parentId: string, readonly launch: SubagentLaunch, readonly checkParentRuntime: () => void) {}

  assignmentId(process: PiProcess): string | undefined {
    return !this.stopped && this.assigned?.process === process ? this.assigned.id : undefined;
  }

  options(root: string): PiProcessOptions["assignment"] {
    const w = this.launch;
    return { tools: w.tools, promptFile: w.profile ? join(root, "runs", w.id, "subagent-prompt.md") : undefined,
      environment: { UBIPI_SPAWN_AGENT: "1", UBIPI_SPAWN_EXECUTION_CWD: w.executionCwd, UBIPI_SPAWN_SUBAGENT_ID: w.id,
        UBIPI_SPAWN_PARENT_ID: this.parentId, UBIPI_SPAWN_RUNTIME_ID: w.runtimeId, UBIPI_SPAWN_PARENT_RUNTIME_ID: w.parentRuntimeId,
        UBIPI_SPAWN_ACCESS_MODE: w.accessMode, PI_INTERACTION_MODE: "noninteractive", UBIPI_SUBAGENT_NAME: w.name, UBIPI_WORKSPACE_ID: w.workspaceId } };
  }

  private emit(event: unknown): void {
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting) waiting(event);
    else this.events.push(event);
  }

  end(error?: Error): void {
    this.stopped = true;
    this.failed(error ?? new Error("Subagent stopped before startup"));
    this.dialogs.clear();
    this.emit({ type: "child_exit", error: error?.message });
  }

  event(event: PiEvent, reply: (value?: string) => void): boolean {
    if (event.type === "extension_ui_request") {
      if (event.method === "input" && event.title.startsWith("ubipi-spawn-protocol:")) {
        this.dialogs.set(event.id, reply);
        this.emit(event);
        return true;
      }
      if (event.method === "setStatus" && event.statusKey.startsWith("ubipi-spawn-")) {
        if (event.statusKey === "ubipi-spawn-authority-ack") this.authority = event;
        else this.emit(event);
        return true;
      }
      if (["input", "select", "confirm", "editor"].includes(event.method)) { reply(); return true; }
    }
    // The parent thread observes turns a message started on an idle subagent.
    if (event.type === "agent_start") this.emit({ type: "agent_start" });
    if (event.type === "agent_end") {
      const last = event.messages.slice().reverse().find(message => message.role === "assistant");
      this.terminal = last?.role === "assistant" ? { stopReason: last.stopReason, errorMessage: last.errorMessage } : undefined;
    }
    if (event.type === "agent_settled") {
      this.emit({ type: "agent_settled", messages: this.terminal ? [{ role: "assistant", ...this.terminal }] : [] });
      this.terminal = undefined;
    }
    if (event.type === "extension_error") this.emit(event);
    return false;
  }

  async request(input: Record<string, unknown>, process: PiProcess, assignmentChanged: () => void): Promise<unknown> {
    if (input.action === "next") {
      if (this.waiting) throw new Error("Already waiting for this subagent");
      if (this.events.length) return this.events.shift();
      if (this.stopped) throw new Error("Subagent stopped");
      return new Promise(resolve => { this.waiting = resolve; });
    }
    if (input.action === "reply" && typeof input.id === "string") {
      const send = this.dialogs.get(input.id);
      if (!send) throw new Error("Expired subagent dialog");
      this.dialogs.delete(input.id);
      send(typeof input.value === "string" ? input.value : undefined);
      return;
    }
    const cmd = input.command;
    if (!object(cmd)) throw new Error("Invalid assignment command");
    if (cmd.type === "get_state" || cmd.type === "get_last_assistant_text") return process.request({ type: cmd.type });
    if ((cmd.operation === "model.set" || cmd.operation === "thinking.set") && object(cmd.payload) && validNative(cmd.operation, cmd.payload)) {
      return process.request(nativeCommand(cmd as NativeOperation));
    }
    if (cmd.type !== "prompt" || typeof cmd.message !== "string" || !/^\/spawn-(authority|assignment) /.test(cmd.message)) throw new Error("Invalid assignment command");
    const assignment: unknown = cmd.message.startsWith("/spawn-assignment ") ? JSON.parse(cmd.message.slice("/spawn-assignment ".length)) : undefined;
    let dispatched: typeof this.assigned;
    const result = await process.request({ type: "prompt", message: cmd.message }, () => {
      if (assignment === undefined) return;
      if (!object(assignment) || assignment.subagentId !== this.launch.id || typeof assignment.assignmentId !== "string" || !assignment.assignmentId)
        throw new Error("Invalid assignment address");
      dispatched = this.assigned = { process, id: assignment.assignmentId };
      // Publish after the write position, without running subscribers inside it.
      queueMicrotask(assignmentChanged);
    }).catch(error => {
      if (dispatched && this.assigned === dispatched) {
        this.assigned = undefined;
        assignmentChanged();
      }
      throw error;
    });
    if (cmd.message.startsWith("/spawn-authority ")) {
      const authority = this.authority;
      this.authority = undefined;
      return { ...result, authority };
    }
    return result;
  }
}
