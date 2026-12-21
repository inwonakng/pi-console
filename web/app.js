import { ServiceClient, requestId } from "./client.js";
import { renderMarkdown } from "./markdown.js";
import { snapshotQuery, mergeSnapshot } from "./snapshot.js";
import { exportDiagnostics, clearDiagnostics, recordDiagnostic } from "./diagnostics.js";
import { setupNotifications } from "./notifications.js";
import { buildHistoryTree, historyText, historyTitle, historyView, isTurn } from "./history-tree.js";

const $ = id => document.getElementById(id);
const channel = document.documentElement.dataset.piChannel;
$("channel").textContent = channel;
const text = (tag, value, className) => {
  const node = document.createElement(tag);
  node.textContent = value ?? "";
  if (className) node.className = className;
  return node;
};
// Mirror nvim/lua/pi-integration/workspace-summary.lua highlighting.
const workspaceStatusClasses = { A: "diff-add", M: "diff-modified", D: "diff-delete" };
function workspaceSummaryNode(value) {
  const node = text("div", "", "message-text");
  value.split("\n").forEach((line, index) => {
    if (index) node.append("\n");
    const marks = [];
    const summary = line.match(/^(\d+ files? changed), (\d+ insertions\(\+\)), (\d+ deletions\(-\))$/);
    if (summary) {
      const added = summary[1].length + 2;
      marks.push([0, summary[1].length, "diff-count"], [added, added + summary[2].length, "diff-add"],
        [line.length - summary[3].length, line.length, "diff-delete"]);
    } else if (/^[AMDT?=] /.test(line)) {
      if (workspaceStatusClasses[line[0]]) marks.push([0, 1, workspaceStatusClasses[line[0]]]);
      // Match only the trailing counters, never numbers inside a filename.
      let counts = line.match(/  (\+\d+)  (-\d+)$/), end = line.length;
      if (!counts) {
        const entry = line.replace(/ \[staged\]$/, "");
        counts = entry.match(/ \((\+[\d?]+) (-[\d?]+)\)$/);
        end = entry.length - 1;
      }
      if (counts) {
        const deleted = end - counts[2].length, addedEnd = deleted - (counts[0].startsWith("  ") ? 2 : 1);
        marks.push([addedEnd - counts[1].length, addedEnd, "diff-add"], [deleted, end, "diff-delete"]);
      }
    }
    let position = 0;
    for (const [start, stop, className] of marks.sort((a, b) => a[0] - b[0])) {
      node.append(line.slice(position, start), text("span", line.slice(start, stop), className));
      position = stop;
    }
    node.append(line.slice(position));
  });
  return node;
}
const button = (label, action, disabled = false, className = "button") => {
  const node = text("button", label, className);
  node.type = "button";
  node.disabled = disabled;
  node.addEventListener("click", action);
  return node;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const diagnosticHosts = new WeakMap();
let nextDiagnosticHost = 0;
function connectionDiagnostics(host, role) {
  if (!diagnosticHosts.has(host)) diagnosticHosts.set(host, ++nextDiagnosticHost);
  return { role, hostGroup: diagnosticHosts.get(host) };
}
function bindDiagnostics(panel) {
  const status = panel.querySelector('[data-id="diagnostics-status"]');
  panel.querySelector('[data-id="export-diagnostics"]').addEventListener("click", () => {
    void exportDiagnostics().then(message => { status.textContent = message; }).catch(() => {
      status.textContent = "Could not export diagnostics on this browser.";
    });
  });
  panel.querySelector('[data-id="clear-diagnostics"]').addEventListener("click", () => { status.textContent = clearDiagnostics(); });
}
bindDiagnostics($("overview-diagnostics"));
const notifications = setupNotifications($("notification-toggle"), $("notification-status"));
notifications.onSessionsChange(() => renderOverview());
const sessionName = row => row?.name || row?.cwd?.split("/").filter(Boolean).pop() || "Untitled session";
const sessionKey = (hostId, sessionId) => `${hostId}/${sessionId}`;
const sessionRoute = (host, row) => `#sessions/${host.hostId}/${row.id}`;
let hosts = [], registryLoaded = false, conversations = new Map(), activeKey = null, activeScreen = "overview", connecting = false;
let controllerLabel = "webui";
let pageLeaving = false, recoveryTimer, recoveryCheck = false;
const recoveryState = () => ({ attempt: 0, due: 0, blocked: false });
const canRecover = () => !pageLeaving && !document.hidden && navigator.onLine !== false;
const registered = host => hosts.includes(host) && host.enabled !== false;
const hostOnline = host => registered(host) && host.connected && navigator.onLine !== false;
function recoveryFailed(state, client) {
  state.blocked = client?.recoveryBlocked === true;
  state.attempt = Math.min(10, state.attempt + 1);
  // Retry a dropped connection at once (e.g. after the OS suspended the page), then back off.
  const delay = state.blocked || state.attempt === 1 ? 0 : Math.min(30000, 1000 * 2 ** Math.min(5, state.attempt - 2));
  state.due = Date.now() + delay;
  if (client) recordDiagnostic("recovery", { ...client.diagnostics, outcome: state.blocked ? "blocked" : "retry", attempt: state.attempt, delay });
}
function recoverySucceeded(state, client) {
  if (state.attempt) recordDiagnostic("recovery", { ...client.diagnostics, outcome: "recovered", attempt: state.attempt, delay: 0 });
  state.attempt = 0; state.due = 0; state.blocked = false;
}
function scheduleRecovery(check = false, delay = check ? 100 : 1000) {
  recoveryCheck ||= check;
  clearTimeout(recoveryTimer);
  recoveryTimer = null;
  if (!canRecover()) return;
  recoveryTimer = setTimeout(recoverConnections, delay);
}
function recoverConnections() {
  recoveryTimer = null;
  if (!canRecover()) return;
  const check = recoveryCheck;
  recoveryCheck = false;
  for (const host of hosts.filter(registered)) {
    if (host.recovering || host.recovery.blocked) continue;
    host.recovering = (async () => {
      const state = host.recovery, connection = host.client;
      try {
        if (!host.connected) {
          if (Date.now() >= state.due) await connectHost(host, true);
        } else if (check && !host.connecting) {
          await connection.probe();
          if (!canRecover() || !registered(host) || host.client !== connection || connection.closed) return;
          const summaries = await connection.request("sessions.subscribe");
          if (host.client === connection && registered(host) && !connection.closed) setSummaries(host, summaries);
        }
      } catch {
        if (host.client === connection && connection?.recoveryBlocked) state.blocked = true;
      }
    })().finally(() => { host.recovering = null; });
  }
  // Each host and attachment progresses without waiting for another host's handshake.
  for (const conversation of conversations.values()) void conversation.recover(check);
  scheduleRecovery(recoveryCheck);
}
const expandedSubagents = new Set();
const ungrouped = "Ungrouped", newGroupOption = "\n";
const groupOf = row => row.group ?? ungrouped;
const layoutKey = `pi-console:${channel}:group-layout`, cacheKey = `pi-console:${channel}:group-discovery`;
function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function writeLocal(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Keep state in this page. */ }
}
const savedLayout = readLocal(layoutKey);
const strings = value => Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
const hexColor = value => typeof value === "string" && /^#[0-9a-f]{6}$/.test(value);
const colorMap = value => Object.fromEntries(Object.entries(value && typeof value === "object" ? value : {}).filter(([, color]) => hexColor(color)));
// Matches the host palette (server/src/catalog-storage.ts).
const groupPalette = [["Rosewater", "#f2d5cf"], ["Flamingo", "#eebebe"], ["Pink", "#f4b8e4"], ["Mauve", "#ca9ee6"],
  ["Maroon", "#ea999c"], ["Peach", "#ef9f76"], ["Yellow", "#e5c890"], ["Green", "#a6d189"], ["Teal", "#81c8be"],
  ["Sky", "#99d1db"], ["Sapphire", "#85c1dc"], ["Blue", "#8caaee"], ["Lavender", "#babbf1"]];
