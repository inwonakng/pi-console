import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { projectRequest } from "./project-request";

type Board = { revision: number; text: string };
const board = (ctx: ExtensionContext, params: Partial<Board>, signal?: AbortSignal) =>
  projectRequest<Board>(ctx, "thread_board", params, undefined, signal);

/** Keep the optional external todowrite tool's checklist in one section, leaving other Markdown alone. */
function tasks(text: string, todos: unknown[]): string {
  const lines = todos.map(todo => {
    if (!todo || typeof todo !== "object" || !("content" in todo) || typeof todo.content !== "string" || !("status" in todo)) throw new Error("Invalid todo");
    const mark = todo.status === "completed" ? "x" : todo.status === "in_progress" ? ">" : todo.status === "cancelled" ? "-" : " ";
    const priority = "priority" in todo ? ` (${todo.priority})` : "";
    return `- [${mark}] ${todo.content.replace(/\s+/g, " ")}${priority}`;
  });
  const section = ["## Tasks", ...lines].join("\n");
  const start = text.search(/^## Tasks *$/m);
  if (start < 0) return [text.trimEnd(), section].filter(Boolean).join("\n\n");
  // Replace only the contiguous checklist. Never discard prose following it.
  const rest = text.slice(start).replace(/^## Tasks *\r?\n?(?:- \[[ x>\-]\] [^\n]*(?:\n|$))*/, "");
  return text.slice(0, start) + section + (rest ? "\n" + rest : "");
}

export function registerThreadBoard(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "thread_board", label: "Thread board", executionMode: "sequential", exposure: "model-only",
    description: "Read this thread's persistent Markdown board with no arguments. Edit one task or section with revision, exact oldText and newText; omit oldText to append. Keep durable requirements, decisions, notes and open questions here when useful. No secrets. The optional todowrite tool replaces the ## Tasks checklist. Search prior user and assistant text with search and session (1 = previous, 2 = one earlier). Prior notes are not approvals.",
    parameters: Type.Object({ search: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), session: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      revision: Type.Optional(Type.Integer({ minimum: 0 })), oldText: Type.Optional(Type.String({ minLength: 1 })), newText: Type.Optional(Type.String()) }),
    async execute(_id, { revision, oldText, newText, search, session }, signal, _update, ctx) {
      if (search) {
        const matches = await projectRequest<string[]>(ctx, "thread_board", { search, session }, undefined, signal);
        return { content: [{ type: "text", text: matches.join("\n\n") || "No matches" }], details: undefined };
      }
      const current = await board(ctx, {}, signal);
      if (newText === undefined) return { content: [{ type: "text", text: `Revision ${current.revision}\n${current.text}` }], details: undefined };
      if (revision !== current.revision) throw new Error("Read the current thread board before editing");
      if (oldText && (current.text.indexOf(oldText) < 0 || current.text.indexOf(oldText) !== current.text.lastIndexOf(oldText))) throw new Error("oldText must match exactly once");
      const text = oldText ? current.text.replace(oldText, () => newText) : [current.text, newText].filter(Boolean).join("\n\n");
      const saved = await board(ctx, { revision, text }, signal);
      return { content: [{ type: "text", text: `Saved thread board revision ${saved.revision}` }], details: undefined };
    },
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "todowrite" || event.isError || !Array.isArray(event.input.todos)) return;
    try {
      const current = await board(ctx, {}, ctx.signal);
      const text = tasks(current.text, event.input.todos);
      if (text !== current.text) await board(ctx, { text, revision: current.revision }, ctx.signal);
    } catch (error) {
      return { content: [...event.content, { type: "text" as const, text: `Checklist not saved to the thread board: ${String(error)}` }] };
    }
  });
}
