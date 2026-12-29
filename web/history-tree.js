const isCustom = (record, type) => record.type === "custom" && record.customType === type;
const isLocation = record => isCustom(record, "ubipi-workspace-location");
export const isTurn = node => node?.kind === "user" || node?.kind === "assistant";

function workspaceLocation({ data = {} }) {
  const { workspaceId: id, label, cwd } = data ?? {};
  const suffix = typeof id === "string" ? id.match(/[a-f0-9]+$/i)?.[0] : undefined;
  return { id, cwd, label: suffix && label === `task-${suffix}` ? "Task workspace"
    : /^subagent-[a-f0-9]{8}$/i.test(label) || suffix && label === `child-${suffix}` ? "Subagent workspace"
    : label && label !== id ? label : id ? "Workspace" : "Origin checkout" };
}

function boundary(record) {
  switch (record.type) {
    case "message": return record.message?.role === "user" ? "user" : undefined;
    case "branch_summary": case "compaction": return record.type;
    case "custom_message": return record.display !== false && record.customType !== "workspace-continuation" ? "custom" : undefined;
    case "model_change": case "thinking_level_change": case "label": return "meta";
  }
}
const assistantActivity = record => record.type === "bashExecution"
  || record.type === "message" && ["assistant", "toolResult", "bashExecution"].includes(record.message?.role);

export function buildHistoryTree(entries) {
  const rawById = new Map();
  for (const record of entries) if (record?.id) rawById.set(record.id, { record, children: [] });
  const stack = [];
  for (const raw of rawById.values()) {
    raw.parent = rawById.get(raw.record.parentId);
    if (raw.parent) raw.parent.children.push(raw);
    else stack.push({ raw });
  }
  stack.reverse();
  const nodes = [];
  while (stack.length) {
    const { raw, parent } = stack.pop();
    const records = [raw.record];
    let tail = raw;
    let kind = boundary(raw.record);
    if (!kind) {
      // Tool round-trips are one turn. A hidden cursor can mark a branch tip;
      // don't absorb it or follow a sibling onto a different branch.
      while (!isLocation(tail.record) && tail.children.length === 1) {
        const next = tail.children[0];
        if (boundary(next.record) || isCustom(next.record, "ubipi-workspace-cursor")) break;
        tail = next;
        records.push(tail.record);
      }
      if (records.some(assistantActivity)) kind = "assistant";
      else if (isLocation(tail.record)) kind = "location";
    }
    const transition = isLocation(tail.record) ? workspaceLocation(tail.record) : undefined;
    const workspace = transition ? (transition.id ? transition : undefined) : raw.parent?.workspace;
    const node = kind ? { kind, records, startId: raw.record.id, targetId: tail.record.id, parent, workspace, transition } : parent;
    if (kind) nodes.push(node);
    for (const record of records) Object.assign(rawById.get(record.id), { node, workspace });
    for (let i = tail.children.length - 1; i >= 0; i--) stack.push({ raw: tail.children[i], parent: node });
  }
  return { nodes, rawById };
}

export function historyTitle(node) {
  switch (node.kind) {
    case "user": return "User";
    case "assistant": return node.records.findLast(record => record.message?.role === "assistant")?.message.stopReason === "aborted"
      ? "Assistant (interrupted)" : "Assistant";
    case "branch_summary": return "Branch summary";
    case "compaction": return "Compaction";
    case "custom": return node.records[0].customType === "ubipi-handoff-request" ? "Handoff request"
      : node.records[0].customType === "ubipi-handoff" ? "Handoff" : "Custom";
    case "location": return "→ Workspace";
    case "meta": return { model_change: "Model", thinking_level_change: "Thinking", label: "Label" }[node.records[0].type];
  }
}

function contentText(content, assistant = false) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(block => typeof block === "string" ? block : assistant
    ? block?.type === "text" ? block.text : ""
    : [block?.text, block?.content, block?.delta].find(value => typeof value === "string") ?? "").join("");
}