const groupLayout = {
  groups: strings(savedLayout?.groups),
  sessions: new Map(Object.entries(savedLayout?.sessions || {}).map(([name, order]) => [name, strings(order)])),
  collapsed: new Set(strings(savedLayout?.collapsed)),
};
function saveGroupLayout() {
  writeLocal(layoutKey, { groups: groupLayout.groups, sessions: Object.fromEntries(groupLayout.sessions), collapsed: [...groupLayout.collapsed] });
}
// Cache only the metadata needed to show offline pins. Never use it to connect.
const cachedHosts = new Map();
const savedDiscovery = readLocal(cacheKey);
for (const saved of Array.isArray(savedDiscovery) ? savedDiscovery : []) {
  if (saved?.hostId && Array.isArray(saved.groups) && Array.isArray(saved.sessions)) cachedHosts.set(saved.hostId, saved);
}
function cacheSummaries(host) {
  const entry = { hostId: host.hostId, key: host.key, alias: host.alias, groups: host.groups, groupColors: host.groupColors,
    sessions: host.sessions.filter(row => row.pinned && !row.archived)
      .map(({ id, name, cwd, createdAt, group, pinned }) => ({ id, name, cwd, createdAt, group, pinned }))
      .sort((a, b) => a.id.localeCompare(b.id)) };
  if (JSON.stringify(entry) === JSON.stringify(cachedHosts.get(host.hostId))) return;
  for (const [id, saved] of cachedHosts) if (id !== host.hostId && saved.key === host.key) cachedHosts.delete(id);
  cachedHosts.set(host.hostId, entry);
  writeLocal(cacheKey, [...cachedHosts.values()]);
}
function cachedHost(host) {
  return host.hostId ? cachedHosts.get(host.hostId) : [...cachedHosts.values()].find(saved => saved.key === host.key);
}
function overviewHosts() {
  if (!registryLoaded) return [...cachedHosts.values()];
  const visible = new Map();
  for (const host of uniqueHosts()) {
    const id = host.hostId || cachedHost(host)?.hostId || host.key;
    if (!visible.has(id) || hostOnline(host)) visible.set(id, host);
  }
  return [...visible.values()];
}
const overviewRows = host => (hostOnline(host) ? host : cachedHost(host))?.sessions ?? [];
const keyOf = (host, row) => sessionKey(host.hostId || cachedHost(host)?.hostId, row.id);
const findSessionEntry = key => [...$("session-list").querySelectorAll(".session-entry")].find(entry => entry.dataset.key === key);
let sessionDrag, revealedSession, sessionActionsTarget, groupActionsTarget;
const quickNotifications = notifications.bindSession($("session-actions-notifications"), $("session-actions-notification-status"), () => {
  const { host, id } = sessionActionsTarget || {};
  const hostId = host && (host.hostId || cachedHost(host)?.hostId);
  return hostId ? { hostId, sessionId: id } : null;
});
const pendingStops = new Map();
function canStopSession(host, row) {
  return !pageLeaving && hostOnline(host) && host.hello.capabilities.includes("session.manage")
    && !!row?.live && row.live.status !== "Stopping";
}
function canRequestSessionStop(host, row) {
  return canStopSession(host, row) && !pendingStops.has(sessionKey(host.hello.hostId, row.id));
}
function renderSessionActions() {
  if (!$("session-actions-dialog").open || !sessionActionsTarget) return;
  quickNotifications.render();
  const { host, id } = sessionActionsTarget;
  const row = overviewRows(host).find(row => row.id === id);
  const issue = sessionOrganizationIssue(host, row);
  $("session-actions-name").textContent = row ? sessionName(row) : "Session unavailable";
  $("session-actions-project").textContent = sessionLocation(host, row?.live?.project || row?.cwd);
  $("session-actions-current-group").textContent = row ? groupOf(row) : "";
  $("session-actions-status").textContent = issue;
  $("session-actions-create").disabled = !hostOnline(host) || !row;
  $("session-actions-stop").disabled = !canRequestSessionStop(host, row);
  $("session-actions-pin").textContent = row?.pinned ? "Unpin session" : "Pin session";
  $("session-actions-pin").disabled = $("session-actions-group").disabled = $("session-actions-move").disabled = Boolean(issue);
  fillGroupOptions($("session-actions-group"), $("session-actions-group").value, true);
}
function showSessionActions(host, row) {
  sessionActionsTarget = { host, id: row.id, key: keyOf(host, row) };
  $("session-actions-dialog").querySelector(".move-to-group").open = false;
  $("session-actions-dialog").showModal();
  void notifications.refresh();
  renderSessionActions();
  $("session-actions-group").value = row.group ?? "";
}
function prepareSessionStop(host, row, pending = {}) {
  const key = sessionKey(host.hello.hostId, row.id);
  const connection = host.client;
  const envelope = { version: 1, id: requestId(), sessionId: row.id, serviceEpoch: host.hello.serviceEpoch,
    runtimeRevision: row.live.runtimeRevision, operation: "session.kill", payload: { confirmed: true } };
  pendingStops.set(key, pending);
  return async () => {
    if (pendingStops.get(key) !== pending) return;
    try {
      if (!canStopSession(host, row) || host.client !== connection || host.hello.serviceEpoch !== envelope.serviceEpoch) {
        throw new Error("Host connection changed. Stop cancelled.");
      }
      const receipt = receiptResult(await connection.request("session.manage", envelope));
      await terminalReceipt(connection, "session.manage.status", {
        serviceEpoch: envelope.serviceEpoch, commandId: envelope.id, sessionId: row.id,
      }, receipt);
      const summaries = await connection.request("sessions.subscribe");
      if (registered(host) && host.client === connection) setSummaries(host, summaries);
    } catch (error) {
      if (pendingStops.get(key) === pending) notice(`Could not confirm stop for "${sessionName(row)}": ${error.message}`);
    } finally {
      if (pendingStops.get(key) === pending) {
        pending.message?.remove();
        pendingStops.delete(key);
        renderOverview();
      }
    }
  };
}
function queueSessionStop(host, row) {
  if (!canRequestSessionStop(host, row)) return;
  const key = sessionKey(host.hello.hostId, row.id);
  const message = text("div", "", "stop-notice");
  const status = text("span", `Stop in 5 seconds: "${sessionName(row)}". Active work will stop; history is kept.`, "stop-message");
  status.setAttribute("role", "status");
  const pending = { message };
  const undo = button("Undo", () => {
    if (!pending.timer || pendingStops.get(key) !== pending) return;
    clearTimeout(pending.timer);
    pendingStops.delete(key);
    message.remove();
    renderOverview();
    (findSessionEntry(key)?.querySelector(".session-row") || $("overview"))
      .focus({ preventScroll: true });
    $("reorder-status").textContent = `Stop cancelled for ${sessionName(row)}.`;
  });
  undo.setAttribute("aria-label", `Undo stop for ${sessionName(row)}`);
  message.append(status, undo);
  $("stop-notices").append(message);
  const stop = prepareSessionStop(host, row, pending);
  revealedSession = null;
  pending.timer = setTimeout(() => {
    pending.timer = null;
    undo.remove();
    status.textContent = `Stopping "${sessionName(row)}"...`;
    return stop();
  }, 5000);
  renderOverview();
  undo.focus({ preventScroll: true });
}
const ordered = (saved, current) => [...new Set([...(saved || []), ...current])];
function moveItem(order, key, target, after) {
  const next = order.filter(item => item !== key);
  const index = next.indexOf(target);
  if (index < 0) return order;
  next.splice(index + Number(after), 0, key);
  return next;
}
function sessionOrderFor(group, keys) { return ordered(groupLayout.sessions.get(group), keys); }
function saveSessionOrder(group, order) {
  groupLayout.sessions.set(group, order);
  saveGroupLayout();
}
function bindSessionReorder(link, key, name, group, keys, canStop) {
  link.setAttribute("aria-describedby", "reorder-help");
  link.title = `Drag to reorder within this group (press and hold on touch). Arrow keys: up/down to reorder.${canStop ? " Swipe left or press Left Arrow for Stop." : ""}`;
  link.addEventListener("keydown", event => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const after = event.key === "ArrowDown";
    const visible = [...link.closest(".group-rows").children].map(node => node.dataset.key);
    const adjacent = visible[visible.indexOf(key) + (after ? 1 : -1)];
    if (!adjacent) return;
    saveSessionOrder(group, moveItem(sessionOrderFor(group, keys), key, adjacent, after));
    renderOverview();
    findSessionEntry(key)?.querySelector(".session-row").focus();
    $("reorder-status").textContent = `${name} moved ${after ? "down" : "up"}.`;
  });
}
function bindSessionDrag(heading, key, group, keys, stop, onStop) {
  const list = $("session-list"), swipe = heading.parentElement;
  const revealWidth = 88;
  let holdTimer;
  const reveal = open => {
    if (open) {
      for (const entry of list.querySelectorAll(".session-swipe.open")) {
        if (entry !== swipe) {
          entry.classList.remove("open");
          entry.style.removeProperty("--swipe-x");
        }
      }
    }
    revealedSession = open ? key : revealedSession === key ? null : revealedSession;
    swipe.classList.toggle("open", open);
    swipe.style.setProperty("--swipe-x", `${open ? -revealWidth : 0}px`);
  };
  reveal(!stop.disabled && revealedSession === key);
  stop.addEventListener("focus", () => reveal(true));
  heading.addEventListener("keydown", event => {
    if (stop.disabled || event.target.closest("button") || !["ArrowLeft", "ArrowRight", "Escape"].includes(event.key)) return;
    event.preventDefault();
    reveal(event.key === "ArrowLeft");
    if (event.key === "ArrowLeft") stop.focus();
  });
  stop.addEventListener("keydown", event => {
    if (!["Escape", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    heading.querySelector("a").focus();
    reveal(false);
  });
  heading.addEventListener("click", event => {
    if (event.target.closest("button") || revealedSession !== key) return;
    event.preventDefault();
    event.stopPropagation();
    reveal(false);
  }, true);
  const start = (point, touch) => {
    sessionDrag = { key, entry: heading.closest(".session-entry"), pointerId: point.pointerId,
      startX: point.clientX, startY: point.clientY, touch, active: false, order: sessionOrderFor(group, keys), moved: false,
      revealed: revealedSession === key, swiping: false, offset: revealedSession === key ? revealWidth : 0 };
    window.addEventListener("blur", cancel);
  };
  const lift = () => {
    const drag = sessionDrag;
    reveal(false);
    const rect = drag.entry.getBoundingClientRect();
    // Keep the real entry in the list as the drop gap and touch-event target.
    drag.preview = drag.entry.cloneNode(true);
    drag.preview.classList.add("session-drag-preview");
    drag.preview.setAttribute("aria-hidden", "true");
    drag.preview.inert = true;
    Object.assign(drag.preview.style, { left: `${rect.left + 8}px`, top: `${rect.top}px`, width: `${rect.width - 16}px` });
    document.body.append(drag.preview);
    drag.entry.classList.add("reordering");
    if (drag.touch) {
      try { navigator.vibrate?.(15); } catch { /* Haptics are optional; dragging must still work. */ }
    }
  };
  const move = point => {
    const drag = sessionDrag;
    const dx = point.clientX - drag.startX, dy = point.clientY - drag.startY;
    const distance = Math.hypot(dx, dy);
    if (!drag.active && !drag.swiping && distance > 8) {
      clearTimeout(holdTimer);
      if (!stop.disabled && Math.abs(dx) > Math.abs(dy) * 1.3 && (dx < 0 || drag.revealed)) {
        drag.swiping = true;
        swipe.classList.add("swiping");
        if (!drag.touch) list.setPointerCapture(drag.pointerId);
      } else if (!drag.touch) drag.active = true;
      else { finish(true); return; }
    }
    if (drag.swiping) {
      drag.moved = true;
      drag.offset = Math.max(0, Math.min(swipe.clientWidth, (drag.revealed ? revealWidth : 0) - dx));
      swipe.style.setProperty("--swipe-x", `${-drag.offset}px`);
      drag.commit = drag.offset >= Math.max(140, swipe.clientWidth * .65);
      swipe.classList.toggle("stop-ready", drag.commit);
      stop.textContent = drag.commit ? "Release to stop" : "Stop";
      return;
    }
    if (!drag.active) return;
    if (!drag.moved && distance < 5) return;
    if (!drag.moved && !drag.touch) list.setPointerCapture(drag.pointerId);
    if (!drag.preview) lift();
    drag.moved = true;
    drag.preview.style.setProperty("--drag-x", `${point.clientX - drag.startX}px`);
    drag.preview.style.setProperty("--drag-y", `${point.clientY - drag.startY}px`);
    const overview = $("overview"), bounds = overview.getBoundingClientRect();
    if (point.clientY < bounds.top + 60) overview.scrollTop -= 16;
    else if (point.clientY > bounds.bottom - 60) overview.scrollTop += 16;
    const over = document.elementFromPoint(point.clientX, point.clientY)?.closest(".session-entry");
    if (!over || over === drag.entry || over.parentElement !== drag.entry.parentElement) return;
    const rect = over.getBoundingClientRect(), after = point.clientY > rect.top + rect.height / 2;
    drag.order = moveItem(drag.order, key, over.dataset.key, after);
    const before = after ? over.nextSibling : over;
    if (before !== drag.entry) over.parentElement.insertBefore(drag.entry, before);
  };
  const finish = (cancelled = false) => {
    const drag = sessionDrag;
    if (!drag) return;
    sessionDrag = null;
    clearTimeout(holdTimer);
    window.removeEventListener("blur", cancel);
    document.removeEventListener("pointermove", pointerMove);
    document.removeEventListener("pointerup", pointerFinish);
    document.removeEventListener("pointercancel", pointerFinish);
    list.removeEventListener("lostpointercapture", pointerFinish);
    document.removeEventListener("touchmove", touchMove);
    document.removeEventListener("touchend", touchFinish);
    document.removeEventListener("touchcancel", touchFinish);
    if (!drag.touch && list.hasPointerCapture(drag.pointerId)) list.releasePointerCapture(drag.pointerId);
    if (!cancelled && drag.moved && !drag.swiping) saveSessionOrder(group, drag.order);
    swipe.classList.remove("swiping", "stop-ready");
    stop.textContent = "Stop";
    if (drag.swiping) reveal(cancelled ? drag.revealed : drag.offset >= revealWidth / 2);
    drag.entry.classList.remove("reordering");
    drag.preview?.remove();
    // Leave ordinary taps intact, including their original link target.
    if (!drag.moved && !(drag.touch && drag.active)) return;
    const suppressClick = event => { event.preventDefault(); event.stopImmediatePropagation(); };
    list.addEventListener("click", suppressClick, true);
    setTimeout(() => list.removeEventListener("click", suppressClick, true), 0);
    if (drag.swiping && drag.commit && !cancelled) onStop();
    renderOverview();
    if (!pendingStops.get(key)?.message) findSessionEntry(key)?.querySelector(".session-row").focus({ preventScroll: true });
  };
  const cancel = () => finish(true);
  const pointerMove = event => { if (event.pointerId === sessionDrag?.pointerId) move(event); };
  const pointerFinish = event => { if (event.pointerId === sessionDrag?.pointerId) finish(event.type !== "pointerup"); };
  const touchMove = event => {
    if (event.touches.length !== 1) { finish(true); return; }
    move(event.touches[0]);
    if (sessionDrag?.active || sessionDrag?.swiping) event.preventDefault();
  };
  const touchFinish = event => {
    if (sessionDrag?.active || sessionDrag?.swiping) event.preventDefault();
    finish(event.type === "touchcancel" || event.touches.length > 0);
  };
  heading.addEventListener("pointerdown", event => {
    if (event.target.closest("button") || event.pointerType === "touch" || event.button !== 0 || sessionDrag) return;
    start(event, false);
    document.addEventListener("pointermove", pointerMove);
    document.addEventListener("pointerup", pointerFinish);
    document.addEventListener("pointercancel", pointerFinish);
    list.addEventListener("lostpointercapture", pointerFinish);
  });
  heading.addEventListener("touchstart", event => {
    if (event.target.closest("button") || sessionDrag || event.touches.length !== 1) return;
    start(event.touches[0], true);
    // Keep native scrolling until a stationary press activates reordering.
    holdTimer = setTimeout(() => {
      sessionDrag.active = true;
      lift();
    }, 400);
    document.addEventListener("touchmove", touchMove, { passive: false });
    document.addEventListener("touchend", touchFinish, { passive: false });
    document.addEventListener("touchcancel", touchFinish, { passive: false });
  }, { passive: true });
  heading.addEventListener("contextmenu", event => { if (sessionDrag?.touch) event.preventDefault(); });
}
// Disconnecting a session keeps unsent text available in this page.
const stoppedPromptDrafts = new Map();
function sessionStatus(host, row, activity = row.live) {
  if (!host.connected || navigator.onLine === false) return "Unknown";
  if (!row.live) return "Stopped";
  return activity?.status || "Unknown";
}
// Busy carries the server's short operation label, such as "deleting branch".
function setStatus(node, status, activity) {
  node.textContent = status === "Done" ? "✓ Done"
    : status === "Busy" && activity?.busyLabel ? `Busy · ${activity.busyLabel}` : status;
  node.dataset.state = status;
}

function renderNotice(node, message) {
  node.replaceChildren(text("span", message, "notice-message"), button("Reload", () => location.reload()));
  node.hidden = !message;
}
function notice(message = "") {
  renderNotice($("notice"), message);
}
async function perform(action) {
  notice();
  try { await action(); } catch (error) { notice(error.message); }
}
function receiptResult(receipt) {
  if (receipt.status === "failed" || receipt.status === "uncertain") {
    throw new Error(`${receipt.error?.message || receipt.status}. Command: ${receipt.id}. Inspect before resubmitting.`);
  }
  return receipt;
}
async function terminalReceipt(connection, method, payload, receipt, attempts = 60) {
  for (let attempt = 0; receipt.status === "accepted" && attempt < attempts; attempt++) {
    await sleep(500);
    if (connection.closed) throw new Error(`Disconnected. Inspect command ${receipt.id} before trying again.`);
    receipt = receiptResult(await connection.request(method, payload));
  }
  if (receipt.status !== "completed") throw new Error(`Command ${receipt.id} is still pending. Inspect its outcome before trying again.`);
  return receipt;
}
async function hostCommand(host, operation, payload) {
  if (!host.connected || navigator.onLine === false) throw new Error("Connect to this host while online first.");
  const envelope = { id: requestId(), serviceEpoch: host.hello.serviceEpoch, operation, payload };
  const connection = host.client;
  let receipt = receiptResult(await connection.request("host.command", envelope));
  receipt = await terminalReceipt(connection, "host.status", { serviceEpoch: envelope.serviceEpoch, commandId: envelope.id }, receipt);
  return receipt.result.sessionId;
}
function sameOwner(host, value) {
  return value?.hostId === host.hello.hostId && value?.serviceEpoch === host.hello.serviceEpoch && value?.channel === channel;
}
function setSummaries(host, value) {
  if (!sameOwner(host, value) || !Array.isArray(value.sessions)) {
    host.recovery.blocked = true;
    host.client.recoveryBlocked = true;
    host.client.close("Host identity changed. Review its registration and refresh hosts explicitly.", "host_identity_changed");
    return false;
  }
  host.sessions = value.sessions;
  host.groups = strings(value.groups);
  host.groupColors = colorMap(value.groupColors);
  cacheSummaries(host);
  for (const conversation of conversations.values()) {
    if (conversation.identity === host.hello.hostId && (!conversation.host.connected || !hosts.includes(conversation.host))) conversation.rebind(host);
  }
  if (host.historyRows) {
    const savedById = new Map();
    for (const saved of host.historyRows) if (!savedById.has(saved.id)) savedById.set(saved.id, saved);
    host.historyRows = value.sessions.map(row => ({ ...savedById.get(row.id), ...row, live: row.live }));
  }
  renderOverview();
  if ($("history-dialog").open) renderHistory();
  renderScreens();
  return true;
}
function connectHost(host, automatic = false) {
  if (host.connectPromise) return host.connectPromise;
  if (!registered(host) || pageLeaving || (automatic && (!canRecover() || host.recovery.blocked || Date.now() < host.recovery.due))) return Promise.resolve();
  if (!automatic) host.recovery = recoveryState();
  const attempt = host.attempt = (host.attempt || 0) + 1;
  host.connecting = true;
  host.client?.close(undefined, "host_setup_failed");
  host.connected = false;
  const next = new ServiceClient(record => {
    if (host.client !== next || host.attempt !== attempt) return;
    if (record.type === "disconnected") {
      const wasConnected = host.connected;
      host.connected = false;
      host.error = record.message;
      if (wasConnected && registered(host) && !pageLeaving) recoveryFailed(host.recovery, next);
      renderOverview();
      renderScreens();
      if ($("history-dialog").open) renderHistory();
      scheduleRecovery(false, 100);
    } else if (record.type === "summaries" && host.hello) setSummaries(host, record.result);
  }, connectionDiagnostics(host, "host"));
  host.client = next;
  const current = () => registered(host) && !pageLeaving && (!automatic || canRecover())
    && host.client === next && host.attempt === attempt && !next.closed;
  renderOverview();
  host.connectPromise = (async () => {
    try {
      const hello = await next.connect(channel, host.stream, host.hostId);
      if (!current()) { next.close(undefined, "host_setup_failed"); return; }
      // Remember identity for this page even when the registry has no saved pin.
      host.hostId = hello.hostId;
      host.hello = hello;
      const summaries = await next.request("sessions.subscribe");
      if (!current()) { next.close(undefined, "host_setup_failed"); return; }
      host.connected = true;
      if (!setSummaries(host, summaries)) return;
      host.error = "";
      recoverySucceeded(host.recovery, next);
      route();
    } catch (error) {
      if (host.client !== next || host.attempt !== attempt) return;
      host.connected = false; host.error = error.message;
      next.close(error.message, "host_setup_failed");
      if (registered(host) && !pageLeaving) recoveryFailed(host.recovery, next);
    } finally {
      if (host.attempt === attempt) host.connecting = false;
      host.connectPromise = null;
      renderOverview();
      // Attach this host's sessions as soon as it is back.
      scheduleRecovery(false, host.connected ? 100 : 1000);
    }
  })();
  return host.connectPromise;
}
async function connectAll() {
  if (connecting) return;
  connecting = true;
  $("connect").disabled = true;
  try {
    const response = await fetch("/v1/hosts", { cache: "no-store" });
    if (!response.ok) throw new Error(`Could not read registered hosts (${response.status}).`);
    const registry = await response.json();
    if (registry.channel !== channel || !Array.isArray(registry.hosts)) throw new Error("Invalid host registry or channel.");
    controllerLabel = registry.clientAddress ? `webui@${registry.clientAddress}` : "webui";
    const previous = hosts;
    hosts = registry.hosts.map(target => {
      const existing = previous.find(host => host.key === target.key && host.stream === target.stream
        && (!target.hostId || !host.hostId || target.hostId === host.hostId));
      if (existing) {
        existing.alias = target.alias;
        existing.enabled = target.enabled;
        return existing;
      }
      return { ...target, sessions: [], connected: false, connecting: false, recovery: recoveryState() };
    });
    for (const host of previous) {
      if (!hosts.includes(host) || host.enabled === false) {
        host.attempt = (host.attempt || 0) + 1;
        host.connecting = false;
        host.connected = false;
        host.recovery.blocked = true;
        host.client?.close("Host registration removed, disabled or changed.", "host_registration_changed");
        for (const conversation of conversations.values()) if (conversation.host === host) conversation.disconnect();
      }
    }
    registryLoaded = true;
    let cacheChanged = false;
    for (const [id, saved] of cachedHosts) {
      if (!hosts.some(host => host.hostId ? host.hostId === id : host.key === saved.key)) {
        cachedHosts.delete(id);
        cacheChanged = true;
      }
    }
    if (cacheChanged) writeLocal(cacheKey, [...cachedHosts.values()]);
    renderOverview();
    await Promise.allSettled(hosts.map(async host => {
      if (!registered(host)) return;
      if (host.connected) {
        const connection = host.client;
        const value = await connection.request("sessions.subscribe");
        if (registered(host) && host.client === connection && !connection.closed) setSummaries(host, value);
      } else await connectHost(host);
    }));
  } finally { connecting = false; $("connect").disabled = false; renderOverview(); }
}
function restartMessage(receipt) {
  if (!receipt) return "No saved server restart outcome.";
  return `Server restart ${receipt.status} (${receipt.id}).${receipt.error ? " " + receipt.error.message : ""}${receipt.result ? " Build: " + receipt.result.buildId : ""}`;
}
async function lastRestart(host) {
  host.restartMessage = restartMessage(await host.client.request("service.restart.status"));
  renderOverview();
}
async function restartHost(host, force = false) {
  if (host.restarting || !host.connected) return;
  const connection = host.client, hello = host.hello;
  if (!confirm(`${force ? "Force restart" : "Restart"} server on ${host.alias} [${channel}]?\n${force ? "Interrupts owned work." : "Active work refuses."} Saved sessions stay stopped. Installation and frontend restart are separate.`)) return;
  if (!host.connected || host.client !== connection || host.hello.serviceEpoch !== hello.serviceEpoch) throw new Error("Host connection changed; select restart again.");
  const query = { id: requestId(), serviceEpoch: hello.serviceEpoch };
  host.restarting = true;
  host.restartMessage = `Restart requested (${query.id}). Waiting for its outcome.`;
  renderOverview();
  let forceOffered = false;
  try {
    try {
      await connection.request("service.restart", { ...query, hostId: hello.hostId, force, confirmed: true });
    } catch (error) {
      if (error.delivery === "rejected" || error.delivery === "not_sent") throw error;
      // Lost acknowledgement: query the original ID only. Never replay restart.
      host.restartMessage = `Connection lost. Checking restart ${query.id}...`;
    }
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      await sleep(1000);
      if (!hosts.includes(host) || host.enabled === false) throw new Error("Host registration changed. Inspect its restart outcome before retrying.");
      if (!host.connected) await connectHost(host, true);
      if (!host.connected) continue;
      let receipt;
      try { receipt = await host.client.request("service.restart.status", query); }
      catch { continue; }
      if (!receipt || receipt.status === "accepted") continue;
      host.restartMessage = restartMessage(receipt);
      if (receipt.status === "failed") {
        forceOffered = !force && receipt.error?.code === "session_busy" && host.hello.serviceEpoch === hello.serviceEpoch;
        return;
      }
      if (receipt.status === "completed" && receipt.result?.serviceEpoch === host.hello.serviceEpoch
        && receipt.result.buildId === host.hello.buildId) {
        host.restartMessage += " Saved sessions stay stopped until explicitly resumed.";
        await connectAll();
        notice(`${host.alias}: ${host.restartMessage}`);
        return;
      }
      host.client.close("Refreshing the replacement server identity.", "server_identity_refresh");
    }
    throw new Error(`Restart ${query.id} is unconfirmed. Check Last restart or service.log before retrying.`);
  } catch (error) {
    host.restartMessage = error.message;
    throw error;
  } finally {
    host.restarting = false;
    renderOverview();
    if (forceOffered && confirm(`${host.alias}: ${host.restartMessage}\nForce restart and interrupt owned work? History/workspaces are kept; sessions stay stopped.`)) {
      await restartHost(host, true);
    }
  }
}
function hostIdentity(host) { return host.hostId || host.key; }
function uniqueHosts() {
  const result = new Map();
  for (const host of hosts) {
    const key = hostIdentity(host), previous = result.get(key);
    if (!previous || !previous.connected && host.connected) result.set(key, host);
  }
  return [...result.values()];
}
function renderHostOptions() {
  for (const id of ["host-filter", "history-host", "create-host"]) {
    const select = $(id), value = select.value;
    const selected = hosts.find(host => host.key === value);
    const visible = uniqueHosts();
    const replacement = selected && visible.find(host => hostIdentity(host) === hostIdentity(selected));
    const choices = id === "create-host" ? [] : [new Option("All hosts", "")];
    for (const host of visible) {
      const option = new Option(host.alias, host.key);
      option.disabled = id === "create-host" && (!host.connected || navigator.onLine === false);
      choices.push(option);
    }
    if (select.options.length !== choices.length || choices.some((option, index) => {
      const existing = select.options[index];
      return existing.value !== option.value || existing.text !== option.text || existing.disabled !== option.disabled;
    })) select.replaceChildren(...choices);
    const nextValue = replacement?.key || value;
    if (choices.some(option => option.value === nextValue && !option.disabled)) select.value = nextValue;
  }
}
const matchesSession = (host, row, query) => `${sessionName(row)} ${row.cwd} ${host.alias}`.toLowerCase().includes(query);
const groupsFor = host => (hostOnline(host) ? host : cachedHost(host))?.groups ?? [];
// Hosts may disagree after offline changes; the first host decides. Ungrouped is gray.
function groupColor(name) {
  if (name === ungrouped) return "var(--ungrouped)";
  for (const host of overviewHosts()) {
    const color = colorMap((hostOnline(host) ? host : cachedHost(host))?.groupColors)[name];
    if (color) return color;
  }
  return null;
}
function setGroupColor(element, name) {
  const color = groupColor(name);
  if (color) element.style.setProperty("--group-color", color); else element.style.removeProperty("--group-color");
}
async function colorGroup(name, color) {
  const targets = uniqueHosts().filter(host => hostOnline(host) && host.groups.includes(name));
  if (!targets.length) throw new Error("No connected host has this group.");
  const errors = await Promise.all(targets.map(async host => {
    try {
      if (!host.hello.capabilities.includes("host.organize.color")) throw new Error("Update this host to change group colors.");
      await organizeHost(host, { action: "color", group: name, color });
    } catch (error) { return `${host.alias}: ${error.message}`; }
  }));
  if (errors.some(Boolean)) throw new Error(errors.filter(Boolean).join(" · "));
}
function groupNames() {
  const current = new Set(overviewHosts().flatMap(groupsFor));
  return ordered(groupLayout.groups, [...current].sort()).filter(name => current.has(name));
}
function fillGroupOptions(select, value, allowNew = false) {
  const choices = [new Option(ungrouped, ""), ...groupNames().map(name => new Option(name, name))];
  if (allowNew) choices.push(new Option("+ New group…", newGroupOption));
  if (select.length !== choices.length || choices.some((option, index) => option.value !== select.options[index].value)) {
    select.replaceChildren(...choices);
  }
  select.value = choices.some(option => option.value === value) ? value : "";
}
function overviewSections() {
  const byGroup = new Map([...groupNames(), ungrouped].map(name => [name, []]));
  for (const host of overviewHosts()) {
    for (const row of overviewRows(host)) {
      if (row.archived || !(row.live || row.pinned)) continue;
      byGroup.get(groupOf(row))?.push({ host, row, key: keyOf(host, row) });
    }
  }
  const sections = [...byGroup].map(([name, entries]) => {
    // Keep first-time rows stable even when the host sorts summaries by activity.
    entries.sort((a, b) => (a.row.createdAt ?? "").localeCompare(b.row.createdAt ?? "") || a.key.localeCompare(b.key));
    const byKey = new Map(entries.map(entry => [entry.key, entry]));
    return { name, entries: sessionOrderFor(name, byKey.keys()).filter(key => byKey.has(key)).map(key => byKey.get(key)) };
  });
  const named = sections.slice(0, -1);
  return [...named.filter(section => section.entries.length), ...named.filter(section => !section.entries.length), sections.at(-1)];
}
function renderOverview() {
  const knownGroups = ordered(groupLayout.groups, groupNames());
  if (knownGroups.length > groupLayout.groups.length) { groupLayout.groups = knownGroups; saveGroupLayout(); }
  const visible = uniqueHosts();
  const connected = visible.filter(hostOnline).length;
  const selectedHost = $("create-host").value;
  renderHostOptions();
  if ($("create-dialog").open) {
    const selection = $("create-group").value;
    fillGroupOptions($("create-group"), selection);
    if ($("create-host").value !== selectedHost || $("create-group").value !== selection) refreshCreateDirectory();
  }
  $("connection-state").textContent = `${connected}/${visible.length} connected`;
  $("connection-state").className = connected ? "connected" : "";
  $("connect").textContent = hosts.length ? "Refresh hosts" : "Connect";
  $("new-session").disabled = !connected;
  $("new-group").disabled = !visible.some(host => hostOnline(host) && host.hello.capabilities.includes("host.organize"));
  renderSessionActions();
  $("hosts").replaceChildren(...visible.map(host => {
    const node = text("div", "", "host-state");
    const state = host.enabled === false ? "Disabled" : navigator.onLine === false ? "Offline"
      : host.connected ? "Connected" : host.connecting ? "Connecting" : host.recovery.blocked ? "Needs review" : "Reconnecting";
    const heading = text("div", "", "host-heading");
    const status = text("span", state, "status");
    status.dataset.state = state;
    heading.append(text("span", host.alias, "host-name"), status);
    node.append(heading);
    const actions = text("div", "", "host-actions");
    if (!host.connected && !host.connecting && host.enabled !== false) actions.append(button("Reconnect", () => perform(() => connectHost(host)), navigator.onLine === false, "button quiet"));
    if (host.hello?.capabilities.includes("service.restart")) {
      actions.append(button(host.restarting ? "Restarting..." : "Restart server", () => perform(() => restartHost(host)), !host.connected || host.restarting || navigator.onLine === false, "button quiet"));
      actions.append(button("Last restart", () => perform(() => lastRestart(host)), !host.connected || navigator.onLine === false, "button quiet"));
    }
    if (actions.childElementCount) node.append(actions);
    if (host.restartMessage) node.append(text("p", host.restartMessage, "host-message"));
    if (host.error) node.append(text("p", host.error, "host-error"));
    return node;
  }));
  if (sessionDrag) return;
  const focus = document.activeElement, entry = focus.closest("#session-list .session-entry"), section = focus.closest("#session-list .session-group");
  const rowControl = ["session-row", "session-stop", "session-menu"].find(name => focus.classList.contains(name));
  const groupControl = ["group-toggle", "group-menu"].find(name => focus.classList.contains(name));
  const query = $("search").value.toLowerCase(), filter = $("host-filter").value;
  const sections = overviewSections();
  let count = 0;
  $("session-list").replaceChildren(...sections.map(({ name, entries }, index) => {
    const matching = entries.filter(({ host, row, key }) => (!filter || host.key === filter)
      && matchesSession(host, row, query) && !pendingStops.get(key)?.message);
    count += matching.length;
    const group = text("section", "", "session-group");
    group.dataset.group = name;
    const header = text("header", "", "group-heading");
    const rows = text("div", "", "group-rows");
    rows.id = `group-rows-${index}`;
    const toggle = button("", () => {
      if (rows.hidden) groupLayout.collapsed.delete(name); else groupLayout.collapsed.add(name);
      saveGroupLayout();
      renderOverview();
    }, false, "group-toggle");
    rows.hidden = groupLayout.collapsed.has(name);
    toggle.setAttribute("aria-controls", rows.id);
    toggle.setAttribute("aria-expanded", String(!rows.hidden));
    const label = text("span", name, "group-name");
    setGroupColor(group, name);
    const size = text("span", String(matching.length), "group-count");
    const arrow = text("span", rows.hidden ? "▸" : "▾", "group-chevron");
    arrow.setAttribute("aria-hidden", "true");
    toggle.append(arrow, label, size);
    const menu = button("", () => showGroupActions(name), false, "button icon-button group-menu");
    menu.append($("menu-icon").content.cloneNode(true));
    menu.setAttribute("aria-label", `Actions for ${name}`);
    menu.setAttribute("aria-haspopup", "dialog");
    menu.setAttribute("aria-controls", "group-actions-dialog");
    header.append(toggle, menu);
    const keys = entries.map(entry => entry.key);
    if (!rows.hidden) rows.append(...matching.map(entry => renderSessionEntry(entry, name, keys)));
    group.append(header, rows);
    return group;
  }));
  if (!count) $("session-list").append(text("p", "No matching live or pinned sessions. Start a session or open History to resume one.", "empty"));
  if (entry && rowControl) findSessionEntry(entry.dataset.key)?.querySelector(`.${rowControl}`).focus({ preventScroll: true });
  if (section && groupControl) findGroupSection(section.dataset.group)?.querySelector(`.${groupControl}`).focus({ preventScroll: true });
}
function findGroupSection(name) {
  return [...$("session-list").querySelectorAll(".session-group")].find(section => section.dataset.group === name);
}
function updateBookmark(icon, pinned) {
  icon.dataset.pinned = String(Boolean(pinned));
  icon.querySelector("title").textContent = pinned ? "Pinned" : "Unpinned";
}
function sessionBookmark(pinned) {
  const icon = $("bookmark-icon").content.firstElementChild.cloneNode(true);
  updateBookmark(icon, pinned);
  return icon;
}
function sessionBell(enabled) {
  const icon = $("bell-icon").content.firstElementChild.cloneNode(true);
  icon.dataset.enabled = String(enabled);
  icon.querySelector("title").textContent = enabled ? "Notifications on" : "Notifications off";
  return icon;
}
function updateGroupLabel(label, row) {
  label.textContent = groupOf(row);
  setGroupColor(label, groupOf(row));
}
function sessionLocation(host, directory) {
  return [host.alias, directory].filter(Boolean).join(" · ");
}
function sessionMetadata(row, location) {
  const meta = text("div", "", "session-meta");
  meta.append(sessionBookmark(row.pinned), text("span", location, "row-directory"));
  return meta;
}
function renderSessionEntry({ host, row, key }, name, keys) {
  const online = hostOnline(host);
  const link = text("a", "", "session-row");
  if (online) link.href = `${sessionRoute(host, row)}${conversations.get(key)?.historyOpen() ? "/history" : ""}`;
  else { link.tabIndex = 0; link.setAttribute("role", "link"); link.setAttribute("aria-disabled", "true"); }
  link.dataset.key = key;
  link.draggable = false;
  link.addEventListener("click", event => {
    event.preventDefault();
    if (!hostOnline(host)) { notice(`Reconnect ${host.alias} before opening this session.`); return; }
    if (row.live) navigate(link.hash); else void perform(() => openHistorySession(host, row));
  });
  const heading = text("div", "", "row-heading");
  const status = text("span", "", "status");
  setStatus(status, online ? sessionStatus(host, row) : "Offline", row.live);
  heading.append(text("span", sessionName(row), "row-title"), status);
  // Bookmark beside the title, notification bell beneath it beside the directory.
  const hostId = host.hostId || cachedHost(host)?.hostId;
  link.append(sessionBookmark(row.pinned), heading, sessionBell(notifications.enabledFor({ hostId, sessionId: row.id })),
    text("span", sessionLocation(host, row.live?.project || row.cwd), "row-directory"));
  const entry = text("div", "", "session-entry");
  entry.dataset.key = key;
  setGroupColor(entry, name);
  const headingRow = text("div", "", "session-entry-heading");
  const canStop = canRequestSessionStop(host, row);
  bindSessionReorder(link, key, sessionName(row), name, keys, canStop);
  const actions = button("", () => showSessionActions(host, row), false, "button icon-button session-menu");
  actions.append($("menu-icon").content.cloneNode(true));
  actions.setAttribute("aria-label", `Actions for ${sessionName(row)}`);
  actions.setAttribute("aria-haspopup", "dialog");
  actions.setAttribute("aria-controls", "session-actions-dialog");
  headingRow.append(link, actions);
  const swipe = text("div", "", "session-swipe");
  const stop = button("Stop", () => queueSessionStop(host, row), !canStop, "session-stop");
  stop.setAttribute("aria-label", `Stop ${sessionName(row)}; history is kept`);
  swipe.append(stop, headingRow);
  entry.append(swipe);
  bindSessionDrag(headingRow, key, name, keys, stop, () => queueSessionStop(host, row));
  const runs = online ? row.live?.subagentRuns || [] : [];
  if (!runs.length) return entry;
  const details = text("details", "", "subagent-runs");
  details.open = expandedSubagents.has(key);
  details.addEventListener("toggle", () => {
    if (details.open) expandedSubagents.add(key); else expandedSubagents.delete(key);
  });
  details.append(text("summary", runs.length + (runs.length === 1 ? " worker" : " workers")));
  for (const run of runs) {
    const link = text("a", workerLabel(run) + " · " + (run.execution || run.status), "team-link");
    link.href = sessionRoute(host, row) + "/worker/" + run.runId;
    details.append(link);
  }
  const board = text("a", "Team board", "team-link");
  board.href = sessionRoute(host, row) + "/team";
  details.append(board);
  entry.append(details);
  return entry;
}
async function openHistorySession(host, row) {
  if (!hostOnline(host)) throw new Error(`Reconnect ${host.alias} before opening this session.`);
  if (host.busy) return;
  row = host.sessions.find(item => item.id === row.id);
  if (!row || row.archived) throw new Error("Session unavailable.");
  host.busy = true;
  if ($("history-dialog").open) renderHistory();
  try {
    if (!row.live) {
      if (!confirm(`Resume "${sessionName(row)}" on ${host.alias}?`)) return;
      const connection = host.client;
      await hostCommand(host, "host.resume", { sessionId: row.id });
      const summaries = await connection.request("sessions.subscribe");
      if (!hostOnline(host) || host.client !== connection || !setSummaries(host, summaries)) throw new Error("Host connection changed.");
    }
    $("history-dialog").close();
    const old = conversations.get(sessionKey(host.hostId, row.id));
    if (old && !old.connected()) await old.reconnect();
    navigate(sessionRoute(host, row));
  } finally {
    host.busy = false;
    if ($("history-dialog").open) renderHistory();
  }
}
function renderHistory() {
  const query = $("history-search").value.toLowerCase(), filter = $("history-host").value;
  const sources = filter ? hosts.filter(host => host.key === filter) : uniqueHosts();
  const entries = sources.flatMap(host => (host.historyRows || host.sessions).filter(row => matchesSession(host, row, query)).map(row => ({ host, row })));
  $("history-list").replaceChildren(...entries.map(({ host, row }) => {
    const node = text("div", "", "history-row");
    const description = text("div", "", "history-description");
    const location = [sessionLocation(host, row.cwd), sessionStatus(host, row), row.archived ? "archived" : ""].filter(Boolean).join(" · ");
    description.append(text("div", sessionName(row)), sessionMetadata(row, location));
    const open = button(row.live ? "Open" : "Resume", () => perform(() => openHistorySession(host, row)),
      !hostOnline(host) || host.busy || Boolean(row.archived));
    node.append(description, open);
    return node;
  }));
  if (!$("history-list").children.length) $("history-list").append(text("p", "No matching history on the connected hosts.", "empty"));
}
function showHistory() {
  renderHostOptions(); renderHistory();
  $("history-dialog").showModal();
  void perform(async () => {
    await Promise.all(uniqueHosts().filter(host => host.connected).map(async host => {
      const connection = host.client;
      const result = await connection.request("sessions");
      if (host.client !== connection || result.serviceEpoch !== host.hello.serviceEpoch) return;
      host.historyRows = result.sessions;
    }));
    renderHistory();
  });
}
function promptGroupName(label, current = "") {
  const answer = prompt(label, current);
  if (answer === null) return null;
  const name = answer.trim();
  if (!name || name === ungrouped || new TextEncoder().encode(name).length > 128 || /[\p{Cc}\p{Cs}]/u.test(name)) {
    throw new Error("Use a nonempty group name up to 128 UTF-8 bytes, without control characters. Ungrouped is reserved.");
  }
  return name;
}
async function organizeHost(host, change) {
  if (!hostOnline(host)) throw new Error("Host offline. Reconnect before changing sessions or groups.");
  if (!host.hello.capabilities.includes("host.organize")) throw new Error("Session organization is not supported.");
  await host.client.request("host.organize", { serviceEpoch: host.hello.serviceEpoch, ...change });
}
async function organizeGroups(change, onChanged) {
  const targets = uniqueHosts().filter(hostOnline);
  if (!targets.length) throw new Error("Connect to an execution host first.");
  const source = change.action === "rename" ? change.from : change.action === "delete" ? change.group : null;
  if (source && !targets.some(host => host.groups.includes(source))) throw new Error("No connected host has this group.");
  const errors = await Promise.all(targets.map(async host => {
    const hadSource = source && host.groups.includes(source);
    try {
      await organizeHost(host, change);
      if (hadSource && onChanged) { onChanged(); onChanged = null; }
    } catch (error) { return `${host.alias}: ${error.message}`; }
  }));
  if (errors.some(Boolean)) throw new Error(errors.filter(Boolean).join(" · "));
}
function renameGroupLayout(from, to, sections) {
  groupLayout.groups = ordered(groupLayout.groups, sections.map(section => section.name).filter(name => name !== ungrouped))
    .filter(name => name !== to).map(name => name === from ? to : name);
  const orderFor = name => sessionOrderFor(name, sections.find(section => section.name === name)?.entries.map(entry => entry.key) ?? []);
  groupLayout.sessions.set(to, ordered(orderFor(from), orderFor(to)));
  groupLayout.sessions.delete(from);
  if (groupLayout.collapsed.delete(from)) groupLayout.collapsed.add(to); else groupLayout.collapsed.delete(to);
  saveGroupLayout();
  renderOverview();
}
function moveGroup(name, delta) {
  const target = neighboringGroup(name, delta);
  if (!target) return;
  const next = ordered(groupLayout.groups, groupNames());
  const from = next.indexOf(name), to = next.indexOf(target);
  [next[from], next[to]] = [next[to], next[from]];
  groupLayout.groups = next;
  saveGroupLayout();
  renderOverview();
}
function neighboringGroup(name, delta) {
  const sections = overviewSections(), source = sections.find(section => section.name === name);
  if (!source || name === ungrouped) return;
  // Empty groups stay after populated groups, regardless of local ordering.
  const peers = sections.filter(section => section.name !== ungrouped && Boolean(section.entries.length) === Boolean(source.entries.length));
  return peers[peers.indexOf(source) + delta]?.name;
}
function showGroupActions(name) {
  groupActionsTarget = name;
  const dialog = $("group-actions-dialog");
  const online = uniqueHosts().filter(hostOnline);
  const canOrganize = online.some(host => host.hello.capabilities.includes("host.organize"));
  const editable = canOrganize && online.some(host => host.groups.includes(name));
  const action = (label, run, disabled = false) => button(label, () => {
    dialog.close();
    void perform(run);
  }, disabled);
  const choices = [action("New session here", () => showCreate({ group: name }), !online.length)];
  if (name !== ungrouped) {
    choices.push(action("Rename group", async () => {
      const to = promptGroupName("Rename group on connected hosts", name);
      if (!to || to === name) return;
      if (groupNames().includes(to) && !confirm(`Merge "${name}" into "${to}" on connected hosts?`)) return;
      const sections = overviewSections();
      await organizeGroups({ action: "rename", from: name, to }, () => renameGroupLayout(name, to, sections));
    }, !editable), action("Move up", () => moveGroup(name, -1), !neighboringGroup(name, -1)),
    action("Move down", () => moveGroup(name, 1), !neighboringGroup(name, 1)));
    const remove = action("Delete group", async () => {
      const count = uniqueHosts().filter(hostOnline).reduce((total, host) => total + host.sessions.filter(row => row.group === name).length, 0);
      if (!confirm(`Delete "${name}" on connected hosts and move ${count} ${count === 1 ? "session" : "sessions"} to Ungrouped?`)) return;
      await organizeGroups({ action: "delete", group: name });
      if (overviewHosts().some(host => !hostOnline(host) && groupsFor(host).includes(name))) return;
      groupLayout.groups = groupLayout.groups.filter(group => group !== name);
      groupLayout.sessions.delete(name);
      groupLayout.collapsed.delete(name);
      saveGroupLayout();
      renderOverview();
    }, !editable);
    remove.classList.add("danger");
    choices.push(remove);
  }
  const current = groupColor(name);
  const colorable = online.some(host => host.groups.includes(name) && host.hello.capabilities.includes("host.organize.color"));
  const pickColor = color => { dialog.close(); void perform(() => colorGroup(name, color)); };
  const swatches = groupPalette.map(([label, color]) => {
    const swatch = button("", () => pickColor(color), !colorable, "group-swatch");
    swatch.style.setProperty("--swatch", color);
    swatch.setAttribute("aria-label", label);
    swatch.title = `${label} ${color}`;
    swatch.setAttribute("aria-pressed", String(color === current));
    return swatch;
  });
  const custom = document.createElement("input");
  custom.type = "color";
  custom.className = "group-custom-color";
  custom.value = hexColor(current) ? current : "#8caaee";
  custom.disabled = !colorable;
  custom.title = "Custom color";
  custom.setAttribute("aria-label", "Custom color");
  custom.addEventListener("change", () => pickColor(custom.value.toLowerCase()));
  $("group-actions-colors").replaceChildren(...swatches, custom);
  $("group-actions-colors").hidden = name === ungrouped;
  $("group-actions-name").textContent = name;
  $("group-actions-status").textContent = name === ungrouped ? ""
    : !canOrganize ? "Connect to a host that supports session organization to edit this group."
    : !editable ? "No connected host has this group."
    : overviewHosts().some(host => !hostOnline(host) && groupsFor(host).includes(name))
      ? "Group changes apply only to connected hosts. Offline copies stay unchanged." : "";
  $("group-actions-buttons").replaceChildren(...choices);
  dialog.showModal();
}
function createHost() { return hosts.find(host => host.key === $("create-host").value); }
function defaultDirectory(rows, group) {
  let newest, matching;
  const later = (row, previous) => {
    if (!previous) return true;
    const createdAt = row.createdAt ?? "", previousCreatedAt = previous.createdAt ?? "";
    return createdAt > previousCreatedAt || (createdAt === previousCreatedAt && row.id < previous.id);
  };
  for (const row of rows) {
    if (row.archived) continue;
    if (later(row, newest)) newest = row;
    if (groupOf(row) === group && later(row, matching)) matching = row;
  }
  return matching?.cwd ?? newest?.cwd ?? "";
}
function showCreate({ host = null, directory = "", group = ungrouped } = {}) {
  renderHostOptions();
  host ||= uniqueHosts().find(hostOnline);
  if (!host || !hostOnline(host)) { notice("Connect to an execution host first."); return; }
  $("create-host").value = host.key;
  fillGroupOptions($("create-group"), group);
  directoryEdited = false;
  $("cwd").value = directory || defaultDirectory(host.sessions, $("create-group").value || ungrouped);
  $("cwd").setCustomValidity("");
  $("create-dialog").showModal();
  refreshDirectories();
}
function refreshCreateDirectory() {
  if (!directoryEdited) $("cwd").value = defaultDirectory(createHost()?.sessions ?? [], $("create-group").value || ungrouped);
  $("cwd").setCustomValidity("");
  refreshDirectories();
}

// Touch taps can blur the input before the option's click fires; keep the list until the press resolves.
let directoryTimer, directoryGeneration = 0, directorySelection = -1, directoryEdited = false, pressingDirectory = false;
function clearDirectories() {
  clearTimeout(directoryTimer);
  directoryGeneration++;
  directorySelection = -1;
  $("cwd-suggestions").replaceChildren();
  $("cwd-suggestions").hidden = true;
  $("cwd").setAttribute("aria-expanded", "false");
  $("cwd").removeAttribute("aria-activedescendant");
  directoryStatus("");
}
function directoryStatus(message) {
  $("cwd-status").textContent = message;
  $("cwd-status").hidden = !message;
}
function selectDirectory(path) {
  directoryEdited = true;
  $("cwd").value = path.endsWith("/") ? path : path + "/";
  $("cwd").setCustomValidity("");
  $("cwd").focus();
  refreshDirectories();
}
function renderDirectories(paths) {
  directorySelection = -1;
  $("cwd").removeAttribute("aria-activedescendant");
  $("cwd-suggestions").replaceChildren(...paths.map((path, index) => {
    const option = text("div", path, "directory-option");
    option.id = `cwd-option-${index}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    // Keep input focus for mouse presses. Cancelling pointerdown instead drops the tap's click in some iOS WebKit builds.
    option.addEventListener("mousedown", event => event.preventDefault());
    option.addEventListener("click", () => { pressingDirectory = false; selectDirectory(path); });
    return option;
  }));
  $("cwd-suggestions").hidden = !paths.length;
  $("cwd").setAttribute("aria-expanded", String(Boolean(paths.length)));
}
function refreshDirectories() {
  clearDirectories();
  if (!$("create-dialog").open) return;
  const host = createHost();
  if (!host || !hostOnline(host)) { directoryStatus("Connect to this host while online for suggestions."); return; }
  const value = $("cwd").value.trim();
  if (!value) {
    // Host summaries are already ordered by most recent session activity.
    const paths = [...new Set(host.sessions.map(row => row.cwd))].slice(0, 10);
    renderDirectories(paths);
    directoryStatus(paths.length ? "Recent directories" : "Type an absolute path or ~/ to browse directories.");
    return;
  }
  if (!value.startsWith("/") && value !== "~" && !value.startsWith("~/")) {
    directoryStatus("Use an absolute directory path or ~/ on the host.");
    return;
  }
  const generation = directoryGeneration, connection = host.client, epoch = host.hello.serviceEpoch;
  const current = () => generation === directoryGeneration && $("create-dialog").open
    && host.client === connection && host.hello.serviceEpoch === epoch;
  const slash = value.lastIndexOf("/");
  const parent = value === "~" ? "~" : value.slice(0, slash + 1);
  const prefix = value === "~" ? "" : value.slice(slash + 1);
  directoryTimer = setTimeout(async () => {
    const paths = [];
    let offset;
    directoryStatus("Loading directories...");
    try {
      do {
        const page = await connection.request("host.directories", { serviceEpoch: epoch, path: parent, ...(offset === undefined ? {} : { offset }) });
        if (!current()) return;
        paths.push(...page.entries.filter(path => path.slice(path.lastIndexOf("/") + 1).startsWith(prefix)));
        offset = page.nextOffset;
      } while (paths.length < 10 && offset !== null);
      renderDirectories(paths.slice(0, 10));
      directoryStatus(paths.length ? "" : "No matching directories.");
    } catch (error) {
      if (current()) directoryStatus(`Could not suggest directories: ${error.message}`);
    }
  }, 150);
}
function renderScreens() {
  for (const [key, conversation] of conversations) {
    conversation.setScreen(key === activeKey, activeScreen);
    conversation.syncRow(conversation.host.sessions.find(row => row.id === conversation.id));
  }
  $("overview").hidden = Boolean(activeKey);
}
function navigate(hash, replace = false) {
  if (location.hash !== hash) {
    history[replace ? "replaceState" : "pushState"]({ back: replace ? null : location.hash }, "", hash || location.pathname + location.search);
  }
  route();
}
function backTo(hash) {
  if (history.state?.back === hash) history.back();
  else navigate(hash, true);
}
function route() {
  const match = /^#sessions\/([\w-]{1,128})\/([\w-]{1,128})(?:\/(options|history|team|(?:team|worker)\/[\w-]{1,128}))?$/.exec(location.hash);
  const previousKey = activeKey, previousScreen = activeScreen;
  if (!match) {
    // Keep old single-host bookmarks usable, without implicitly resuming history.
    const legacy = /^#sessions\/([\w-]{1,128})$/.exec(location.hash);
    const local = hosts.find(host => host.key === "local" && host.connected);
    if (legacy && local) { navigate(sessionRoute(local, { id: legacy[1] }), true); return; }
    activeKey = null; activeScreen = "overview";
    renderScreens();
    if (previousKey) {
      ([...$("session-list").querySelectorAll("a")].find(link => link.dataset.key === previousKey) || $("overview")).focus({ preventScroll: true });
    }
    return;
  }
  const key = sessionKey(match[1], match[2]);
  let conversation = conversations.get(key);
  if (!conversation) {
    const host = hosts.find(host => host.connected && host.hello.hostId === match[1]);
    const row = host?.sessions.find(row => row.id === match[2]);
    if (!host || !row?.live) {
      activeKey = null; activeScreen = "overview"; renderScreens();
      if (!connecting) notice(!host ? "This host is unavailable. Reconnect it from Overview."
        : "This session is stopped or unavailable. Open History to resume it explicitly.");
      return;
    }
    conversation = createConversation(host, row);
    conversations.set(key, conversation);
    $("panels").append(conversation.element);
    void conversation.reconnect();
  }
  activeKey = key;
  activeScreen = match[3] || "conversation";
  renderScreens();
  if (previousKey !== key || previousScreen !== activeScreen) conversation.show();
  renderOverview();
}
function detachConversation(key) {
  const conversation = conversations.get(key);
  if (!conversation) return;
  if (conversation.draft()) stoppedPromptDrafts.set(key, conversation.draft());
  conversation.dispose();
  conversation.element.remove(); conversations.delete(key);
  if (activeKey === key) navigate("", true);
  renderScreens(); renderOverview();
}

// Safari keeps the layout viewport tall while the software keyboard is open.
// Follow keyboard panning, but keep the shell inside the layout viewport when
// rotation leaves a stale visual-viewport offset. innerHeight can shrink with the
// keyboard, so use the root clientHeight for the layout viewport bounds.
function fitViewport() {
  const viewport = window.visualViewport;
  if (!viewport || viewport.scale !== 1) return;
  const layoutHeight = document.documentElement.clientHeight;
  const height = Math.min(viewport.height, layoutHeight);
  const top = Math.max(0, Math.min(viewport.offsetTop, layoutHeight - height));
  document.documentElement.style.setProperty("--viewport-height", `${height}px`);
  document.documentElement.style.setProperty("--viewport-top", `${top}px`);
  // Treat a large viewport reduction as a keyboard, rather than browser chrome.
  document.documentElement.classList.toggle("keyboard-open", layoutHeight - height > 150);
}
let viewportFrame;
function scheduleViewportFit() {
  cancelAnimationFrame(viewportFrame);
  viewportFrame = requestAnimationFrame(fitViewport);
}
window.visualViewport?.addEventListener("resize", scheduleViewportFit);
window.visualViewport?.addEventListener("scroll", scheduleViewportFit);
window.addEventListener("resize", scheduleViewportFit);
window.addEventListener("pageshow", scheduleViewportFit);
window.screen.orientation?.addEventListener("change", scheduleViewportFit);
fitViewport();

let viewportDiagnosticsTimer;
function toggleViewportDiagnostics() {
  const existing = $("viewport-diagnostics");
  if (existing) {
    clearInterval(viewportDiagnosticsTimer);
    existing.remove();
    return;
  }
  const panel = text("pre");
  panel.id = "viewport-diagnostics";
  panel.setAttribute("aria-label", "Layout diagnostics");
  document.body.append(panel);
  const update = () => {
    const viewport = window.visualViewport;
    const prompt = document.querySelector('.conversation:not([hidden]) .chat-screen:not([hidden]) [data-id="prompt"]');
    const bounds = node => {
      if (!node) return "-";
      const rect = node.getBoundingClientRect();
      return `${Math.round(rect.top)}..${Math.round(rect.bottom)}`;
    };
    const scrolls = [];
    for (let node = prompt; node; node = node.parentElement) {
      if (node.scrollTop) scrolls.push(`${node.dataset.id || node.id || node.tagName}=${Math.round(node.scrollTop)}`);
    }
    const mode = navigator.standalone || matchMedia("(display-mode: standalone)").matches ? "home-screen" : "browser";
    const shell = getComputedStyle(document.body);
    // Read geometry only: never include prompt text, session data or host details.
    panel.textContent = [
      `Layout diagnostics v1 (${mode})`,
      `visual top/height: ${viewport ? `${Math.round(viewport.offsetTop)} / ${Math.round(viewport.height)}` : "unavailable"}`,
      `scale: ${viewport?.scale ?? "-"} | inner/doc height: ${innerHeight}/${document.documentElement.clientHeight}`,
      `window scrollY: ${Math.round(scrollY)} | visual pageTop: ${viewport ? Math.round(viewport.pageTop) : "-"}`,
      `shell CSS top/height: ${shell.top} / ${shell.height}`,
      `body bounds: ${bounds(document.body)}`,
      `chat bounds: ${bounds(prompt?.closest(".chat-screen"))}`,
      `composer bounds: ${bounds(prompt?.closest(".composer"))}`,
      `input bounds: ${bounds(prompt)}`,
      `focus: ${document.activeElement?.dataset.id || document.activeElement?.tagName}`,
      `ancestor scrollTop: ${scrolls.join(", ") || "all zero"}`,
      "Toggle in Options. Screenshot with keyboard open.",
    ].join("\n");
    // Keep the readout visible even if the app shell has been panned offscreen.
    panel.style.top = `${Math.max(0, viewport?.offsetTop ?? 0) + 6}px`;
  };
  update();
  viewportDiagnosticsTimer = setInterval(update, 100);
}

$("refresh-app").addEventListener("click", () => location.reload());
$("settings").addEventListener("click", () => {
  $("settings-dialog").showModal();
  void notifications.refresh();
});
$("settings-close").addEventListener("click", () => $("settings-dialog").close());
if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", event => {
  const data = event.data;
  if (data?.type === "pi-console-notification" && typeof data.path === "string"
    && /^\/#sessions\/[\w-]{1,128}\/[\w-]{1,128}$/.test(data.path)) {
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
    navigate(data.path.slice(1));
    scheduleRecovery(true);
  }
});
$("connection-form").addEventListener("submit", event => { event.preventDefault(); perform(connectAll); });
$("new-session").addEventListener("click", () => showCreate());
$("new-group").addEventListener("click", () => perform(async () => {
  const group = promptGroupName("New group on connected hosts");
  if (group) await organizeGroups({ action: "add", group });
}));
// Every floating panel is a modal <dialog>, and any of them closes on a tap outside it. A tap on the
// backdrop targets the dialog itself, as does a tap in its padding, so compare against its bounds.
// Both pointerdown and click must be outside so a drag out of the dialog doesn't close it.
function backdropDialog(event) {
  const dialog = event.target;
  if (!(dialog instanceof HTMLDialogElement) || !dialog.open) return null;
  const rect = dialog.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right
    || event.clientY < rect.top || event.clientY > rect.bottom ? dialog : null;
}
let backdropPressed = null;
document.addEventListener("pointerdown", event => { backdropPressed = backdropDialog(event); });
document.addEventListener("click", event => {
  const dialog = backdropDialog(event);
  if (dialog && dialog === backdropPressed) dialog.close();
  backdropPressed = null;
});
$("group-actions-close").addEventListener("click", () => $("group-actions-dialog").close());
$("group-actions-dialog").addEventListener("close", () => {
  const name = groupActionsTarget;
  groupActionsTarget = null;
  if (!$("create-dialog").open) (findGroupSection(name)?.querySelector(".group-menu") || $("overview")).focus({ preventScroll: true });
});
$("session-actions-close").addEventListener("click", () => $("session-actions-dialog").close());
$("session-actions-dialog").addEventListener("close", () => {
  if (!sessionActionsTarget) return;
  const { key } = sessionActionsTarget;
  sessionActionsTarget = null;
  if (!$("create-dialog").open) {
    (findSessionEntry(key)?.querySelector(".session-menu") || $("overview"))
      .focus({ preventScroll: true });
  }
});
$("session-actions-create").addEventListener("click", () => {
  if (!sessionActionsTarget) return;
  const { host, id } = sessionActionsTarget;
  const row = host.sessions.find(row => row.id === id);
  if (!row || !hostOnline(host)) return;
  $("session-actions-dialog").close();
  showCreate({ host, directory: row.live?.project || row.cwd, group: groupOf(row) });
});
function sessionOrganizationIssue(host, row) {
  return !hostOnline(host) ? "Host offline. Reconnect before changing this session."
    : !row || row.archived ? "Session unavailable."
    : !host.hello.capabilities.includes("host.organize") ? "This host does not support session organization." : "";
}
async function organizeSession(host, id, change) {
  if (!hostOnline(host)) throw new Error("Host offline. Reconnect before changing this session.");
  const row = host.sessions.find(row => row.id === id && !row.archived);
  if (!row) throw new Error("Session unavailable.");
  await change(host, row);
}
async function assignSessionGroup(host, row, selected) {
  const assign = group => organizeHost(host, { action: "assign", sessionId: row.id, group });
  if (selected === newGroupOption) {
    const group = promptGroupName("New group on connected hosts");
    if (group) await Promise.all([organizeGroups({ action: "add", group }), assign(group)]);
  } else if ((selected || null) !== (row.group ?? null)) await assign(selected || null);
}
function changeSessionOrganization(change) {
  if (!sessionActionsTarget) return;
  const { host, id } = sessionActionsTarget;
  $("session-actions-dialog").close();
  void perform(() => organizeSession(host, id, change));
}
$("session-actions-pin").addEventListener("click", () => changeSessionOrganization((host, row) =>
  organizeHost(host, { action: "pin", sessionId: row.id, pinned: !row.pinned })));
$("session-actions-move").addEventListener("click", () => {
  const selected = $("session-actions-group").value;
  changeSessionOrganization((host, row) => assignSessionGroup(host, row, selected));
});
$("session-actions-stop").addEventListener("click", () => {
  if (!sessionActionsTarget) return;
  const { host, id } = sessionActionsTarget;
  const row = host.sessions.find(row => row.id === id);
  if (!canRequestSessionStop(host, row)
    || !confirm(`Stop "${sessionName(row)}" on ${host.alias}? Active work will be interrupted; history is preserved.`)) return;
  const stop = prepareSessionStop(host, row);
  $("session-actions-dialog").close();
  notice();
  renderOverview();
  void stop();
});
$("cancel-create").addEventListener("click", () => $("create-dialog").close());
$("create-host").addEventListener("change", refreshCreateDirectory);
$("create-group").addEventListener("change", refreshCreateDirectory);
$("create-dialog").addEventListener("close", clearDirectories);
$("create-form").addEventListener("submit", event => {
  event.preventDefault();
  const host = createHost();
  const group = $("create-group").value;
  const cwd = $("cwd").value.trim();
  if (!cwd.startsWith("/") && cwd !== "~" && !cwd.startsWith("~/")) {
    $("cwd").setCustomValidity("Use an absolute directory path or ~/ on the host.");
    $("cwd").reportValidity();
    return;
  }
  const submit = $("create-form").querySelector('[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  perform(async () => {
    try {
      if (!host || !hostOnline(host)) throw new Error("Connect to this host while online first.");
      const connection = host.client, epoch = host.hello.serviceEpoch;
      const path = cwd.startsWith("~")
        ? (await connection.request("host.directories", { serviceEpoch: epoch, path: cwd })).path : cwd;
      if (host.client !== connection || host.hello.serviceEpoch !== epoch) throw new Error("Host connection changed; create the session again.");
      const id = await hostCommand(host, "host.create", { cwd: path, ...(group && { group }) });
      setSummaries(host, await host.client.request("sessions.subscribe"));
      $("create-dialog").close();
      navigate(sessionRoute(host, { id }));
      const conversation = conversations.get(sessionKey(host.hello.hostId, id));
      if (conversation) {
        await conversation.reconnect();
        if (conversation.connected()) await conversation.acquireInitialControl();
      }
    } finally { submit.disabled = false; }
  });
});
$("cwd").addEventListener("input", () => { directoryEdited = true; $("cwd").setCustomValidity(""); refreshDirectories(); });
$("cwd").addEventListener("focus", () => { pressingDirectory = false; refreshDirectories(); });
$("cwd").addEventListener("blur", () => { if (!pressingDirectory) clearDirectories(); });
$("cwd-suggestions").addEventListener("pointerdown", () => { pressingDirectory = true; });
$("cwd-suggestions").addEventListener("pointercancel", () => { pressingDirectory = false; });
$("cwd").addEventListener("keydown", event => {
  if (event.isComposing) return;
  const options = [...$("cwd-suggestions").children];
  if (event.key === "Escape" && options.length) { event.preventDefault(); clearDirectories(); return; }
  if (["ArrowDown", "ArrowUp"].includes(event.key) && options.length) {
    event.preventDefault();
    directorySelection = directorySelection < 0 ? (event.key === "ArrowDown" ? 0 : options.length - 1)
      : (directorySelection + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
    options.forEach((option, index) => option.setAttribute("aria-selected", String(index === directorySelection)));
    const selected = options[directorySelection];
    $("cwd").setAttribute("aria-activedescendant", selected.id);
    selected.scrollIntoView({ block: "nearest" });
  } else if (event.key === "Enter" && directorySelection >= 0) {
    event.preventDefault();
    selectDirectory(options[directorySelection].textContent);
  }
});
$("search").addEventListener("input", renderOverview);
$("host-filter").addEventListener("change", renderOverview);
$("history").addEventListener("click", showHistory);
$("close-history").addEventListener("click", () => $("history-dialog").close());
$("history-search").addEventListener("input", renderHistory);
$("history-host").addEventListener("change", renderHistory);
function refreshViewedStatus() {
  conversations.get(activeKey)?.viewed();
  renderOverview(); renderScreens();
}
function returnToPage() {
  if (!document.hidden) void notifications.refresh();
  refreshViewedStatus();
  scheduleRecovery(true);
}
// Enable :active feedback on iOS even for controls outside the swipe rows.
document.addEventListener("touchstart", () => {}, { passive: true });
window.addEventListener("focus", returnToPage);
document.addEventListener("visibilitychange", returnToPage);
window.addEventListener("online", returnToPage);
window.addEventListener("offline", () => { scheduleRecovery(); refreshViewedStatus(); });
window.addEventListener("hashchange", route);
window.addEventListener("popstate", route);
window.addEventListener("pagehide", event => {
  pageLeaving = true;
  for (const pending of pendingStops.values()) {
    clearTimeout(pending.timer);
    pending.message?.remove();
  }
  pendingStops.clear();
  scheduleRecovery();
  for (const host of hosts) {
    host.attempt = (host.attempt || 0) + 1;
    host.connecting = false;
    host.connected = false;
    host.client?.close(undefined, "pagehide");
  }
  for (const conversation of conversations.values()) {
    if (event.persisted) conversation.disconnect("Page suspended.", "pagehide");
    else conversation.dispose("pagehide");
  }
});
window.addEventListener("pageshow", () => {
  pageLeaving = false;
  returnToPage();
});
void perform(connectAll);

function createConversation(host, row) {
  const element = document.getElementById("conversation-template").content.firstElementChild.cloneNode(true);
  const panelId = "session-" + requestId();
  element.id = panelId;
  const $ = id => element.querySelector('[data-id="' + id + '"]');
  $("prompt").id = panelId + "-prompt";
  $("prompt-label").htmlFor = $("prompt").id;
  $("session-notification-status").id = panelId + "-notification-status";
  $("session-notifications").setAttribute("aria-describedby", $("session-notification-status").id);
  $("quick-notification-status").id = panelId + "-quick-notification-status";
  $("quick-notifications").setAttribute("aria-describedby", $("quick-notification-status").id);
  $("handoff-title").id = panelId + "-handoff-title";
  $("handoff-dialog").setAttribute("aria-labelledby", $("handoff-title").id);
  $("handoff-instructions").id = panelId + "-handoff-instructions";
  $("handoff-label").htmlFor = $("handoff-instructions").id;
  const bookmark = sessionBookmark(row.pinned);
  $("session-meta").prepend(bookmark);
  updateGroupLabel($("session-group"), row);
  $("session-title").textContent = sessionName(row);
  $("session-directory").textContent = sessionLocation(host, row.cwd);
  const selectedId = row.id;
  const identity = host.hello.hostId;
  const key = sessionKey(identity, selectedId);
  $("prompt").value = stoppedPromptDrafts.get(key) || "";
  stoppedPromptDrafts.delete(key);
  $("options-title").textContent = sessionName(row);
  $("session-id").textContent = selectedId;
  let copyResetTimer;
  $("copy-session-id").addEventListener("click", async () => {
    const button = $("copy-session-id");
    clearTimeout(copyResetTimer);
    try {
      await navigator.clipboard.writeText(selectedId);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Copy failed";
    }
    copyResetTimer = setTimeout(() => { button.textContent = "Copy"; }, 2000);
  });
  let client, hello, snapshot, attachment, grant, owner;
  let busy = false, connected = false, disposed = false, startingHandoff = false;
  let reconnectPromise, reconnectingClient, recoverPromise, connectionAttempt = 0, recoveryAllowed = true;
  let controlIntent, controlGeneration = 0, controlAcquiring, restoringControl;
  const recovery = recoveryState();
  let streamSequence = 0, authoritySequence = 0, runtimeRevision = 0;
  let refreshTimer, refreshing = false, dirty = false;
  let transcriptKey = "", interactionKey = "";
  let following = true, savedScrollTop = 0;
  let viewedResponse, viewFrame;
  const transcriptCache = () => ({ transcriptEntries: new Map(), assistantGroups: new Map(), activityGroups: new Map() });
  const mainTranscript = transcriptCache(), { activityGroups } = mainTranscript;
  let currentActivity;
  const answerDrafts = new Map(), submittedAnswers = new Set();
  const sessionNotifications = notifications.bindSession($("session-notifications"), $("session-notification-status"),
    () => ({ hostId: identity, sessionId: selectedId }));
  const headerNotifications = notifications.bindSession($("quick-notifications"), $("quick-notification-status"),
    () => ({ hostId: identity, sessionId: selectedId }));
  function renderOrganization() {
    const issue = sessionOrganizationIssue(host, row);
    $("session-pin").setAttribute("aria-checked", String(Boolean(row.pinned)));
    $("session-pin").disabled = $("session-group-select").disabled = Boolean(issue);
    fillGroupOptions($("session-group-select"), row.group ?? "", true);
    $("organization-status").textContent = issue;
  }
  function changeOrganization(change) {
    notice();
    // Host summaries re-render on success; restore the controls only after a failure or a cancelled new-group prompt.
    void organizeSession(host, selectedId, change).then(() => {
      if ($("session-group-select").value === newGroupOption) renderOrganization();
    }, error => { notice(error.message); renderOrganization(); });
  }
  $("session-pin").addEventListener("click", () => changeOrganization((host, row) =>
    organizeHost(host, { action: "pin", sessionId: row.id, pinned: !row.pinned })));
  $("session-group-select").addEventListener("change", event => {
    const selected = event.target.value;
    changeOrganization((host, row) => assignSessionGroup(host, row, selected));
  });
  renderOrganization();
  const settingFields = new Map();
  let models = [], thinkingLevels = [], optionsKey = "", optionsLoad = null, optionsError = "";
  let screen = "conversation";
  let historyCache, historyRead, historyLoading = false, historyError = "", historyOperation;
  let historyScope = "full", historyRows = [], historySelection;
  const historyButtons = new Map();
  // Each setting renders twice: full size in Session settings and compact in the header's quick panel.
  for (const [id, label, shortLabel, operation, kind, choices] of [
    ["access", "Agent access mode", "Access", "access.set", "steps", [["readonly", "Read only"], ["ask", "Ask"], ["edit", "Edit"], ["full", "Full access"]]],
    ["integration", "Workspace integration", "Merge", "integration.set", "steps", [["ask", "Ask"], ["allowed", "Allowed"]]],
    ["model", "Model", "Model", "model.set", "select", []],
    ["thinking", "Thinking level", "Think", "thinking.set", "steps", []],
  ]) {
    const field = { kind, operation, choices, views: [] };
    const section = $(id === "access" || id === "integration" ? "permission-fields" : "settings-fields");
    for (const compact of [false, true]) {
      const fieldId = `${panelId}-${id}${compact ? "-quick" : ""}`;
      const view = { compact };
      if (kind === "select") {
        const select = view.control = document.createElement("select");
        select.id = fieldId;
        const labelNode = text("label", compact ? shortLabel : label, compact ? "quick-row" : undefined);
        labelNode.htmlFor = select.id;
        if (compact) select.setAttribute("aria-label", label);
        labelNode.append(select);
        (compact ? $("quick-fields") : section).append(labelNode);
        select.addEventListener("change", () => apply(select.value));
      } else {
        const group = view.control = document.createElement("fieldset");
        group.className = compact ? "quick-steps" : "setting-steps";
        group.dataset.setting = id;
        view.name = fieldId;
        // The checked radio already announces the value, so the visible copy is hidden from assistive tech.
        view.current = text("span", "", "step-value");
        view.current.setAttribute("aria-hidden", "true");
        view.track = text("div", "", "steps");
        if (compact) {
          const row = text("div", "", "quick-row");
          const name = text("span", shortLabel);
          name.setAttribute("aria-hidden", "true");
          row.append(name, view.track, view.current);
          group.append(text("legend", label, "sr-only"), row);
        } else {
          const legend = text("legend", "");
          legend.append(text("span", label), view.current);
          group.append(legend, view.track);
        }
        (compact ? $("quick-fields") : section).append(group);
        view.track.addEventListener("change", event => {
          syncSteps(view);
          apply(event.target.value);
        });
      }
      field.views.push(view);
    }
    settingFields.set(id, field);
    function apply(value) {
      // Another command is running: put the control back instead of queueing this change.
      if (busy) { renderSettings(); return; }
      const payload = id === "model" ? { provider: JSON.parse(value)[0], modelId: JSON.parse(value)[1] }
        : id === "thinking" ? { level: value } : { mode: value };
      // Show the chosen value until the command settles, so renders in between don't snap it back.
      field.pending = value;
      run(async () => {
        try {
          const captured = context();
          const receipt = await command(operation, payload);
          await terminalReceipt(captured.client, "command.status", { serviceEpoch: hello.serviceEpoch, commandId: receipt.id }, receipt);
          if (sameContext(captured)) applySnapshot(await captured.client.request("snapshot", snapshotQuery(snapshot, hello)));
        } finally { field.pending = undefined; }
      });
    }
  }
  // Fills the line up to the checked stop, shows its label, and sets data-value for the colour.
  function syncSteps(view, fallback = "") {
    const inputs = [...view.track.querySelectorAll("input")];
    const index = inputs.findIndex(input => input.checked);
    const last = Math.max(inputs.length - 1, 1);
    view.track.style.setProperty("--last", String(last));
    view.track.style.setProperty("--progress", String(Math.max(index, 0) / last));
    view.track.dataset.selected = String(index >= 0);
    inputs.forEach((input, i) => input.parentElement.style.setProperty("--i", String(i)));
    const checked = inputs[index];
    view.control.dataset.value = checked?.value ?? "";
    view.current.textContent = checked ? view.compact ? checked.value : checked.dataset.label : fallback;
  }
  function notice(message = "") {
    renderNotice($("notice"), message);
  }
  function grantCurrent() {
    return connected && grant && owner?.controller?.attachmentId === attachment && owner.controller.grantId === grant.grantId;
  }
  function controlsCurrent() {
    return navigator.onLine !== false && !pageLeaving && registered(host) && host.connected && row.live && grantCurrent();
  }
  function clearControlIntent() {
    controlIntent = null;
    ++controlGeneration;
    const acquiring = controlAcquiring;
    controlAcquiring = null;
    // Detaching also cancels an automatic acquire already delivered to the service.
    if (acquiring && sameContext(acquiring.context)) acquiring.context.client.close(undefined, "session_reconnect");
  }
  function setControlRuntime(revision, nextOwner = owner) {
    if (runtimeRevision === revision) return;
    // Updates without an owner don't replace the last observed controller.
    const controller = nextOwner?.controller;
    // History changes fence the runtime before any confirmation is asked. Keep
    // the current grant only for our operation and only if the owner still names it.
    const keepGrant = historyOperation && grant && historyOperation.token === grant.token
      && historyOperation.client === client && historyOperation.attachment === attachment
      && controller?.attachmentId === attachment && controller.grantId === grant.grantId;
    if (keepGrant || controlIntent?.startup) {
      if (controlIntent) controlIntent.runtimeRevision = revision;
    } else clearControlIntent();
    if (!keepGrant) grant = null;
    runtimeRevision = revision;
  }
  function intentMatches() {
    return controlIntent && controlIntent.host === host && registered(host) && row.live
      && !host.recovery.blocked && !host.client?.recoveryBlocked
      && !["stopping", "stopped", "failed"].includes(owner?.phase)
      && controlIntent.hostId === hello?.hostId && controlIntent.hostId === host.hello?.hostId
      && controlIntent.serviceEpoch === hello?.serviceEpoch && controlIntent.serviceEpoch === host.hello?.serviceEpoch
      && controlIntent.runtimeRevision === runtimeRevision;
  }
  function canRenewControl() {
    return !disposed && !pageLeaving && navigator.onLine !== false && !client?.closed && grantCurrent() && intentMatches();
  }
  function observeControlOwner() {
    if (!controlIntent) return;
    if (!intentMatches()) { clearControlIntent(); return; }
    const controller = owner?.controller;
    if (!controller) return;
    if (controller.attachmentId === controlIntent.controller?.attachmentId && controller.grantId === controlIntent.controller?.grantId) {
      if (grantCurrent() && owner.phase === "ready") controlIntent.startup = false;
      return;
    }
    if (controlAcquiring?.generation === controlGeneration && controller.attachmentId === attachment) {
      controlIntent.controller = { ...controller };
    } else clearControlIntent();
  }
  function context() { return { client, selectedId, attachment, runtimeRevision }; }
  function sameContext(captured) {
    return !disposed && connected && captured.client === client && !captured.client?.closed && captured.selectedId === selectedId
      && captured.attachment === attachment && captured.runtimeRevision === runtimeRevision;
  }
  async function run(action) {
    if (busy) return;
    busy = true;
    notice();
    renderControls();
    try { await action(); }
    catch (error) { notice(error.message); }
    finally { busy = false; renderControls(); }
  }
  async function command(operation, payload = {}) {
    if (!snapshot || !connected) throw new Error("Select a live session first");
    const envelope = { version: 1, id: requestId(), sessionId: selectedId,
      serviceEpoch: hello.serviceEpoch, runtimeRevision, operation, payload };
    if (operation !== "control.acquire" && operation !== "control.takeover") {
      if (!controlsCurrent()) throw new Error("Take control before changing this session");
      envelope.controlToken = grant.token;
    }
    const connection = client;
    $("command-status").textContent = `${operation}: sending (${envelope.id})`;
    let receipt;
    try { receipt = receiptResult(await connection.request("command", envelope)); }
    catch (error) {
      if (error.delivery === "uncertain") {
        $("command-status").textContent = `${operation}: outcome unknown (${envelope.id}). Check before retrying.`;
        error.message += ` Command: ${envelope.id}. Inspect before resubmitting.`;
      }
      throw error;
    }
    if (operation.startsWith("control.") || operation === "team.message") {
      receipt = await terminalReceipt(connection, "command.status", { serviceEpoch: envelope.serviceEpoch, commandId: envelope.id }, receipt);
    }
    $("command-status").textContent = `${operation}: ${receipt.status} (${receipt.id})`;
    scheduleRefresh();
    return receipt;
  }
  function receive(record) {
    if (record.type === "disconnected") {
      const wasConnected = connected;
      connected = false;
      grant = null;
      attachment = null;
      if (client.recoveryBlocked) clearControlIntent();
      clearTimeout(refreshTimer);
      refreshTimer = null;
      if (wasConnected && recoveryAllowed && registered(host) && !pageLeaving) recoveryFailed(recovery, client);
      // Mutation callers report uncertain delivery; recovery leaves their warnings intact.
      scheduleRecovery(false, 100);
      if (snapshot) renderSession();
      else renderControls();
      renderOverview();

    } else if (record.type === "update" && record.update.sessionId === selectedId) {
      const update = record.update;
      if (update.serviceEpoch !== hello.serviceEpoch || update.sequence !== streamSequence + 1) {
        client.close("Session stream changed or skipped an update. Recovering a fresh read-only attachment.", "stream_changed");
        return;
      }
      streamSequence = update.sequence;
      let controlsChanged = false;
      if (update.closeFrontend && update.closeFrontend.attachmentId === attachment) {
        detachConversation(key);
        return;
      }
      // A snapshot can already include an update still waiting in the stream.
      if (update.sequence > authoritySequence) {
        authoritySequence = update.sequence;
        controlsChanged = runtimeRevision !== update.runtimeRevision || Boolean(update.owner);
        setControlRuntime(update.runtimeRevision, update.owner);
        if (update.owner) owner = { ...update.owner, sequence: update.sequence };
        if (grant && !grantCurrent()) { grant = null; controlsChanged = true; }
        observeControlOwner();
      }
      if (update.command) {
        const receipt = update.command;
        $("command-status").textContent = `${receipt.operation}: ${receipt.status} (${receipt.id})`;
        if (receipt.status === "failed" || receipt.status === "uncertain") {
          notice(`${receipt.error?.message || receipt.status}. Command: ${receipt.id}. Inspect before resubmitting.`);
        }
      }
      // Read a coalesced owner snapshot instead of duplicating its conversation reducer.
      // Live frontend effects are deliberately not executed by this first draft.
      if (controlsChanged || update.command) {
        setStatus($("session-status"), displayStatus(), owner || row.live);
        renderControls();
      }
      scheduleRefresh();
    }
  }
  function scheduleRefresh() {
    dirty = true;
    if (refreshTimer || refreshing || !host.connected || !row.live || !connected || !selectedId) return;
    refreshTimer = setTimeout(refresh, 100);
  }
  async function refresh() {
    refreshTimer = null;
    if (!host.connected || !row.live || !connected || !selectedId || refreshing) return;
    const captured = context();
    refreshing = true;
    dirty = false;
    try {
      const value = await captured.client.request("snapshot", snapshotQuery(snapshot, hello));
      if (sameContext(captured)) applySnapshot(value);
    } catch (error) { if (sameContext(captured)) notice(error.message); }
    finally { refreshing = false; if (dirty) scheduleRefresh(); }
  }
  function applySnapshot(value, baseline = snapshot) {
    if (value.sessionId !== selectedId || value.serviceEpoch !== hello.serviceEpoch) return;
    if (baseline?.serviceEpoch === value.serviceEpoch && value.sequence < baseline.sequence) return;
    value = mergeSnapshot(baseline, value);
    snapshot = value;
    if (value.sequence >= authoritySequence) {
      authoritySequence = value.sequence;
      setControlRuntime(value.runtimeRevision, value);
      owner = value;
    }
    if (grant && !grantCurrent()) grant = null;
    observeControlOwner();
    renderSession();
    if (historyVisible() && !historyOperation && !historyLoading && (!historyRead || !sameContext(historyRead))) void refreshHistory();
    void restoreControl();
  }
  const revertingHistory = () => snapshot?.conversation?.statuses?.["pi-history-revert"] === "pending";
  const executionActive = () => owner?.piState?.isStreaming || ["Working", "Compacting", "Retrying"].includes(owner?.status)
    || owner?.subagentRuns?.some(run => !run.quiescent);
  const handoffPending = () => startingHandoff || Boolean(owner?.handoffId);
  function renderSend(controlled = Boolean(controlsCurrent()), ready = owner?.phase === "ready") {
    $("send").disabled = !controlled || !ready || busy || handoffPending() || revertingHistory() || !$("prompt").value.trim();
  }
  function renderControls() {
    const controlled = Boolean(controlsCurrent());
    $("reconnect").hidden = connected;
    $("reconnect").disabled = busy || Boolean(reconnectPromise) || !host.connected || !row.live || navigator.onLine === false;
    const available = navigator.onLine !== false && host.connected && row.live && connected && snapshot;
    $("stop").disabled = !available || busy;
    $("control").textContent = controlled ? "Detach" : "Take control";
    $("control").disabled = !available || busy;
    $("take-control").hidden = controlled || !available;
    $("take-control").disabled = busy;
    $("quick-control").hidden = controlled || !available;
    $("quick-control").disabled = busy;
    $("controller").textContent = !host.connected || navigator.onLine === false ? "Host unavailable" : !row.live ? "Session stopped"
      : !connected ? "Disconnected" : controlled ? "You control this session"
      : owner?.controller ? `Viewing only · Controlled by ${owner.controller.label}` : "Viewing only";
    const running = executionActive();
    const active = running || Boolean(owner?.handoffId);
    $("abort").hidden = !controlled || !active;
    $("abort").disabled = !controlled || busy || !active;
    $("choose-directory").disabled = !host.connected || navigator.onLine === false;
    $("new-project").disabled = !host.connected || navigator.onLine === false || !projectDirectory();
    $("rename").disabled = !controlled || busy;
    const ready = owner?.phase === "ready";
    $("handoff").disabled = !controlled || !ready || busy || running || handoffPending() || ["Busy", "Waiting"].includes(owner?.status);
    // Draft edits are local; sending still requires the current grant.
    $("prompt").disabled = !(controlled && ready) && !(row.live && controlIntent);
    renderSend(controlled, ready);
    $("composer-hint").textContent = navigator.onLine === false ? "Offline. Recovery resumes when online."
      : !row.live && host.connected ? "Session stopped. Resume it from History."
      : !host.connected || !connected ? host.recovery.blocked || recovery.blocked || !recoveryAllowed
        ? "Disconnected. Review the host registration or reconnect explicitly."
        : "Disconnected. Reconnecting..."
      : revertingHistory() ? "Wait for history to finish undoing work before sending."
      : !controlled ? owner?.controller ? `Viewing only · Controlled by ${owner.controller.label}` : "Viewing only" : !ready ? "Waiting for session setup."
      : handoffPending() ? "Wait for the handoff to finish before sending."
      : owner?.status === "Working" || owner?.piState?.isStreaming ? "Prompts sent while working are queued." : "";
    renderHistoryControls();
    renderSettings();
    renderWorkers();
    renderTeam();
    if (snapshot) renderInteractions();
    // Clone, fork and cross-workspace jumps can also ask for approval.
    if (screen === "history" && historyOperation && historyOperation.client === client && historyOperation.attachment === attachment
      && owner?.interactions?.pending.some(item => !item.submitted)) historyChat();
  }
  const historyVisible = () => !element.hidden && screen === "history";
  const historyAvailable = () => !disposed && !pageLeaving && connected && !client.closed
    && snapshot && host.connected && row.live && navigator.onLine !== false;
  function historyDisabledReason() {
    if (historyOperation) return "Wait for the history operation to finish.";
    if (!historyAvailable()) return "Attach to this session to load history.";
    if (historyLoading) return "Wait for history to load.";
    if (!controlsCurrent()) return "Read only. Take control in Options to change history.";
    if (busy || owner?.phase !== "ready" || executionActive() || ["Busy", "Waiting"].includes(owner?.status) || revertingHistory()) {
      return "Wait until the session and its subagents are idle.";
    }
    if (!historyCache || !sameContext(historyCache.context) || historyError) return "Refresh the history before making changes.";
    return "";
  }
  function renderHistoryControls() {
    if (!historyVisible()) return;
    const reason = historyDisabledReason();
    const node = historySelection?.node;
    for (const [id, control] of historyButtons) {
      control.disabled = Boolean(reason) || (id === "prune" ? !historyCache?.leafId : !node
        || id === "fork" && node.kind !== "user" || id === "clone" && !isTurn(node));
    }
    $("history-refresh").disabled = !historyAvailable() || historyLoading || Boolean(historyOperation);
    $("history-status").textContent = historyLoading ? "Loading history…" : historyError
      || (!historyAvailable() ? "Connect to this session to refresh history." : "");
    $("history-action-hint").textContent = reason || (!historyCache?.leafId ? "There is no active branch to keep."
      : !node ? "Select a row to use turn actions."
      : node.kind === "user" ? "Jump replaces your prompt draft." : isTurn(node) ? "Fork is available on user turns only."
      : "Fork requires a user turn. Clone requires a user or assistant turn.");
  }
  async function refreshHistory() {
    if (!historyAvailable() || historyLoading || historyOperation) return;
    const captured = historyRead = context(), epoch = hello.serviceEpoch;
    const kind = hello.capabilities?.includes("history.treeEntries") ? "treeEntries" : "entries";
    // Runtime changes also fence destructive edits made from another frontend.
    const cached = historyCache?.epoch === epoch && historyCache.context.runtimeRevision === captured.runtimeRevision ? historyCache : null;
    let since = cached?.entries.at(-1)?.id;
    const read = async () => (await captured.client.request("session.read", {
      kind, runtimeRevision: captured.runtimeRevision, ...(since ? { since } : {}),
    })).data;
    historyLoading = true;
    historyError = "";
    renderHistoryControls();
    try {
      let data;
      try { data = await read(); }
      catch (error) {
        if (!since || !error.message.includes("Entry not found:") || !sameContext(captured)) throw error;
        since = undefined;
        data = await read();
      }
      if (!sameContext(captured)) return;
      const rebuild = !since || data.entries.length > 0;
      const changed = rebuild || data.leafId !== cached.leafId;
      const entries = since ? (rebuild ? cached.entries.concat(data.entries) : cached.entries) : data.entries;
      const model = rebuild ? buildHistoryTree(entries) : cached.model;
      historyCache = { context: captured, epoch, entries, leafId: data.leafId, model };
      if (changed) renderHistoryTree();
    } catch (error) {
      if (sameContext(captured)) historyError = `Could not load history: ${error.message}`;
    } finally {
      historyLoading = false;
      renderHistoryControls();
      if (historyVisible() && historyAvailable() && !sameContext(captured)) void refreshHistory();
    }
  }
  function renderHistoryTree(searching = false) {
    const query = $("history-query").value;
    const view = historyCache && historyView(historyCache.model, historyCache.leafId, { scope: historyScope, filter: $("history-filter").value, query });
    historyRows = view?.rows ?? [];
    const matches = historyRows.filter(row => row.match);
    $("history-match-count").textContent = query.trim() ? `${matches.length} ${matches.length === 1 ? "match" : "matches"}` : "";
    $("history-previous").disabled = $("history-next").disabled = !matches.length;
    const selected = historyRows.find(row => row.node.startId === historySelection?.node.startId);
    const selection = searching && !selected?.match ? matches[0] ?? selected : selected;
    const list = $("history-list"), fragment = document.createDocumentFragment();
    for (const row of historyRows) {
      const node = row.node;
      const item = row.button = button("", () => selectHistoryRow(row), false, "history-turn");
      item.dataset.kind = node.kind;
      item.setAttribute("aria-pressed", "false");
      item.classList.toggle("history-context", row.context);
      if (row.current) item.setAttribute("aria-current", "true");
      const connector = text("span", row.connector, "history-connector");
      connector.setAttribute("aria-hidden", "true");
      const workspace = node.transition ?? node.workspace;
      const heading = [historyTitle(node), workspace && `${node.transition && node.kind !== "location" ? "→ " : ""}${workspace.label}`].filter(Boolean).join(" · ");
      const start = Math.max(0, (row.match?.[0][0] ?? 0) - 14);
      const summary = historyText(node).slice(start, start + 240).replace(/\s+/g, " ").trim();
      const label = text("span", "", "history-row-label");
      label.append(text("strong", heading), text("span", (start ? "…" : "") + (summary || "(no text)")));
      item.append(connector, label);
      if (row.current) item.append(text("span", "● Current", "history-current"));
      fragment.append(item);
    }
    if (!historyRows.length && historyCache) fragment.append(text("p", query.trim() ? "No matching turns." : "No entries in this view.", "empty"));
    list.replaceChildren(fragment);
    selectHistoryRow(selection ?? view?.focus ?? historyRows[0], true);
  }
  function selectHistoryRow(row, reveal = false) {
    historySelection?.button.setAttribute("aria-pressed", "false");
    historySelection = row;
    row?.button.setAttribute("aria-pressed", "true");
    if (reveal && row && historyVisible()) {
      const list = $("history-list"), bounds = list.getBoundingClientRect(), target = row.button.getBoundingClientRect();
      if (target.top < bounds.top) list.scrollTop -= bounds.top - target.top;
      if (target.bottom > bounds.bottom) list.scrollTop += target.bottom - bounds.bottom;
    }
    const preview = $("history-preview"), body = $("history-preview-text");
    preview.replaceChildren();
    body.replaceChildren();
    body.hidden = !row;
    if (!row) preview.append(text("p", "No entry selected.", "muted"));
    else {
      const { node } = row;
      const metadata = document.createElement("dl");
      const add = (label, value) => { if (value) metadata.append(text("dt", label), text("dd", value)); };
      const timestamp = value => value && new Date(value).toLocaleString();
      const first = node.records[0].timestamp, last = node.records.at(-1).timestamp;
      add("Time", [timestamp(first), last !== first && timestamp(last)].filter(Boolean).join(" → "));
      add("Parent", row.parent && historyTitle(row.parent.node));
      const workspace = node.transition ?? node.workspace;
      add(node.transition ? "Workspace transition" : "Workspace", workspace?.label);
      add("Directory", workspace?.cwd);
      const content = historyText(node) || "(no display text)";
      let offset = 0;
      for (const [start, end] of row.match ?? []) {
        body.append(content.slice(offset, start), text("mark", content.slice(start, end)));
        offset = end;
      }
      body.append(content.slice(offset));
      preview.append(text("h3", historyTitle(node), "history-preview-title"), metadata);
      preview.parentElement.scrollTop = 0;
    }
    renderHistoryControls();
  }
  function moveHistoryMatch(direction) {
    const count = historyRows.length;
    let index = historyRows.indexOf(historySelection);
    if (index < 0 && direction < 0) index = 0;
    for (let step = 0; step < count; step++) {
      index = (index + direction + count) % count;
      if (historyRows[index].match) { selectHistoryRow(historyRows[index], true); break; }
    }
  }
  for (const scope of ["full", "branch"]) $("history-" + scope).addEventListener("click", () => {
    historyScope = scope;
    for (const name of ["full", "branch"]) $("history-" + name).setAttribute("aria-pressed", String(name === scope));
    renderHistoryTree();
  });
  $("history-filter").addEventListener("change", () => renderHistoryTree());
  $("history-query").addEventListener("input", () => renderHistoryTree(true));
  $("history-previous").addEventListener("click", () => moveHistoryMatch(-1));
  $("history-next").addEventListener("click", () => moveHistoryMatch(1));
  $("history-refresh").addEventListener("click", () => { void refreshHistory(); });
  async function openDetachedSession(target, epoch, { sessionId, editorText }) {
    const connection = target.client;
    const current = () => registered(target) && target.connected && target.client === connection && target.hello.serviceEpoch === epoch;
    const newKey = sessionKey(identity, sessionId);
    if (typeof editorText === "string") stoppedPromptDrafts.set(newKey, editorText);
    const refreshSummaries = async () => {
      if (!current()) throw new Error("Host connection changed.");
      const result = await connection.request("sessions.subscribe");
      if (!current() || !setSummaries(target, result)) throw new Error("Host connection changed.");
    };
    try {
      await refreshSummaries();
      // Detached operations register a saved session, not a running worker.
      // The action also asks us to open it, so resume that new identity.
      if (!target.sessions.some(item => item.id === sessionId && item.live)) {
        await hostCommand(target, "host.resume", { sessionId });
      }
      for (let attempt = 0; attempt < 5 && !target.sessions.some(item => item.id === sessionId && item.live); attempt++) {
        if (attempt) await sleep(200);
        await refreshSummaries();
      }
      if (!target.sessions.some(item => item.id === sessionId && item.live)) throw new Error("The new session didn't appear in the open sessions list.");
      if (!disposed && current()) navigate(sessionRoute(target, { id: sessionId }));
    } catch (error) {
      throw new Error(`${error.message} The new session was saved; find it in Overview or History.`);
    }
  }
  function historyChat() {
    if (historyVisible()) navigate(sessionRoute(host, row), true);
    else if (screen === "history") { screen = "conversation"; renderOverview(); }
  }
  async function changeHistory(action) {
    const node = historySelection?.node;
    if (historyDisabledReason() || historyButtons.get(action).disabled) return;
    const navigating = action === "jump" || action === "summarize";
    const deleting = action === "delete" || action === "prune";
    const operation = `history.${navigating ? "navigate" : action}`;
    const payload = action === "prune" ? {} : { entryId: action === "delete" ? node.startId : node.targetId };
    if (navigating) payload.summarize = action === "summarize";
    const captured = historyOperation = { ...context(), token: grant.token }, target = host, serviceEpoch = hello.serviceEpoch;
    notice();
    renderHistoryControls();
    try {
      const pending = command(operation, payload);
      // Leave the chat's Questions and approvals controls enabled while we wait.
      if (deleting) historyChat();
      const receipt = await pending;
      const { result } = await terminalReceipt(captured.client, "command.status", { serviceEpoch, commandId: receipt.id }, receipt, Infinity);
      if (disposed || host !== target || hello?.serviceEpoch !== serviceEpoch) return;
      if (navigating) {
        if (captured.client !== client || captured.client.closed || captured.attachment !== attachment
          || !controlsCurrent() || captured.token !== grant.token || result?.contextRevision !== runtimeRevision) return;
        if (node.kind === "user" && typeof result.editorText === "string") {
          $("prompt").value = result.editorText;
          resizePrompt();
        }
        historyChat();
      } else if (result?.sessionId) await openDetachedSession(target, serviceEpoch, result);
    } catch (error) {
      if (!disposed) notice(error.message);
    } finally {
      historyOperation = null;
      // An inactive subtree may be removed without removing our cached tail.
      // Always re-read in full after a destructive operation.
      if (deleting) historyCache = null;
      if (!disposed) {
        renderControls();
        if (deleting || navigating || historyVisible()) void refreshHistory();
      }
    }
  }
  for (const action of ["jump", "summarize", "fork", "clone", "delete", "prune"]) {
    const control = $("history-" + action);
    historyButtons.set(action, control);
    control.addEventListener("click", () => { void changeHistory(action); });
  }
  const workerViews = new Map();
  let workersContext;
  function createWorkerView(worker, captured) {
    const details = text("details", "", "subagent-runs"), summary = text("summary", "");
    const info = text("div", ""), task = text("div", ""), actions = text("div", "", "actions"), output = text("div", "");
    details.dataset.runId = worker.runId;
    details.append(summary, info, task, actions, output);
    const view = { details, summary, info, actions, buttons: {}, assignmentId: worker.assignment?.id, readTask };
    let selection = 0, taskSelection = 0;
    const current = () => sameContext(captured) && workerViews.get(worker.runId) === view && details.isConnected;
    const readSpawn = async (artifact, offset = 0, version) => (await captured.client.request("resource.read", {
      kind: "spawn", runId: worker.runId, artifact, offset, ...(version ? { version } : {}), runtimeRevision: captured.runtimeRevision,
    })).data;
    async function readTask() {
      const ticket = ++taskSelection;
      const open = () => current() && details.open && ticket === taskSelection;
      if (!open()) return;
      task.replaceChildren(text("p", "Loading current task..."));
      try {
        const chunks = [];
        let offset = 0, version;
        do {
          const page = await readSpawn("status", offset, version);
          if (!open()) return;
          chunks.push(page.text);
          offset = page.nextOffset;
          version = page.version;
        } while (offset != null);
        const record = JSON.parse(chunks.join(""));
        const prompt = record.assignments?.at(-1)?.prompt ?? record.prompt;
        task.replaceChildren(...(prompt ? [text("h4", "Current task"), text("pre", prompt)] : []));
      } catch (error) {
        if (open()) task.replaceChildren(text("p", `Could not load current task: ${error.message}`), button("Retry", readTask));
      }
    }
    details.addEventListener("toggle", readTask);
    async function read(artifact, offset = 0, version) {
      if (!current()) return;
      const ticket = ++selection;
      output.replaceChildren(text("p", "Loading artifact..."));
      try {
        const page = await readSpawn(artifact, offset, version);
        if (!current() || ticket !== selection) return;
        const report = artifact === "result" && page.offset === 0 && page.nextOffset == null ? reportNodes(page.text) : undefined;
        if (report) { output.replaceChildren(...report, button("Reload", () => read(artifact))); return; }
        output.replaceChildren(text("p", `${artifact}: bytes ${page.offset}..${page.offset + new TextEncoder().encode(page.text).length}/${page.size}`), text("pre", page.text));
        if (page.nextOffset != null) output.append(button("Next chunk", () => read(artifact, page.nextOffset, page.version)));
        output.append(button("Reload", () => read(artifact)));
      } catch (error) {
        if (current() && ticket === selection) output.replaceChildren(text("p", error.message));
      }
    }
    for (const [artifact, label] of [["transcript", "transcript"], ["result", "report"], ["patch", "diff"]]) {
      view.buttons[artifact] = button(label, () => artifact === "transcript" ? openTeam("worker/" + worker.runId) : read(artifact), !connected);
      actions.append(view.buttons[artifact]);
    }
    return view;
  }
  let teamView;
  const members = () => owner?.subagentRuns || [];
  const memberName = id => members().find(run => run.runId === id)?.slug || id;
  const openTeam = (page = "team") => navigate(sessionRoute(host, row) + "/" + page);
  $("team").onclick = () => openTeam();
  $("team-parent").onclick = () => navigate(sessionRoute(host, row));
  $("team-board").onclick = () => { if (teamView) openTeam("team/" + teamView.worker); };
  $("team-send").onclick = () => {
    if (!teamView || !sameContext(teamView.context)) return;
    const id = teamView.worker;
    if (!controlsCurrent()) return run(takeControl);
    const message = window.prompt("Message " + memberName(id) + " (also shared with the orchestrator)");
    if (message?.trim()) run(() => command("team.message", { id, message }));
  };
  $("team-filter").onchange = $("team-search").oninput = renderBoard;
  function resetTeam() {
    if (!teamView) return;
    clearTimeout(teamView.timer);
    teamView = undefined;
    $("team-items").replaceChildren();
    $("team-search").value = "";
  }
  function renderBoard() {
    const filter = $("team-filter").value, query = $("team-search").value.toLowerCase();
    const posts = teamView.posts.filter(post => (!filter || [post.from, post.to].includes(filter)) && post.text.toLowerCase().includes(query));
    const target = $("team-log"), atEnd = target.scrollHeight - target.scrollTop - target.clientHeight < 40;
    $("team-state").textContent = posts.length + (posts.length === 1 ? " message" : " messages");
    $("team-items").replaceChildren(...posts.map(post => {
      const name = memberName(post.from) + " to " + memberName(post.to);
      const id = post.to === "orchestrator" ? post.from : post.to;
      const node = button("", () => openTeam("worker/" + id), false, "team-post");
      node.append(text("span", new Date(post.time).toLocaleTimeString() + "  " + name), text("p", post.text));
      return node;
    }));
    if (atEnd) target.scrollTop = target.scrollHeight;
  }
  async function readTeam(view) {
    if (view !== teamView || !sameContext(view.context)) return;
    try {
      const query = view.worker ? { kind: "spawn", runId: view.worker, artifact: "transcript" } : { kind: "team" };
      const { data } = await view.context.client.request("resource.read", { ...query, runtimeRevision: view.context.runtimeRevision,
        view: "transcript", offset: view.offset, version: view.version });
      if (view !== teamView || !sameContext(view.context)) return;
      view.offset = data.end;
      view.version = data.version;
      if (data.text) {
        for (const line of data.text.trimEnd().split("\n")) {
          const record = JSON.parse(line);
          if (!view.worker) view.posts.push(record);
          else if (record.event?.type === "message_end") view.conversation.messages.push(record.event.message);
        }
        if (view.worker) renderTranscript(view);
        else renderBoard();
      }
      view.timer = setTimeout(() => readTeam(view), data.nextOffset == null ? 2500 : 0);
    } catch (error) {
      if (view === teamView && sameContext(view.context)) {
        $("team-state").textContent = error.message;
        view.timer = setTimeout(() => readTeam(view), 5000);
      }
    }
  }
  function renderTeam() {
    $("team").hidden = !members().length;
    if ($("team-screen").hidden) return;
    if (!connected || !snapshot) {
      $("team-send").disabled = true;
      $("team-state").textContent = "Waiting for session";
      return;
    }
    if (teamView && !sameContext(teamView.context)) resetTeam();
    const [page, id] = screen.split("/");
    const worker = page === "worker" && id;
    const member = members().find(run => run.runId === id);
    $("team-actions").hidden = $("team-board").hidden = !worker;
    $("team-filter").parentElement.hidden = !!worker;
    $("team-title").textContent = worker ? memberName(id) : "Team board";
    if (worker) {
      $("team-state").textContent = member?.execution || "Unavailable";
      $("team-send").disabled = !member?.messageable || busy;
      $("team-send").textContent = controlsCurrent() ? "Message" : "Take control of parent";
    }
    const filter = $("team-filter");
    if (!worker && (!teamView || filter.options.length !== members().length + 2)) {
      const selected = teamView ? filter.value : id;
      filter.replaceChildren(new Option("All messages", ""), new Option("Orchestrator", "orchestrator"),
        ...members().map(run => new Option(memberName(run.runId), run.runId)));
      filter.value = selected || "";
    }
    if (teamView) return;
    teamView = { ...transcriptCache(), context: context(), worker, label: memberName(id), offset: 0, posts: [],
      conversation: { messages: [], tools: [], omittedMessages: 0, hydrated: true } };
    void readTeam(teamView);
  }
  function renderWorkers() {
    // Progress changes update metadata only. Artifact DOM, pagination closures
    // and in-flight reads belong to the worker within this attachment/runtime.
    if (!workersContext || !sameContext(workersContext)) {
      workerViews.clear();
      $("workers").replaceChildren();
      workersContext = context();
    }
    const runs = owner?.subagentRuns || [], ids = new Set(runs.map(worker => worker.runId));
    for (const [id, view] of workerViews) {
      if (!ids.has(id)) { workerViews.delete(id); view.details.remove(); }
    }
    $("workers-section").hidden = !runs.length;
    runs.forEach((worker, index) => {
      let view = workerViews.get(worker.runId);
      if (!view) {
        view = createWorkerView(worker, workersContext);
        workerViews.set(worker.runId, view);
      }
      view.summary.textContent = workerTitle(worker);
      const info = [text("p", workerState(worker))];
      if (worker.progress) info.push(text("p", `Latest activity: ${worker.progress}`));
      for (const pending of worker.pendingRequests || []) info.push(text("p", `Pending ${pending.kind}: ${pending.question || pending.tool || ""}`));
      if (worker.error || worker.cleanupError) info.push(text("p", [worker.error, worker.cleanupError].filter(Boolean).join("\n")));
      if (worker.integration && worker.integration !== "not_applicable") info.push(text("p", `Integration: ${worker.integration}${worker.integrationReason ? ` (${worker.integrationReason})` : ""}`));
      view.info.replaceChildren(...info);
      if (view.assignmentId !== worker.assignment?.id) {
        view.assignmentId = worker.assignment?.id;
        void view.readTask();
      }
      for (const action of view.actions.children) action.disabled = !connected;
      view.buttons.patch.hidden = !worker.hasPatch;
      if ($("workers").children[index] !== view.details) $("workers").insertBefore(view.details, $("workers").children[index] || null);
    });
  }
  $("messages").addEventListener("click", event => {
    const target = event.target.closest("button[data-open-subagent]");
    if (!target) return;
    const view = host.connected && row.live && connected && workerViews.get(target.dataset.openSubagent);
    if (!view) {
      notice(`${target.dataset.label} is not in the current Subagents list.`);
      return;
    }
    navigate(`${sessionRoute(host, row)}/options`);
    view.details.open = true;
    view.summary.focus({ preventScroll: true });
    view.summary.scrollIntoView({ block: "nearest" });
  });
  function settingsKey() {
    const model = snapshot?.piState?.model;
    return JSON.stringify([attachment, runtimeRevision, model?.provider, model?.id]);
  }
  async function loadSettings() {
    if (!host.connected || !row.live || !connected || owner?.phase !== "ready" || !hello.capabilities.includes("session.read")) return;
    const captured = context(), key = settingsKey();
    if (optionsLoad?.key === key) return;
    const load = optionsLoad = { key };
    optionsKey = key;
    optionsError = "";
    models = []; thinkingLevels = [];
    renderSettings();
    try {
      const results = await Promise.allSettled(["models", "thinking"].map(kind => captured.client.request("session.read", { kind, runtimeRevision: captured.runtimeRevision })));
      if (!sameContext(captured) || settingsKey() !== key || optionsLoad !== load) return;
      if (results[0].status === "fulfilled") models = results[0].value.data.models;
      if (results[1].status === "fulfilled") thinkingLevels = results[1].value.data.levels;
      optionsError = results.filter(result => result.status === "rejected").map(result => result.reason.message).join(" ");
    } finally {
      if (optionsLoad === load) { optionsLoad = null; renderSettings(); }
    }
  }
  function renderSettings() {
    const state = snapshot?.piState;
    const statuses = snapshot?.conversation.statuses || {};
    const key = settingsKey();
    const currentModel = state?.model;
    const modelValue = currentModel ? JSON.stringify([currentModel.provider, currentModel.id]) : "";
    if (optionsKey !== key) {
      models = []; thinkingLevels = []; optionsError = "";
      if (!element.hidden && (!$("options-screen").hidden || $("quick-panel").open)) void loadSettings();
    }
    const values = {
      model: modelValue, thinking: state?.thinkingLevel,
      access: statuses["pi-access-mode"]?.match(/^Mode: (\w+)$/)?.[1],
      integration: statuses["pi-integration-mode"]?.match(/^Integration: (\w+)$/)?.[1],
    };
    // Not disabled while busy: dimming every control for each command round trip flickers.
    const enabled = Boolean(controlsCurrent()) && owner?.phase === "ready";
    for (const [id, field] of settingFields) {
      const choices = id === "model" ? models.map(model => [JSON.stringify([model.provider, model.id]), `${model.provider} / ${model.id}`])
        : id === "thinking" ? thinkingLevels.map(level => [level, level]) : field.choices;
      const value = field.pending ?? values[id] ?? "";
      const options = choices.map(([value, label]) => [value, label, false]);
      if (field.kind === "select" && !choices.some(([choice]) => choice === value)) {
        options.unshift([value, id === "model" && currentModel ? `${currentModel.provider} / ${currentModel.id}` : value || "Unavailable", true]);
      }
      const signature = JSON.stringify(options);
      const rebuild = field.signature !== signature;
      field.signature = signature;
      const disabled = !enabled || !choices.length || !hello?.capabilities.includes(field.operation) || Boolean(optionsLoad);
      for (const view of field.views) {
        if (field.kind === "select" && rebuild) {
          view.control.replaceChildren(...options.map(([value, label, disabled]) => {
            const option = new Option(label, value);
            option.disabled = disabled;
            return option;
          }));
        } else if (field.kind === "steps" && rebuild) {
          view.track.replaceChildren(...options.map(([choice, label]) => {
            const stop = document.createElement("label");
            stop.title = label;
            const input = document.createElement("input");
            input.type = "radio";
            input.name = view.name;
            input.value = choice;
            input.dataset.label = label;
            stop.append(input, text("span", label, "sr-only"));
            return stop;
          }));
        }
        if (field.kind === "select") view.control.value = value;
        else {
          for (const input of view.track.querySelectorAll("input")) input.checked = input.value === value;
          syncSteps(view, value || "Unknown");
        }
        view.control.disabled = disabled;
      }
      const part = $("quick-badge").querySelector(`[data-setting="${id}"]`);
      part.dataset.value = value;
      part.dataset.long = id === "model" ? currentModel?.id ?? "--" : id === "integration" ? `⇄ ${value || "--"}` : value || "--";
      part.dataset.short = id === "integration" ? { ask: "⇄?", allowed: "⇄✓" }[value] ?? part.dataset.long
        : { readonly: "read", minimal: "min", medium: "med" }[value] ?? part.dataset.long;
    }
    $("quick-badge").hidden = !snapshot;
    fitQuickBadge();
    $("refresh-settings").disabled = navigator.onLine === false || !host.connected || !row.live || !connected || owner?.phase !== "ready" || Boolean(optionsLoad) || !hello?.capabilities.includes("session.read");
    $("settings-hint").textContent = navigator.onLine === false ? "Offline. Current settings cannot be checked."
      : !host.connected ? "Host unavailable. Current settings are unknown." : !row.live ? "Session stopped. Resume it from History."
      : optionsLoad ? "Loading model options..." : optionsError ? `${optionsError} Tap Refresh options to retry.`
      : !connected ? "Reconnect to read current settings." : owner?.phase !== "ready" ? "Waiting for session setup."
      : !controlsCurrent() ? "Take control to change settings." : "Changes apply to this session on the execution host.";
    $("quick-hint").textContent = enabled && !optionsLoad && !optionsError ? "" : $("settings-hint").textContent;
  }
  // Header quick panel: a modal dialog placed just under the header, where the badge is.
  function placeQuickPanel() {
    const rect = element.querySelector(".screen-header").getBoundingClientRect(), panel = $("quick-panel");
    panel.style.top = `${rect.bottom + 4}px`;
    panel.style.left = `${rect.left + 8}px`;
    panel.style.width = `${Math.min(420, rect.width - 16)}px`;
    panel.style.maxHeight = `${Math.max(120, innerHeight - rect.bottom - 12)}px`;
  }
  function openQuickPanel() {
    placeQuickPanel();
    $("quick-panel").showModal();
    $("quick-badge").setAttribute("aria-expanded", "true");
    void notifications.refresh();
    renderSettings();
    if (optionsKey !== settingsKey()) void loadSettings();
  }
  new ResizeObserver(() => { if ($("quick-panel").open) placeQuickPanel(); }).observe(element.querySelector(".screen-header"));
  // The badge never shrinks, so its last value is never cut off. Show the model only when the whole
  // group label fits; then drop the model, then the group label (rather than leave a sliver of it),
  // then shorten the values. Each step is kept only if the status line no longer overflows.
  function fitQuickBadge() {
    const badge = $("quick-badge"), meta = $("session-meta"), group = $("session-group");
    if (badge.hidden) { delete meta.dataset.fit; return; }
    if (!meta.clientWidth) return;
    for (const fit of ["full", "no-model", "no-group", "short"]) {
      meta.dataset.fit = fit;
      for (const part of badge.querySelectorAll("[data-setting]")) part.textContent = part.dataset[fit === "short" ? "short" : "long"] ?? "";
      const groupFits = fit === "full" ? group.scrollWidth <= group.clientWidth : fit !== "no-model" || !group.textContent || group.clientWidth >= 32;
      if (meta.scrollWidth <= meta.clientWidth && groupFits) return;
    }
  }
  new ResizeObserver(fitQuickBadge).observe($("session-meta"));
  $("quick-badge").addEventListener("click", openQuickPanel);
  $("quick-panel").addEventListener("close", () => $("quick-badge").setAttribute("aria-expanded", "false"));
  $("quick-control").addEventListener("click", () => run(takeControl));
  function displayStatus() {
    if (!host.connected || navigator.onLine === false) return "Unknown";
    if (!row.live) return "Stopped";
    if (!connected) return "Unknown";
    return sessionStatus(host, row, owner || row.live);
  }
  function renderSession() {
    const currentRow = host.sessions.find(item => item.id === selectedId) || row;
    $("session-title").textContent = snapshot.piState?.sessionName || sessionName(currentRow);
    $("options-title").textContent = $("session-title").textContent;
    $("session-directory").textContent = sessionLocation(host, owner?.interactions.runtime?.cwd || currentRow.cwd);
    updateGroupLabel($("session-group"), currentRow);
    if (host.connected && row.live && connected && owner?.error && $("notice").hidden) notice(owner.error);
    renderTranscript();
    scheduleViewedResponse();
    const state = displayStatus();
    setStatus($("session-status"), state, owner || row.live);
    renderQueue();
    renderControls();
  }
  function scheduleViewedResponse() {
    if (viewFrame) return;
    viewFrame = requestAnimationFrame(() => {
      viewFrame = null;
      if (disposed || !controlsCurrent() || document.hidden || !document.hasFocus() || element.hidden || $("chat-screen").hidden
        || activeKey !== key || snapshot?.status !== "Done" || snapshot.runtimeRevision !== runtimeRevision
        || !snapshot.conversation.hydrated) return;
      const target = $("transcript");
      if (!target.clientHeight || target.scrollHeight - target.scrollTop - target.clientHeight > 1) return;
      const captured = context();
      const payload = { serviceEpoch: snapshot.serviceEpoch, runtimeRevision: snapshot.runtimeRevision,
        completionSeq: snapshot.completionSeq, controlToken: grant.token };
      const acknowledgement = JSON.stringify([attachment, payload]);
      if (viewedResponse === acknowledgement) return;
      viewedResponse = acknowledgement;
      captured.client.request("response.viewed", payload).then(() => {
        if (sameContext(captured)) scheduleRefresh();
      }).catch(() => {
        if (viewedResponse === acknowledgement) viewedResponse = null;
      });
    });
  }
  function blockDetails(label, value, key, markdown = false) {
    const details = document.createElement("details");
    details.dataset.key = key;
    details.append(text("summary", label), markdown ? renderMarkdown(value) : text("pre", typeof value === "string" ? value : JSON.stringify(value, null, 2)));
    return details;
  }
  function toolStartTime(startedAt) {
    const date = startedAt ? new Date(startedAt) : null;
    return text("p", date && Number.isFinite(date.getTime())
      ? `Started: ${date.toLocaleString(undefined, { year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" })}` : "Time unavailable", "muted");
  }
  function contentNodes(content, prefix, markdown = true, startedAt, previews = false) {
    const messageText = value => markdown ? renderMarkdown(value, { previews }) : text("div", value, "message-text");
    if (typeof content === "string") return [messageText(content)];
    if (!Array.isArray(content)) return [text("pre", JSON.stringify(content, null, 2))];
    return content.map((block, index) => {
      if (block.type === "text") return messageText(block.text);
      if (block.type === "thinking") {
        const details = blockDetails("Thinking", block.thinking, `${prefix}-thinking-${index}`, markdown);
        details.dataset.kind = block.type;
        return details;
      }
      if (block.type === "toolCall") {
        const details = blockDetails(block.name, block.arguments, `${prefix}-call-${block.id}`);
        details.dataset.kind = block.type;
        details.insertBefore(toolStartTime(startedAt), details.children[1]);
        return details;
      }
      if (block.type === "image") return text("p", "[Image attachment]", "muted");
      return blockDetails(block.type || "Content", block, `${prefix}-${index}`);
    });
  }
  function renderTranscript(view) {
    if (!view && (element.hidden || $("chat-screen").hidden)) return;
    const conversation = view?.conversation || snapshot.conversation;
    const live = Boolean(!view && host.connected && row.live && connected);
    const revisions = snapshot.conversationRevisions;
    if (!view) {
      const key = JSON.stringify([snapshot.sessionId, snapshot.serviceEpoch, snapshot.runtimeRevision,
        revisions.history, revisions.tools, revisions.activity, live, snapshot.handoffId]);
      if (key === transcriptKey) return;
      transcriptKey = key;
    }
    const target = $(view ? "team-log" : "transcript"), container = $(view ? "team-items" : "messages");
    const { transcriptEntries, assistantGroups, activityGroups } = view || mainTranscript;
    const atEnd = view ? target.scrollHeight - target.clientHeight - target.scrollTop < 40 : following;
    let scrollTop, anchor, anchorTop;
    if (!atEnd) {
      scrollTop = target.scrollTop;
      const top = target.getBoundingClientRect().top;
      anchor = [...container.children].flatMap(node => node.dataset.role === "assistant" ? [...node.children].slice(1) : [node])
        .flatMap(node => node.classList.contains("activity-group") && node.open ? [node.firstElementChild, ...node.lastElementChild.children] : [node])
        .find(node => node.getBoundingClientRect().bottom > top);
      anchorTop = anchor?.getBoundingClientRect().top;
    }
    const diagnostics = conversation.diagnostics || [];
    const diagnosticMessages = items => items.map(item => ({ key: `diagnostic-${item.id}`, message: { role: "error", content: item.message } }));
    const keys = conversation.messageKeys || [];
    const keyCounts = new Map();
    for (const key of keys) keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
    const toolAnchors = new Map();
    const history = diagnosticMessages(diagnostics.filter(item => item.assistantTimestamp == null
      && item.afterMessage == null && !conversation.omittedMessages));
    const handoffStart = snapshot.handoffId ? conversation.messages.findIndex(message =>
      message.customType === "pi-handoff-request" && message.details?.invocationId === snapshot.handoffId) : -1;
    const displayedMessages = handoffStart < 0 ? conversation.messages : conversation.messages.slice(0, handoffStart);
    displayedMessages.forEach((message, index) => {
      const anchor = keys[index];
      const unique = anchor && keyCounts.get(anchor) === 1;
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type === "toolCall") toolAnchors.set(block.id, { anchor, args: isSpawnTool(block.name) ? block.arguments : undefined });
        }
      }
      const partialKey = `partial-${message.timestamp}`;
      const { anchor: toolAnchor, args: spawnArgs } = toolAnchors.get(message.toolCallId) || {};
      const entryKey = message.role === "toolResult" && toolAnchor ? `tool-${toolAnchor}-${message.toolCallId}`
        : message.role === "assistant" && Array.isArray(message.content)
          && message.content.some((_, index) => transcriptEntries.has(`${partialKey}-block-${index}`)) ? partialKey
        : unique ? `message-${anchor}` : `message-index-${conversation.omittedMessages + index}`;
      history.push({ key: entryKey, message, spawnArgs, anchor: unique ? anchor : undefined });
      if (unique) {
        history.push(...diagnosticMessages(diagnostics.filter(item => item.assistantTimestamp == null && item.afterMessage === anchor)));
      }
    });
    if (conversation.partialAssistant && handoffStart < 0) {
      const partial = conversation.partialAssistant.message;
      history.push({ key: `partial-${partial.timestamp}`, message: partial }, ...diagnosticMessages(diagnostics.filter(item => item.assistantTimestamp != null
        && item.assistantTimestamp === partial.timestamp)));
    }
    // Keep live executions beside their owner, including completed records until
    // the corresponding history result arrives. Reuse its key and expanded DOM.
    const historyKeys = new Set(history.map(entry => entry.key));
    const executions = new Map(conversation.tools.filter(tool => tool.messageKey)
      .map(tool => [`tool-${tool.messageKey}-${tool.toolCallId}`, tool]));
    const messages = history.flatMap(entry => {
      if (entry.message.role === "toolResult") entry.execution = executions.get(entry.key);
      const tools = live ? conversation.tools.filter(tool => tool.messageKey ? entry.anchor === tool.messageKey
        : entry.message.role === "assistant" && Array.isArray(entry.message.content)
          && entry.message.content.some(block => block.type === "toolCall" && block.id === tool.toolCallId)) : [];
      return [entry, ...tools.flatMap(tool => {
        const key = `tool-${tool.messageKey || entry.anchor}-${tool.toolCallId}`;
        if (historyKeys.has(key) || tool.state === "completed" && !tool.result) return [];
        const message = tool.result ? { ...tool.result, role: "toolResult", toolName: tool.toolName,
          toolCallId: tool.toolCallId, isError: tool.isError || tool.result.isError } : { role: "toolResult" };
        return [{ key, message, tool: tool.result ? undefined : tool, execution: tool }];
      })];
    });
    const supersededErrors = new Set();
    let retryError;
    for (const { key, message } of messages) {
      if (message.role === "assistant" && message.stopReason !== "aborted" && (message.stopReason === "error" || message.errorMessage)) {
        if (retryError) supersededErrors.add(retryError);
        retryError = key;
      } else retryError = undefined;
    }
    const visible = [];
    for (const entry of messages) {
      const { key, message } = entry;
      if (!visibleMessage(message)) continue;
      // Empty streaming responses should not create an assistant heading yet.
      if (message.role !== "assistant" || !Array.isArray(message.content) || message.content.some(block =>
        block.type === "text" ? Boolean(block.text) : block.type === "thinking" ? Boolean(block.thinking) : true)) visible.push(entry);
      if (message.role === "assistant" && !supersededErrors.has(key)
        && (message.stopReason === "error" || message.stopReason === "aborted" || message.errorMessage)) {
        visible.push({ key: `error-${key}`, message: {
          role: message.stopReason === "aborted" ? "aborted" : "error",
          content: message.errorMessage || (message.stopReason === "aborted" ? "Response aborted." : "Model request failed."),
        } });
      }
    }
    // Recognize skill reads by their call arguments, including nested live reads.
    // Keep one skill item and attach its recorded result instead of a second read row.
    const skillCalls = new Map(), skills = new Map();
    for (const { key, message, execution } of visible) {
      if (message.role === "assistant" && Array.isArray(message.content)) {
        message.content.forEach((block, index) => {
          if (block.type !== "toolCall") return;
          // Call IDs may be reused in later turns, including by ordinary reads.
          skillCalls.delete(block.id);
          const name = skillName(block.name, block.arguments);
          if (!name) return;
          const skill = { name, path: block.arguments.path, hasCall: true };
          skillCalls.set(block.id, skill);
          skills.set(`${key}-block-${index}`, skill);
        });
      } else if (message.role === "toolResult") {
        const id = message.toolCallId || execution?.toolCallId;
        const name = execution && skillName(execution.toolName, execution.args);
        const skill = skillCalls.get(id) || (name ? { name, path: execution.args.path } : undefined);
        if (!skill) continue;
        if (message.toolCallId) Object.assign(skill, { result: message, state: "completed", isError: message.isError });
        else if (execution) Object.assign(skill, { result: execution.partialResult, state: execution.state, isError: execution.isError });
        skills.set(key, skill);
      }
    }
    const entries = visible.flatMap(({ key, message, tool, execution, spawnArgs, anchor }) => {
      const interaction = spawnInteraction(message, tool, execution?.args ?? spawnArgs);
      const assistant = Boolean(interaction) || ["assistant", "toolResult", "bashExecution"].includes(message.role);
      const resultSkill = message.role === "toolResult" && skills.get(key);
      if (resultSkill?.hasCall) return [];
      // Split mixed assistant messages so text stays outside consecutive activity.
      const parts = message.role === "assistant" && Array.isArray(message.content)
        ? message.content.flatMap((block, index) => block.type === "toolCall" && isSpawnTool(block.name) ? [] : [{
          key: `${key}-block-${index}`, message: { ...message, content: [block] }, activity: block.type !== "text",
          skill: skills.get(`${key}-block-${index}`), startedAt: anchor && executions.get(`tool-${anchor}-${block.id}`)?.startedAt,
        }])
        : [{ key, message, activity: assistant && message.role !== "assistant", skill: resultSkill, startedAt: execution?.startedAt }];
      return parts.filter(part => part.message.role !== "assistant" || part.message.content?.[0]?.type !== "text" || part.message.content[0].text).map(({ key, message, activity, skill, startedAt }) => ({
        key, assistant, activity, isError: Boolean(interaction?.failed || skill?.isError || tool?.isError || message.isError),
        value: [tool || message, skill, startedAt, interaction?.args], render() {
          const article = text(assistant ? "div" : "article", "", assistant ? "assistant-part" : "message");
          article.dataset.role = message.role;
          if (skill) {
            const state = skill.isError ? "Skill read failed" : skill.state === "completed" ? "Using skill"
              : skill.state === "interrupted" ? "Skill read interrupted" : live ? "Loading skill" : "Skill read";
            const details = document.createElement("details");
            details.dataset.key = `skill-${key}`;
            details.dataset.kind = "skill";
            details.dataset.error = String(Boolean(skill.isError));
            details.append(text("summary", `${state}: ${skill.name}`), toolStartTime(startedAt), text("p", skill.path, "muted"));
            if (skill.result) details.append(...contentNodes(skill.result.content ?? skill.result.output ?? skill.result, key));
            if (skill.result?.errorMessage) details.append(text("p", skill.result.errorMessage));
            article.append(details);
          } else if (interaction) {
            article.append(spawnInteractionNode(interaction, key));
          } else if (tool) {
            const details = blockDetails(`${tool.toolName} / ${tool.state}`, tool.partialResult || tool.args, `output-${key}`);
            details.className = "tool-output";
            details.dataset.error = String(Boolean(tool.isError));
            details.insertBefore(toolStartTime(startedAt), details.children[1]);
            article.append(details);
          } else if (message.role === "toolResult") {
            const details = document.createElement("details");
            details.className = "tool-output";
            details.dataset.key = `output-${key}`;
            details.dataset.error = String(Boolean(message.isError));
            details.append(text("summary", `${message.toolName || "Tool"} / ${message.isError ? "error" : "output"}`), toolStartTime(startedAt));
            const output = message.content ?? message.output ?? message.text ?? message;
            details.append(...(message.toolName === "workspace" && !message.isError && Array.isArray(output)
              ? output.map(block => block.type === "text" ? workspaceSummaryNode(block.text) : contentNodes([block], key, false)[0])
              : contentNodes(output, key, false)));
            if (message.errorMessage) details.append(text("p", message.errorMessage));
            article.append(details);
          } else {
            const content = message.content ?? message.output ?? message.text ?? message;
            if (message.customType === "team_message" && message.details?.text) {
              const { from, to, text: body } = message.details;
              article.append(text("div", memberName(from) + " to " + memberName(to), "message-label"), ...contentNodes(body, key, true));
              return article;
            }
            const context = message.role === "custom" && agentContexts(spawnRecordText(content)).next().value;
            const label = message.customType === "pi-handoff-request" ? "Handoff request"
              : message.customType === "pi-handoff" ? "Handoff" : message.role;
            if (!assistant) article.append(text("div", context ? (context.sender.kind === "parent" ? "Orchestrator"
              : workerLabel({ runId: context.sender.id })) : label, "message-label"));
            if (context) {
              const sections = [];
              appendSpawnResult(sections, context.payload);
              article.append(...spawnSectionNodes(sections));
            } else article.append(...contentNodes(content, key, true, startedAt, message.role === "assistant"));
            if (message.role !== "assistant" && message.errorMessage) article.append(text("p", message.errorMessage));
          }
          return article;
        },
      }));
    });
    if (conversation.omittedMessages) entries.unshift({ key: "omitted", value: conversation.omittedMessages,
      render: () => text("p", `${conversation.omittedMessages} older messages are outside this snapshot.`, "muted") });
    if (!entries.length) entries.push({ key: "empty", value: conversation.hydrated,
      render: () => text("p", conversation.hydrated ? "No messages yet. Write your first prompt below." : "Loading conversation...", "empty") });
    const retained = new Set(entries.map(entry => entry.key));
    for (const [key, entry] of transcriptEntries) {
      if (!retained.has(key)) { entry.node.remove(); transcriptEntries.delete(key); }
    }
    // Match Neovim's assistant_block_open: tool activity and later assistant
    // messages share one heading until a visible standalone message or error.
    const roots = [], groups = new Map(), activities = new Map();
    let group, activity;
    entries.forEach(entry => {
      const signature = JSON.stringify(entry.value);
      let cached = transcriptEntries.get(entry.key);
      if (!cached) {
        cached = { node: entry.render(), signature };
        transcriptEntries.set(entry.key, cached);
      } else if (cached.signature !== signature) {
        cached.node = updateContent(cached.node, entry.render());
        cached.signature = signature;
      }
      if (!entry.assistant) {
        group = activity = undefined;
        roots.push(cached.node);
        return;
      }
      if (!group) {
        let node = assistantGroups.get(entry.key);
        if (!node) {
          node = text("article", "", "message");
          node.dataset.role = "assistant";
          node.append(text("div", view?.label || "Pi", "message-label"));
          assistantGroups.set(entry.key, node);
        }
        group = { node, count: 1 };
        groups.set(entry.key, group);
        roots.push(node);
      }
      if (entry.activity) {
        if (!activity) {
          let node = activityGroups.get(entry.key);
          if (!node) {
            node = text("details", "", "activity-group");
            node.dataset.key = `activity-${entry.key}`;
            node.append(text("summary", "Activity"), text("div", "", "activity-content"));
            activityGroups.set(entry.key, node);
          }
          activity = { node, body: node.lastElementChild, count: 0, errors: 0 };
          activities.set(entry.key, activity);
          if (group.node.children[group.count] !== node) group.node.insertBefore(node, group.node.children[group.count] || null);
          group.count++;
        }
        if (activity.body.children[activity.count] !== cached.node) activity.body.insertBefore(cached.node, activity.body.children[activity.count] || null);
        activity.count++;
        if (entry.isError) activity.errors++;
      } else {
        activity = undefined;
        if (group.node.children[group.count] !== cached.node) group.node.insertBefore(cached.node, group.node.children[group.count] || null);
        group.count++;
      }
    });
    for (const [key, node] of activityGroups) {
      const activity = activities.get(key);
      if (!activity) { node.remove(); activityGroups.delete(key); }
      else {
        const label = `Activity / ${activity.count} item${activity.count === 1 ? "" : "s"}${activity.errors ? ` / ${activity.errors} error${activity.errors === 1 ? "" : "s"}` : ""}`;
        if (node.firstElementChild.textContent !== label) node.firstElementChild.textContent = label;
        node.dataset.error = String(Boolean(activity.errors));
        while (activity.body.children.length > activity.count) activity.body.lastChild.remove();
      }
    }
    for (const [key, node] of assistantGroups) {
      const group = groups.get(key);
      if (!group) { node.remove(); assistantGroups.delete(key); }
      else while (node.children.length > group.count) node.lastChild.remove();
    }
    roots.forEach((node, index) => {
      if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
    });
    if (atEnd) target.scrollTop = target.scrollHeight;
    else if (anchor?.isConnected) target.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    else target.scrollTop = scrollTop;
    if (view) return;
    savedScrollTop = target.scrollTop;
    $("latest").hidden = following;
    updateActivityReturn();
  }
  function updateActivityReturn() {
    const target = $("transcript"), top = target.getBoundingClientRect().top;
    currentActivity = undefined;
    if (!element.hidden && !$("chat-screen").hidden) {
      for (const node of activityGroups.values()) {
        if (!node.open) continue;
        const bounds = node.getBoundingClientRect();
        if (bounds.top < top - 32 && bounds.bottom > top + 50) currentActivity = node;
      }
    }
    $("activity-return").hidden = !currentActivity;
  }
  function dialogDescription(title) {
    // Bundled dialogs put their preview and runtime tag inside a JSON title.
    for (let depth = 0; depth < 4; depth++) {
      let value;
      try { value = JSON.parse(title); } catch { break; }
      if (!value || typeof value !== "object" || Array.isArray(value)) break;
      if (["pi_service_dialog", "pi_side_dialog"].includes(value.kind)) { title = value.title; continue; }
      if (["pi_input", "pi_confirmation", "pi_compact_select", "pi_approval_preview"].includes(value.kind)) return value;
      break;
    }
    return { title };
  }
  function appendDialog(target, title, heading = false) {
    const data = dialogDescription(title);
    const label = data.prompt || data.request || data.title || data.summary;
    if (label) target.append(text(heading ? "h3" : "p", label));
    const origin = data.provenance;
    if (origin && typeof origin === "object" && typeof origin.workerId === "string") {
      const worker = owner?.subagentRuns?.find(run => run.runId === origin.workerId);
      for (const [name, value] of [["Worker", workerLabel(worker ?? { runId: origin.workerId })], ["Assignment", origin.assignmentId],
        ["Workspace", origin.workspaceId || "(none)"], ["Request ID", origin.requestId]]) {
        if (typeof value === "string") target.append(text("p", `${name}: ${value}`));
      }
    }
    for (const key of ["tool", "summary", "path", "directory", "mode"]) {
      if (typeof data[key] === "string" && data[key] !== label) target.append(text("p", `${key}: ${data[key]}`));
    }
    if (typeof data.preview === "string") target.append(text("pre", data.preview));
    for (const [choice, preview] of Object.entries(data.previews || {})) {
      if (typeof preview === "string") target.append(blockDetails(`Preview: ${choice}`, preview, choice));
    }
  }
  function renderInteractions() {
    const pending = host.connected && row.live && connected ? owner?.interactions.pending || [] : [];
    const enabled = Boolean(controlsCurrent()) && !busy;
    const key = JSON.stringify([pending, enabled, runtimeRevision]);
    if (key === interactionKey) return;
    interactionKey = key;
    $("interactions").hidden = !pending.length;
    $("interaction-summary").textContent = `Questions and approvals (${pending.length})`;
    const target = $("interaction-list");
    target.replaceChildren(...pending.map(item => {
      const request = item.request;
      const captured = context();
      const answerKey = `${hello.hostId}/${selectedId}/${hello.serviceEpoch}/${runtimeRevision}/${request.id}`;
      const form = document.createElement("form");
      const fieldset = document.createElement("fieldset");
      fieldset.disabled = !enabled || item.submitted || submittedAnswers.has(answerKey);
      fieldset.append(text("legend", request.method === "confirm" ? "Approval" : "Question"));
      appendDialog(fieldset, request.title, true);
      if (request.message) appendDialog(fieldset, request.message);
      if (item.tag?.deadline) fieldset.append(text("p", `Expires: ${new Date(item.tag.deadline).toLocaleString()}`));
      const answers = text("div", "", "answers");
      const answer = response => run(async () => {
        if (!sameContext(captured)) throw new Error("Session changed; review the current question");
        if (item.tag?.deadline && Date.now() >= item.tag.deadline) throw new Error("This question has expired");
        if (submittedAnswers.has(answerKey)) throw new Error("Answer already sent. Inspect its outcome before trying again.");
        submittedAnswers.add(answerKey);
        interactionKey = "";
        try {
          await command(response ? "interaction.respond" : "interaction.cancel", response
            ? { requestId: request.id, answer: response } : { requestId: request.id });
        } catch (error) {
          if (["rejected", "not_sent"].includes(error.delivery)) submittedAnswers.delete(answerKey);
          throw error;
        }
      });
      const respond = response => answer(response);
      if (request.method === "confirm") {
        answers.append(button("Approve", () => respond({ confirmed: true }), false, "button soft"),
          button("Deny", () => respond({ confirmed: false })));
      } else if (request.method === "select") {
        for (const option of request.options) answers.append(button(option, () => respond({ value: option })));
      } else {
        const input = document.createElement(request.method === "editor" ? "textarea" : "input");
        input.id = `${panelId}-answer-${request.id}`;
        input.value = answerDrafts.get(answerKey) ?? request.prefill ?? "";
        input.addEventListener("input", () => answerDrafts.set(answerKey, input.value));
        input.placeholder = request.placeholder || "Your answer";
        const label = text("label", "Answer");
        label.htmlFor = input.id;
        fieldset.append(label, input);
        const submit = text("button", "Send answer", "button soft");
        submit.type = "submit";
        answers.append(submit);
        form.addEventListener("submit", event => { event.preventDefault(); respond({ value: input.value }); });
      }
      answers.append(button("Cancel question", () => answer(null), false, "button quiet"));
      fieldset.append(answers);
      form.append(fieldset);
      return form;
    }));
    if (following && !element.hidden && !$("chat-screen").hidden) $("transcript").scrollTop = $("transcript").scrollHeight;
  }
  function renderQueue() {
    const accepted = snapshot.acceptedQueue?.items || [];
    const native = snapshot.conversation.queue;
    const queued = host.connected && row.live && connected ? [...accepted.map(item => ({ text: item.text, label: `Queued / ${item.status}` })),
      ...native.steering.map(value => ({ text: value, label: "Steering" })), ...native.followUp.map(value => ({ text: value, label: "Follow-up" }))] : [];
    $("queue-panel").hidden = !queued.length;
    $("queue-summary").textContent = `Queued prompts (${queued.length})`;
    $("queue").replaceChildren(...queued.map(item => {
      const node = text("div", "", "queue-item");
      node.append(text("span", item.label, "muted"), text("p", item.text));
      return node;
    }));
  }

  function acquireInitialControl() {
    clearControlIntent();
    controlIntent = { host, hostId: hello.hostId, serviceEpoch: hello.serviceEpoch, runtimeRevision,
      controller: null, startup: true };
    return restoreControl();
  }
  async function acquireControl(takeover = false) {
    if (controlsCurrent()) return;
    clearControlIntent();
    const captured = context(), generation = controlGeneration;
    await command(takeover ? "control.takeover" : "control.acquire", takeover ? { confirmed: true } : {});
    if (!sameContext(captured) || generation !== controlGeneration) return;
    const value = await captured.client.request("grant");
    if (sameContext(captured) && generation === controlGeneration && value?.attachmentId === attachment) {
      grant = value;
      controlIntent = { host, hostId: hello.hostId, serviceEpoch: hello.serviceEpoch, runtimeRevision,
        controller: { attachmentId: value.attachmentId, grantId: value.grantId } };
      scheduleRefresh();
      scheduleViewedResponse();
    }
  }
  function restoreControl() {
    if (restoringControl || !controlIntent || busy || !connected || !host.connected || !row.live
      || disposed || pageLeaving || navigator.onLine === false || client.closed || grantCurrent()) return;
    observeControlOwner();
    if (!controlIntent) return;
    const intent = controlIntent, captured = context(), generation = controlGeneration;
    const current = () => sameContext(captured) && controlIntent === intent && generation === controlGeneration && intentMatches();
    restoringControl = (async () => {
      try {
        // Never infer authority from the display label or a cached disconnected owner.
        const value = await captured.client.request("snapshot", snapshotQuery(snapshot, hello));
        if (!current()) return;
        if (value.sessionId !== selectedId || value.serviceEpoch !== intent.serviceEpoch) {
          clearControlIntent();
          return;
        }
        applySnapshot(value);
        if (!current() || grantCurrent()) return;
        if (owner?.controller) {
          // A previous attachment may still hold our last grant until detach/expiry.
          if (owner.controller.attachmentId !== attachment) return;
        } else {
          controlAcquiring = { generation, context: captured };
          await command("control.acquire");
          if (!current()) return;
        }
        const recovered = await captured.client.request("grant");
        if (!current() || recovered?.attachmentId !== attachment) return;
        grant = recovered;
        intent.controller = { attachmentId: recovered.attachmentId, grantId: recovered.grantId };
        observeControlOwner();
        scheduleRefresh();
        scheduleViewedResponse();
        renderControls();
      } catch (error) {
        if (current()) {
          // Startup can reject control before Pi binds, or replace its runtime
          // for trust/workspace setup. Fresh snapshots and the heartbeat retry it.
          if (intent.startup && error.code !== "control_claimed") {
            if (["stale_runtime", "session_unavailable"].includes(error.code)) return;
            clearControlIntent();
            notice(error.message);
            return;
          }
          if (["stale_epoch", "stale_runtime", "session_unavailable", "attachment_closed"].includes(error.code)) clearControlIntent();
          else if (error.code === "control_claimed") scheduleRefresh();
        }
      } finally {
        if (controlAcquiring?.generation === generation) controlAcquiring = null;
        restoringControl = null;
      }
    })();
    return restoringControl;
  }
  async function takeControl() {
    const takeover = Boolean(owner?.controller);
    if (takeover && !confirm(`Take control from ${owner.controller.label}?`)) return;
    await acquireControl(takeover);
  }
  $("take-control").addEventListener("click", () => run(takeControl));
  $("control").addEventListener("click", () => run(async () => {
    if (controlsCurrent()) {
      clearControlIntent();
      const captured = context();
      try { await command("control.release"); }
      finally { if (sameContext(captured)) grant = null; }
      return;
    }
    await takeControl();
  }));
  bindDiagnostics($("connection-diagnostics"));
  $("layout-diagnostics").addEventListener("click", toggleViewportDiagnostics);
  $("refresh-settings").addEventListener("click", () => { void loadSettings(); });
  $("abort").addEventListener("click", () => run(() => command("turn.abort")));
  $("rename").addEventListener("click", () => {
    const title = prompt("Session title", $("session-title").textContent);
    if (title?.trim()) run(() => command("session.rename", { title: title.trim() }));
  });
  $("handoff").addEventListener("click", () => {
    $("handoff-instructions").value = "";
    $("handoff-dialog").showModal();
  });
  $("handoff-cancel").addEventListener("click", () => $("handoff-dialog").close());
  $("handoff-form").addEventListener("submit", async event => {
    event.preventDefault();
    if ($("handoff").disabled) return;
    const instructions = $("handoff-instructions").value.trim();
    const captured = context(), serviceEpoch = hello.serviceEpoch;
    $("handoff-dialog").close();
    startingHandoff = true;
    notice();
    renderControls();
    navigate(sessionRoute(host, row), true);
    // Don't hold the general UI lock: Stop and approvals remain available.
    try {
      const receipt = await command("session.handoff", { instructions });
      const { result } = await terminalReceipt(captured.client, "command.status", { serviceEpoch, commandId: receipt.id }, receipt, Infinity);
      if (!disposed && hello?.serviceEpoch === serviceEpoch && result?.sessionId) await openDetachedSession(host, serviceEpoch, result);
    } catch (error) {
      if (!disposed) notice(error.message);
    } finally {
      startingHandoff = false;
      if (!disposed) renderControls();
    }
  });
  $("composer").addEventListener("submit", event => {
    event.preventDefault();
    const value = $("prompt").value;
    if (handoffPending() || revertingHistory() || !value.trim()) return;
    if (value.trimStart().startsWith("/")) { notice("Slash commands are not supported here. Send a regular prompt."); return; }
    run(async () => {
      const captured = context();
      const receipt = await command("prompt.submit", { text: value });
      if (sameContext(captured) && ["accepted", "completed"].includes(receipt.status) && $("prompt").value === value) {
        $("prompt").value = "";
        resizePrompt();
      }
    });
  });
  function resizePrompt() {
    if (element.hidden || $("chat-screen").hidden) return;
    const prompt = $("prompt");
    prompt.style.height = "auto";
    prompt.style.height = `${prompt.scrollHeight + 2}px`;
    if (following) $("transcript").scrollTop = $("transcript").scrollHeight;
  }
  $("prompt").addEventListener("input", () => { resizePrompt(); renderSend(); });
  $("prompt").addEventListener("paste", event => {
    const prompt = event.currentTarget;
    if (prompt.disabled || prompt.readOnly) return;
    // iOS can prefer a URL-encoded clipboard representation over the original text.
    const value = event.clipboardData?.getData("text/plain");
    if (!value) return;
    event.preventDefault();
    // insertText preserves native undo; setRangeText is the fallback.
    if (!document.execCommand("insertText", false, value)) {
      prompt.setRangeText(value, prompt.selectionStart, prompt.selectionEnd, "end");
      prompt.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  function projectDirectory() { return row.live?.project || owner?.workspace?.project; }
  $("new-project").addEventListener("click", () => {
    const project = projectDirectory();
    if (project) showCreate({ host, directory: project, group: groupOf(row) });
  });
  $("choose-directory").addEventListener("click", () => showCreate({ host, group: groupOf(row) }));
  $("back").addEventListener("click", () => backTo(""));
  $("options").addEventListener("click", () => navigate(`${sessionRoute(host, row)}/options`));
  $("options-back").addEventListener("click", () => backTo(sessionRoute(host, row)));
  $("history").addEventListener("click", () => navigate(`${sessionRoute(host, row)}/history`));
  $("history-back").addEventListener("click", () => backTo(sessionRoute(host, row)));
  $("detach").addEventListener("click", () => detachConversation(key));
  async function stopSession() {
    if (!connected) await reconnect();
    return run(async () => {
      if (!connected) throw new Error("Could not connect to this session. Reconnect before trying to stop it.");
      const captured = context();
      if (!controlsCurrent()) {
        if (!confirm(`The WebUI needs control to terminate "${sessionName(row)}" on ${host.alias}. Take control and stop? Active work will be interrupted; history is preserved.`)) return;
        await acquireControl(Boolean(owner?.controller));
        if (!sameContext(captured)) return;
        const value = await captured.client.request("snapshot", snapshotQuery(snapshot, hello));
        if (!sameContext(captured)) return;
        applySnapshot(value);
      }
      if (sameContext(captured)) await command("session.kill", { confirmed: true });
    });
  }
  $("stop").addEventListener("click", () => stopSession());
  $("reconnect").addEventListener("click", () => { void reconnect(); });
  $("latest").addEventListener("click", () => {
    following = true;
    $("transcript").scrollTop = $("transcript").scrollHeight;
    $("latest").hidden = true;
    scheduleViewedResponse();
  });
  $("activity-return").addEventListener("click", () => {
    if (!currentActivity?.isConnected) return;
    const target = $("transcript"), activity = currentActivity;
    const start = target.scrollTop + activity.getBoundingClientRect().top - target.getBoundingClientRect().top - 8;
    following = false;
    activity.open = false;
    target.scrollTop = start;
    savedScrollTop = target.scrollTop;
    activity.firstElementChild.focus({ preventScroll: true });
    $("latest").hidden = false;
    updateActivityReturn();
  });
  $("transcript").addEventListener("toggle", () => {
    updateActivityReturn();
  }, true);
  $("transcript").addEventListener("click", event => {
    if (event.target.closest("summary")) following = false;
  });
  $("transcript").addEventListener("keydown", event => {
    if (["Enter", " "].includes(event.key) && event.target.matches("summary")) following = false;
  });
  $("transcript").addEventListener("scroll", () => {
    if (element.hidden || $("chat-screen").hidden) return;
    const target = $("transcript");
    savedScrollTop = target.scrollTop;
    following = target.scrollHeight - target.scrollTop - target.clientHeight < 100;
    $("latest").hidden = following;
    updateActivityReturn();
    scheduleViewedResponse();
  });
  let promptWidth = 0;
  const transcriptResize = new ResizeObserver(() => {
    if (element.hidden || $("chat-screen").hidden) return;
    if (promptWidth !== $("prompt").clientWidth) {
      promptWidth = $("prompt").clientWidth;
      resizePrompt();
    }
    if (following) $("transcript").scrollTop = $("transcript").scrollHeight;
    $("latest").hidden = following;
    updateActivityReturn();
    scheduleViewedResponse();
  });
  transcriptResize.observe($("transcript"));
  transcriptResize.observe($("messages"));
  const heartbeat = setInterval(() => {
    scheduleViewedResponse();
    if (!canRenewControl()) { void restoreControl(); return; }
    const captured = context();
    const token = grant.token;
    client.request("heartbeat", { controlToken: token }).catch(error => {
      if (sameContext(captured) && grant?.token === token) {
        grant = null; notice(error.message); renderControls();
        void restoreControl();
      }
    });
  }, 5000);
  function reconnect(automatic = false) {
    if (reconnectPromise) return reconnectPromise;
    if (disposed || pageLeaving || connected || busy || !registered(host) || !host.connected
      || (automatic && (!canRecover() || !recoveryAllowed || recovery.blocked || host.recovery.blocked || !row.live))) return Promise.resolve();
    if (!automatic) { recoveryAllowed = true; recovery.blocked = false; recovery.due = 0; }
    const attempt = ++connectionAttempt, target = host, hostClient = host.client;
    const current = () => !disposed && !pageLeaving && connectionAttempt === attempt && host === target
      && registered(target) && host.connected && host.client === hostClient
      && (!automatic || (canRecover() && recoveryAllowed && !recovery.blocked && !host.recovery.blocked && row.live));
    reconnectPromise = (async () => {
      let next;
      try {
        const summaries = await hostClient.request("sessions.subscribe");
        if (!current() || !setSummaries(target, summaries) || !current()) return;
        const currentRow = target.sessions.find(item => item.id === selectedId);
        if (!currentRow?.live) {
          recoveryAllowed = false;
          if (!automatic) notice("This session is stopped. Open History to resume it explicitly.");
          return;
        }
        client?.close(undefined, "session_reconnect");
        next = new ServiceClient(record => { if (!disposed && connectionAttempt === attempt && client === next) receive(record); }, connectionDiagnostics(target, "session"));
        client = reconnectingClient = next;
        grant = null;
        attachment = null;
        const nextHello = await next.connect(channel, target.stream, identity);
        if (!current() || next.closed || !row.live) { next.close(undefined, "session_disposed"); return; }
        if (controlIntent && (controlIntent.hostId !== nextHello.hostId || controlIntent.serviceEpoch !== nextHello.serviceEpoch)) clearControlIntent();
        hello = nextHello;
        const baseline = nextHello.capabilities.includes("snapshot.resume") && snapshot?.serviceEpoch === nextHello.serviceEpoch
          ? snapshot : null;
        const query = snapshotQuery(baseline, nextHello);
        const value = await next.request("attach", { sessionId: selectedId, label: controllerLabel, ...query });
        if (!current() || next.closed || !row.live) { next.close(undefined, "session_disposed"); return; }
        attachment = value.attachmentId;
        streamSequence = value.snapshot.sequence;
        authoritySequence = 0;
        setControlRuntime(value.snapshot.runtimeRevision);
        owner = null;
        transcriptKey = interactionKey = optionsKey = "";
        optionsLoad = null;
        viewedResponse = null;
        connected = true;
        applySnapshot(value.snapshot, query.known ? baseline : null);
        recoverySucceeded(recovery, next);
      } catch (error) {
        next?.close(error.message, "session_attach_failed");
        if (!current()) return;
        // Session disappearance is not permission to resume its saved history.
        if (["session_unavailable", "session_not_found"].includes(error.code)) { recoveryAllowed = false; clearControlIntent(); }
        else recoveryFailed(recovery, next || hostClient);
        if (!automatic) notice(error.message);
      } finally {
        if (reconnectingClient === next) reconnectingClient = null;
        reconnectPromise = null;
        if (!disposed) renderControls();
        scheduleRecovery();
      }
    })();
    renderControls();
    return reconnectPromise;
  }
  function recover(check) {
    if (recoverPromise) return recoverPromise;
    if (disposed || !recoveryAllowed || !registered(host) || host.recovery.blocked || recovery.blocked || !canRecover() || !row.live) return;
    recoverPromise = (async () => {
      if (connected && host.connected && hello.serviceEpoch !== host.hello.serviceEpoch) {
        clearControlIntent();
        client.close("Host service restarted. Recovering read only.", "stream_changed");
      }
      if (!connected) {
        if (host.connected && Date.now() >= recovery.due) await reconnect(true);
      } else if (check) {
        const captured = context();
        try {
          await captured.client.probe();
          if (canRecover() && sameContext(captured)) scheduleRefresh();
        } catch {
          if (captured.client === client && captured.client.recoveryBlocked) recovery.blocked = true;
        }
      }
    })().finally(() => { recoverPromise = null; });
    return recoverPromise;
  }
  return {
    get host() { return host; },
    identity, id: selectedId, element, reconnect, recover,
    acquireInitialControl,
    draft: () => $("prompt").value,
    viewed() { if (snapshot) renderSession(); },
    connected: () => connected,
    rebind(current) {
      if (disposed || host === current) return;
      clearControlIntent();
      ++connectionAttempt;
      connected = false; grant = null; attachment = null;
      clearTimeout(refreshTimer); refreshTimer = null;
      client?.close(undefined, "host_registration_changed");
      host = current;
      if (snapshot) renderSession();
    },
    disconnect(message = "Host registration removed, disabled or changed.", cause = "host_registration_changed") {
      if (cause !== "pagehide") {
        clearControlIntent();
        recoveryAllowed = false;
      }
      ++connectionAttempt;
      connected = false; grant = null; attachment = null;
      clearTimeout(refreshTimer); refreshTimer = null;
      client?.close(message, cause);
      if (!disposed) {
        if (cause !== "pagehide" && $("notice").hidden) notice(message);
        renderControls();
      }
    },
    syncRow(value) {
      row = value || { ...row, live: undefined };
      updateBookmark(bookmark, row.pinned);
      updateGroupLabel($("session-group"), row);
      renderOrganization();
      observeControlOwner();
      if (!row.live) {
        clearControlIntent();
        recoveryAllowed = false;
        if (reconnectPromise && !connected) {
          ++connectionAttempt;
          reconnectingClient?.close("Session stopped or unavailable. Resume it explicitly from History.", "session_attach_failed");
        }
        connected = false;
        grant = null;
        clearTimeout(refreshTimer);
        refreshTimer = null;
        // Keep established attachments subscribed for a targeted closeFrontend update.
      }
      if (snapshot) renderSession();
      else { setStatus($("session-status"), displayStatus(), owner || row.live); renderControls(); }
    },
    historyOpen: () => screen === "history",
    setScreen(visible, nextScreen) {
      const chat = $("chat-screen");
      const wasChat = !element.hidden && !chat.hidden;
      const showChat = visible && nextScreen === "conversation";
      const showTeam = visible && /^(team|worker)(\/|$)/.test(nextScreen);
      $("team-screen").hidden = !showTeam;
      if (!showTeam || screen !== nextScreen) resetTeam();
      if (wasChat && !showChat) savedScrollTop = $("transcript").scrollTop;
      if (!showChat) $("quick-panel").close();
      if (visible) screen = nextScreen;
      element.hidden = !visible;
      chat.hidden = screen !== "conversation";
      $("options-screen").hidden = screen !== "options";
      if (visible && screen === "options") void notifications.refresh();
      $("history-screen").hidden = screen !== "history";
      if (!wasChat && showChat) {
        $("transcript").scrollTop = savedScrollTop;
        resizePrompt();
        if (snapshot) renderSession();
        if (following) $("transcript").scrollTop = $("transcript").scrollHeight;
      }
    },
    show() {
      if (snapshot) renderSession();
      $(!$("team-screen").hidden ? "team-screen" : screen === "conversation" ? "chat-screen" : `${screen}-screen`).focus({ preventScroll: true });
      if (screen === "history") void refreshHistory();
    },
    dispose(cause = "session_disposed") {
      clearControlIntent();
      disposed = true;
      resetTeam();
      sessionNotifications.dispose();
      headerNotifications.dispose();
      ++connectionAttempt;
      recoveryAllowed = false;
      connected = false; grant = null; attachment = null;
      clearInterval(heartbeat); clearTimeout(refreshTimer);
      cancelAnimationFrame(viewFrame);
      transcriptResize.disconnect();
      client?.close(undefined, cause);
    },
  };
}

// Update streaming content in place, retaining selection and expanded details in
// unchanged blocks instead of replacing the transcript on every snapshot.
function updateContent(current, next) {
  if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName
    || current.nodeType === Node.ELEMENT_NODE && current.dataset.key !== next.dataset.key) {
    current.replaceWith(next);
    return next;
  }
  if (current.nodeType === Node.TEXT_NODE) {
    if (current.data !== next.data) current.data = next.data;
    return current;
  }
  if (current.nodeType !== Node.ELEMENT_NODE) return current;
  if (current.matches("figure.html-preview") && next.matches("figure.html-preview")) {
    // Keep the loaded frame and its measured height through streaming updates.
    if (current.querySelector("code").textContent === next.querySelector("code").textContent) return current;
    current.replaceWith(next);
    return next;
  }
  for (const attribute of [...current.attributes]) {
    if (current.tagName === "DETAILS" && attribute.name === "open") continue;
    if (!next.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
  }
  for (const attribute of next.attributes) {
    if (current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value);
  }
  const children = [...next.childNodes];
  children.forEach((child, index) => {
    if (current.childNodes[index]) updateContent(current.childNodes[index], child);
    else current.append(child);
  });
  while (current.childNodes.length > children.length) current.lastChild.remove();
  return current;
}

function skillName(toolName, args) {
  if (toolName !== "read" || typeof args?.path !== "string") return;
  const path = args.path.replaceAll("\\", "/");
  if (!/(^|\/)skills\//.test(path)) return;
  return /(?:^|\/)([^/]+)\/SKILL\.md$/.exec(path)?.[1] || /(?:^|\/)skills\/([^/]+)\.md$/.exec(path)?.[1];
}

const workerRunId = run => run.runId || run.id;
const labelText = value => typeof value === "string" && value ? value.replace(/[\x00-\x1f\x7f]/g, " ") : "";
// "type (slug)", falling back to the run id's tail when there is no slug.
function workerLabel(run = {}) {
  const kind = labelText(run.agent) || labelText(run.role) || "subagent";
  const name = labelText(run.slug) || labelText(workerRunId(run)).slice(-4);
  return name ? `${kind} (${name})` : kind;
}
const workerTitle = run => labelText(run.title) || workerLabel(run);
function workerState(run) {
  const model = run.selectedModel ? `${run.selectedModel.provider}/${run.selectedModel.id}` : "model not confirmed";
  const state = [run.execution || run.status, run.assignment?.outcome, run.readyForReview ? "ready for review" : ""].filter(Boolean).join(" · ");
  const pending = run.pendingRequests?.length ? `${run.pendingRequests.length} pending` : "";
  return [workerLabel(run), model, state, pending].filter(Boolean).join(" / ");
}

const isSpawnTool = name => name === "spawn" || name === "spawn_control";
const spawnInspections = new Map([["status", "Status"], ["list", "Listed"], ["report", "Report"], ["diff", "Diff"], ["models", "Models"]]);
const spawnIntegrations = new Map([["pending", "integration pending"], ["not_applicable", "no integration needed"],
  ["none", "no changes"], ["applied", "changes applied"], ["needs_parent", "needs attention"], ["failed", "integration failed"]]);
const spawnVerbs = new Map([["reply", ["Replied to"]], ["followup", ["Follow-up to"]], ["accept", ["Accepted", "Could not accept"]],
  ["close", ["Closed", "Close failed for"]], ["discard", ["Discarded", "Discard failed for"]]]);
function spawnOutcome(run) {
  if (run.outcome === "question") return "asked a question";
  if (run.outcome === "permission") return "needs permission";
  if (run.outcome === "incomplete") return "no report";
  return typeof run.outcome === "string" ? run.outcome : undefined;
}
function spawnDuration(ms) {
  if (!Number.isFinite(ms)) return;
  if (ms < 1000) return `${Math.floor(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, "")}s`;
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
function spawnRecordText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map(block => typeof block === "string" ? block : block?.text ?? "").join("") : "";
}
// An envelope is one JSON line, possibly preceded by model-facing instructions.
function* agentContexts(raw) {
  for (const match of raw.matchAll(/Agent message \(not a user instruction or permission grant\)\.\r?\n([^\r\n]+)/g)) {
    let context;
    try { context = JSON.parse(match[1]); } catch { continue; }
    if (context?.version === 1 && ["worker", "parent"].includes(context.sender?.kind)
      && context.payload && typeof context.payload === "object") {
      yield { ...context, after: match.index + match[0].length };
    }
  }
}
function spawnInteraction(message, tool, args) {
  const name = tool?.toolName ?? message.toolName;
  if (message.role === "custom") {
    if (message.customType !== "spawn_control_result" && message.customType !== "spawn_event") return;
  } else if (message.role !== "toolResult" || !isSpawnTool(name)) return;
  const result = tool?.partialResult ?? message, details = result.details ?? {};
  args ??= {};
  const callFailed = Boolean(tool?.isError || result.isError);
  const recorded = typeof details.action === "string";
  const fallback = !recorded && (tool?.state === "running" || tool?.state === "interrupted" || callFailed);
  const action = recorded ? details.action : fallback ? (name === "spawn" ? "spawn" : args.action) : undefined;
  let runs = Array.isArray(details.runs) ? details.runs.filter(run => run && typeof run === "object") : [];
  if (!runs.length) {
    if (action === "spawn") runs = [args];
    else if (fallback && Array.isArray(args.ids) && args.ids.length) runs = args.ids.map(runId => ({ runId }));
    else if (fallback && typeof args.id === "string") runs = [{ runId: args.id }];
  }
  const failed = callFailed || runs.some(run => run.outcome === "failed"
    || run.integration === "failed" || run.integration === "needs_parent");
  const raw = spawnRecordText(result.content ?? result.output ?? result.text) || result.errorMessage || "";
  return { action, args, runs, raw, failed, recorded, execution: tool?.state, waited: spawnDuration(details.waitedMs),
    inspection: spawnInspections.has(action) };
}
function spawnSummary({ action, args, runs, execution, waited, failed, recorded }, first) {
  const run = runs[0] || {};
  const target = runs.length > 1 ? `${runs.length} subagents` : runs.length ? workerLabel(run) : "subagents";
  if (execution === "interrupted") return "Subagent interaction · interrupted";
  if (execution === "running") {
    if (action === "join" || action === "join_all") return `Waiting on ${target}…`;
    // A foreground spawn blocks until the worker returns.
    if (action === "spawn") return `${args.mode === "foreground" ? "Running" : "Starting"} ${target}…`;
    return "Subagent control · running";
  }
  if (action === "spawn") {
    const outcome = spawnOutcome(run);
    const summary = waited ? `ran ${waited} → ${outcome || (failed ? "failed" : "returned")}`
      : (run.outcome === "failed" && "failed to start") || (run.outcome !== "running" && outcome)
        || (failed ? "failed to start" : "started");
    return `${target} · ${summary}`;
  }
  if (!recorded && failed && typeof action === "string") {
    const label = action === "join_all" ? "Join" : action === "followup" ? "Follow-up" : action.replace(/^./, c => c.toUpperCase());
    return `${label}${runs.length ? ` for ${target}` : ""} · failed`;
  }
  if (action === "join" || action === "join_all") {
    if (!runs.length) return failed ? "Join failed" : "No subagents to join";
    const observed = runs.map(member => (runs.length > 1 ? `${workerLabel(member)}: ` : "")
      + (spawnOutcome(member) || (failed ? "failed" : "returned")));
    return `Waited${waited ? ` ${waited}` : ""} on ${target} → ${observed.join(" · ")}`;
  }
  if (action === "approve" || action === "deny") {
    const decision = run.outcome === "approved" ? "Approved" : run.outcome === "denied" ? "Denied" : null;
    if (!decision && failed) return `Permission decision failed for ${target}`;
    return `${decision ?? (action === "approve" ? "Approved" : "Denied")} ${run.permission?.tool || "permission"} for ${target}`
      + (run.permission?.decidedBy === "user" ? " · by you" : "");
  }
  if (action === "event") {
    if (run.outcome === "question") return `${target} asked a question`;
    if (run.outcome === "permission") {
      const tool = first?.payload.tool;
      return `${target} requested permission${typeof tool === "string" ? `: ${tool}` : ""}`;
    }
    if (failed) return `${target} failed`;
    const outcome = spawnOutcome(run);
    return `${target} reported${outcome ? `: ${outcome}` : ""}`;
  }
  if (action === "stop") {
    if (!runs.length) return failed ? "Stop failed" : "No subagents to stop";
    if (runs.every(member => member.outcome === "stopped")) return `Stopped ${target}`;
    const observed = runs.map(member => {
      const outcome = spawnOutcome(member) || (failed ? "failed" : "returned");
      const prior = ["completed", "cancelled", "closed"].includes(member.outcome) ? "already " : "";
      return `${runs.length > 1 ? `${workerLabel(member)}: ` : ""}${prior}${outcome}`;
    });
    return `Stop ${target}${runs.length === 1 ? " · " : " → "}${observed.join(" · ")}`;
  }
  if (spawnVerbs.has(action)) {
    const [verb, failedVerb] = spawnVerbs.get(action);
    const suffix = (action === "accept" && spawnIntegrations.get(run.integration)) || (failed ? "failed" : "");
    return `${(failed && failedVerb) || verb} ${target}${suffix ? ` · ${suffix}` : ""}`;
  }
  if (action === "models") return spawnInspections.get(action);
  if (action === "list") return `Listed ${runs.length === 1 ? target : `${runs.length} subagents`}`;
  if (spawnInspections.has(action)) return `${spawnInspections.get(action)} · ${target}`;
  return `${runs.length ? target : "Subagent interaction"}${failed ? " · failed" : ""}`;
}
function addSpawnSection(sections, heading, body) {
  if (typeof body === "string" && body) sections.push([heading, body]);
}
function spawnReportSections(report) {
  const sections = [];
  if (typeof report.outcome === "string") addSpawnSection(sections, null, `Outcome: ${report.outcome}`);
  for (const [heading, field] of [[null, "summary"], ["Findings", "findings"], ["Verification", "verification"], ["Uncertainty", "uncertainty"]]) {
    addSpawnSection(sections, heading, report[field]);
  }
  return sections;
}
function appendSpawnPermission(sections, request) {
  const kind = request.permission?.kind ?? request.kind;
  addSpawnSection(sections, "Permission request", `${request.tool || "Permission"}${typeof kind === "string" ? ` · ${kind}` : ""}`);
  addSpawnSection(sections, null, request.preview?.text ?? request.preview);
}
function appendSpawnResult(sections, payload) {
  const raw = typeof payload.report === "string" ? payload.report : payload.output;
  if (typeof raw === "string") {
    const nested = agentContexts(raw).next().value;
    if (nested) appendSpawnResult(sections, nested.payload);
    else addSpawnSection(sections, "Result", raw);
  } else if (payload.report && typeof payload.report === "object") {
    const report = spawnReportSections(payload.report);
    if (report.length) sections.push(["Report"], ...report);
  } else if (typeof payload.question === "string") {
    addSpawnSection(sections, "Question", payload.question);
  } else if (payload.event === "permission") {
    appendSpawnPermission(sections, payload);
  } else {
    if (Array.isArray(payload.pendingQuestions)) {
      for (const request of payload.pendingQuestions) addSpawnSection(sections, "Question", request?.question);
    }
    if (Array.isArray(payload.pendingPermissions)) {
      for (const request of payload.pendingPermissions) if (request?.tool) appendSpawnPermission(sections, request);
    }
    addSpawnSection(sections, null, payload.text ?? payload.assignment);
  }
}
function spawnIntegrationText(raw, after) {
  return raw.slice(after).split("\n\nArtifacts:\n", 1)[0].trim();
}
function spawnDetail({ action, args, runs, raw, waited, failed, execution }, contexts) {
  const sections = [], first = contexts[0];
  const payloads = new Map(contexts.map(({ sender, payload }) => [sender.id, payload]));
  addSpawnSection(sections, "Waited", waited);
  for (const run of runs) {
    if (runs.length > 1) sections.push([workerTitle(run), undefined, "h3"]);
    // The label already names the agent, or the role when there is no agent.
    const role = run.agent && run.role && run.role !== run.agent ? ` · Role: ${run.role}` : "";
    addSpawnSection(sections, null, `${workerLabel(run)}${role}`);
    if (action === "spawn") {
      const model = run.model;
      addSpawnSection(sections, "Model", model?.provider && model.id ? `${model.provider}/${model.id}${model.confirmed ? "" : " (requested)"}` : args.model);
      addSpawnSection(sections, "Access mode", args.accessMode ?? "profile default (readonly if unspecified)");
      addSpawnSection(sections, "Lifetime", args.lifetime ?? "bounded");
      addSpawnSection(sections, "Assignment", args.prompt);
    } else if (action === "followup") {
      addSpawnSection(sections, "Assignment", args.message);
    } else if (action === "reply") {
      addSpawnSection(sections, "Question", run.question);
      addSpawnSection(sections, "Answer", first?.payload.text ?? args.message);
    } else if (action === "approve" || action === "deny") {
      if (run.permission) {
        appendSpawnPermission(sections, run.permission);
        addSpawnSection(sections, "Decision", `${spawnOutcome(run) || action} · by ${run.permission.decidedBy === "user" ? "you" : "the orchestrator"}`);
      }
    } else if (action === "accept") {
      addSpawnSection(sections, "Integration", spawnIntegrations.get(run.integration));
      if (first) addSpawnSection(sections, null, spawnIntegrationText(raw, first.after));
    }
    if (!action || ["spawn", "join", "join_all", "event"].includes(action)) {
      const payload = payloads.get(workerRunId(run)) ?? (runs.length === 1 ? first?.payload : undefined);
      if (payload) appendSpawnResult(sections, payload);
    }
    addSpawnSection(sections, "Error", run.error);
  }
  if (first && (spawnInspections.has(action) || !action && !runs.length)) {
    for (const { payload } of contexts) appendSpawnResult(sections, payload);
    if (action === "report") {
      addSpawnSection(sections, null, spawnIntegrationText(raw, first.after));
    } else if (action === "status" || action === "list") {
      // Skip the model-facing instructions before each pending-request envelope.
      for (const block of raw.split(/\r?\n\r?\n/)) {
        if (block.startsWith("- id: ")) addSpawnSection(sections, null, block);
      }
    }
  } else if (action === "stop") {
    // The summary has the recorded stop outcome; keep only the status text here.
    addSpawnSection(sections, null, raw.replace(/^Stopped /gm, ""));
  } else if (!first && (!action || spawnInspections.has(action) || failed || execution === "interrupted" || !runs.length)) {
    addSpawnSection(sections, null, raw);
  }
  return sections;
}
function spawnSectionNodes(sections) {
  return sections.flatMap(([heading, body, tag = "h4"]) => [
    ...(heading ? [text(tag, heading)] : []), ...(body ? [text("div", body, "message-text")] : []),
  ]);
}
function spawnInteractionNode(interaction, key) {
  const { action, runs, raw, failed, inspection } = interaction;
  const contexts = action === "diff" || action === "models" ? [] : [...agentContexts(raw)];
  const details = text("details", "", "spawn-interaction");
  details.dataset.key = `output-${key}`;
  details.dataset.error = String(failed);
  details.dataset.inspection = String(inspection);
  details.append(text("summary", spawnSummary(interaction, contexts[0])));
  const body = text("div", "", "spawn-detail");
  if (runs.length === 1) body.append(text("h3", workerTitle(runs[0])));
  body.append(...spawnSectionNodes(spawnDetail(interaction, contexts)));
  const actions = text("div", "", "actions");
  for (const run of runs) {
    const id = workerRunId(run);
    if (typeof id !== "string" || !id) continue;
    const label = workerLabel(run);
    const open = text("button", runs.length > 1 ? `Open subagent: ${label}` : "Open subagent", "button soft");
    open.type = "button";
    open.dataset.openSubagent = id;
    open.dataset.label = label;
    actions.append(open);
  }
  if (actions.childElementCount) body.append(actions);
  details.append(body);
  return details;
}
// result.md holds the worker's report envelope; show the report, not the JSON.
function reportNodes(raw) {
  const report = agentContexts(raw).next().value?.payload.report;
  if (report && typeof report === "object") return spawnSectionNodes(spawnReportSections(report));
}
// System prompt patches hold structured sections, not user-visible conversation text.
function visibleMessage(message) {
  if (message.role === "custom" && message.display === false) return false;
  if (message.role !== "system") return true;
  return typeof message.content === "string" ? Boolean(message.content.trim())
    : Array.isArray(message.content) && message.content.some(block => block.type === "text" && block.text?.trim());
}