function fullText(node) {
  const [record] = node.records;
  switch (node.kind) {
    case "assistant": {
      const chunks = node.records.filter(item => item.message?.role === "assistant")
        .map(item => contentText(item.message.content, true)).filter(Boolean);
      if (chunks.length) return chunks.join("\n\n");
      const tools = new Set();
      for (const item of node.records) {
        if (item.type === "bashExecution" || item.message?.role === "bashExecution") tools.add("bash");
        if (item.message?.role === "toolResult") tools.add(item.message.toolName);
        if (Array.isArray(item.message?.content)) for (const block of item.message.content) {
          if (block?.type === "toolCall" || block?.type === "tool_call") tools.add(block.name ?? block.toolName ?? block.tool_name);
        }
      }
      const names = [...tools].filter(Boolean);
      return names.length ? `(tool activity: ${names.join(", ")})` : "(no response text or tool activity)";
    }
    case "user": return contentText(record.message.content);
    case "custom": return contentText(record.content);
    case "branch_summary": case "compaction": return record.summary ?? "";
    case "location": return [node.transition.label, node.transition.cwd].filter(Boolean).join(" · ");
    case "meta": return record.type === "model_change" ? [record.provider, record.modelId].filter(Boolean).join("/")
      : record.type === "thinking_level_change" ? record.thinkingLevel ?? "Thinking level changed" : record.label ?? "Label cleared";
  }
}
export const historyText = node => node.text ??= fullText(node);

// Match Unicode code points, but return ranges in JavaScript string offsets so
// the preview can slice the original text without corrupting surrogate pairs.
function wordRanges(text, word) {
  const ranges = [];
  let offset = 0;
  for (const char of text) {
    if (char.toLowerCase() === word[ranges.length]) {
      ranges.push([offset, offset + char.length]);
      if (ranges.length === word.length) return ranges;
    }
    offset += char.length;
  }
}

function matchRanges(text, words) {
  const ranges = [];
  for (const word of words) {
    const matches = wordRanges(text, word);
    if (!matches) return;
    for (const range of matches) ranges.push(range);
  }
  const merged = [];
  for (const [start, end] of ranges.sort(([a], [b]) => a - b)) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export function historyView(model, leafId, { scope = "full", filter = "default", query = "" } = {}) {
  const search = (query.match(/\S+/g) ?? []).map(word => [...word].map(char => char.toLowerCase()));
  const visible = node => filter === "user-only" ? node.kind === "user" : filter === "all" || node.kind !== "meta";
  const active = new Set();
  if (scope === "branch") for (let raw = model.rawById.get(leafId); raw; raw = raw.parent) active.add(raw.record.id);
  const included = new Set(), matches = new Map();
  for (const node of model.nodes) {
    if (!visible(node) || (scope === "branch" && !active.has(node.startId))) continue;
    if (!search.length) included.add(node);
    else if (isTurn(node)) {
      const ranges = matchRanges(historyText(node), search);
      if (!ranges) continue;
      matches.set(node, ranges);
      for (let ancestor = node; ancestor && !included.has(ancestor); ancestor = ancestor.parent) included.add(ancestor);
    }
  }
  const nearest = new Map(), roots = [];
  for (const node of model.nodes) {
    const parent = nearest.get(node.parent);
    if (!included.has(node) || !visible(node)) {
      nearest.set(node, parent);
      continue;
    }
    const row = { node, parent, children: [], match: matches.get(node), context: search.length > 0 && !matches.has(node) };
    (parent?.children ?? roots).push(row);
    nearest.set(node, row);
  }
  const leaf = nearest.get(model.rawById.get(leafId)?.node);
  let focus = leaf;
  while (focus && !isTurn(focus.node)) focus = focus.parent;
  const rows = [], stack = [];
  function pushChildren(children, prefix) {
    for (let i = children.length - 1; i >= 0; i--) {
      const last = i === children.length - 1;
      const row = children[i];
      row.connector = prefix + (children.length > 1 ? (last ? "└─" : "├─") : "");
      row.current = row === leaf;
      // Keep the innermost fork readable even on narrow screens.
      const next = children.length > 1 ? prefix + (last ? "  " : "│ ") : prefix;
      stack.push({ row, prefix: next.length > 6 ? "… " + next.slice(-4) : next });
    }
  }
  pushChildren(roots, "");
  while (stack.length) {
    const { row, prefix } = stack.pop();
    rows.push(row);
    pushChildren(row.children, prefix);
  }
  return { rows, focus };
}
