import { ServiceClient, requestId } from "./client.js";
import { browserFetch } from "./browser-access.js";
import { renderMarkdown } from "./markdown.js";
import { snapshotQuery, mergeSnapshot } from "./snapshot.js";
import { exportDiagnostics, clearDiagnostics, recordDiagnostic } from "./diagnostics.js";
import { setupNotifications } from "./notifications.js";
import { setupHosts } from "./hosts.js";
import { setupProjects, projectMessageLabel, projectName, projectProblems } from "./projects.js";
import { renderModelButton, sameModel, setupModelPicker, tokenCount } from "./model-picker.js";
import { buildHistoryTree, historyText, historyTitle, historyView, isTurn } from "./history-tree.js";

const $ = id => document.getElementById(id);
const text = (tag, value, className) => {
  const node = document.createElement(tag);
  node.textContent = value ?? "";
  if (className) node.className = className;
  return node;
};
// Mirror nvim/lua/ubipi/workspace-summary.lua highlighting.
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
const modelPicker = setupModelPicker();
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
notifications.onThreadsChange(() => renderOverview());
const sessionName = row => row?.role === "coordinator" ? "Coordinator" : row?.name || !row?.place && row?.cwd?.split("/").filter(Boolean).pop() || "Untitled thread";
const threadKey = (hostId, threadId) => `${hostId}/${threadId}`;
const threadRoute = (host, row) => `#threads/${host.hostId}/${row.id}`;
let networkStatus;
let hosts = [], threadViews = new Map(), activeKey = null, activeScreen = "overview", connecting = false;
let updating = false;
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
          const summaries = await connection.request("threads.subscribe");
          if (host.client === connection && registered(host) && !connection.closed) setSummaries(host, summaries);
        }
      } catch {
        if (host.client === connection && connection?.recoveryBlocked) state.blocked = true;
      }
    })().finally(() => { host.recovering = null; });
  }
  // Each host and attachment progresses without waiting for another host's handshake.
  for (const threadView of threadViews.values()) void threadView.recover(check);
  scheduleRecovery(recoveryCheck);
}
const expandedSubagents = new Set(), expandedProblems = new Set();
let showArchived = false, openingProject = null;
// Key of the threads without a project, in the page and in the saved layout.
const noProject = "";
const layoutKey = "ubipi:project-layout";
function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function writeLocal(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Keep state in this page. */ }
}
const savedLayout = readLocal(layoutKey);
const strings = value => Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
const hexColor = value => typeof value === "string" && /^#[0-9a-f]{6}$/.test(value);
// Order and collapse state of this browser, by project ID.
const projectLayout = {
  projects: strings(savedLayout?.projects),
  threads: new Map(Object.entries(savedLayout?.threads || {}).map(([id, order]) => [id, strings(order)])),
  collapsed: new Set(strings(savedLayout?.collapsed)),
};
function saveProjectLayout() {
  writeLocal(layoutKey, { projects: projectLayout.projects, threads: Object.fromEntries(projectLayout.threads), collapsed: [...projectLayout.collapsed] });
}
// In the default order of projects, the same as in Neovim.
const projectRows = value => (Array.isArray(value) ? value.filter(item => typeof item?.id === "string" && item.id) : []).sort((a, b) => {
  const left = projectName(a).toLowerCase(), right = projectName(b).toLowerCase();
  return left === right ? a.id < b.id ? -1 : 1 : left < right ? -1 : 1;
});
// Keep the metadata for offline pins and projects in memory while this page is open.
const cachedHosts = new Map();
function cacheSummaries(host) {
  const entry = { hostId: host.hostId, key: host.key, alias: host.alias, projects: host.projects,
    threads: host.threads.filter(row => row.pinned && !row.archived && row.role !== "coordinator")
      .map(({ id, name, cwd, createdAt, projectId, pinned, branches }) => ({ id, name, cwd, createdAt, projectId, pinned, branches }))
      .sort((a, b) => a.id.localeCompare(b.id)) };
  if (JSON.stringify(entry) === JSON.stringify(cachedHosts.get(host.hostId))) return;
  for (const [id, saved] of cachedHosts) if (id !== host.hostId && saved.key === host.key) cachedHosts.delete(id);
  cachedHosts.set(host.hostId, entry);
}
function cachedHost(host) {
  return host.hostId ? cachedHosts.get(host.hostId) : [...cachedHosts.values()].find(saved => saved.key === host.key);
}
function overviewHosts() {
  const visible = new Map();
  for (const host of uniqueHosts()) {
    const id = host.hostId || cachedHost(host)?.hostId || host.key;
    if (!visible.has(id) || hostOnline(host)) visible.set(id, host);
  }
  return [...visible.values()];
}
const lastKnown = host => hostOnline(host) ? host : cachedHost(host);
const overviewRows = host => lastKnown(host)?.threads ?? [];
const supports = (host, capability) => host.hello?.capabilities.includes(capability) === true;
// The registry identifies the hub even when its last project summaries are offline.
function projectHubs() {
  const host = hosts.find(candidate => candidate.hostId === networkStatus?.hub);
  const projects = host && lastKnown(host)?.projects;
  return projects ? [{ host, hostId: host.hostId, online: hostOnline(host), projects }] : [];
}
const findProject = id => id ? projectHubs()[0]?.projects.find(project => project.id === id) : undefined;
// Projects of two hubs can have the same ID, so an action names the hub whose data was shown.
function hubChanged(hostId) {
  const [hub] = projectHubs();
  return hostId && hub && hub.hostId !== hostId ? `The projects now come from another hub, ${hub.host.alias}. Nothing was changed.` : "";
}
// Sends to the hub, or fails with the reason.
async function hubRequest(method, payload, hostId, timeout) {
  const hub = projectHubs()[0], changed = hubChanged(hostId);
  if (changed) throw new Error(changed);
  if (!hub) throw new Error("The hub is unavailable. Check Settings > Hosts.");
  if (!hub.online) throw new Error(`The hub ${hub.host.alias} is not connected; projects can't be opened or changed.`);
  return hub.host.client.request(method, payload, timeout);
}
// Why no thread can go to this project, by the last known projects.
function projectProblem(id) {
  const project = findProject(id);
  return !project ? "The project no longer exists" : project.error ? `Project ${projectName(project)} is invalid on the hub`
    : project.archived ? `Project ${projectName(project)} is archived` : "";
}
// The project if new threads can start in it, else the reason. Without current rows from the hub it is kept.
function startableProject(id) {
  const problem = id && projectHubs()[0]?.online ? projectProblem(id) : "";
  return problem ? { problem } : { id };
}
// Runs one action of the project list at a time. When its row goes, the next one moves under the finger,
// so further taps are ignored until shortly after the list has been updated.
let listBusy = false;
async function listAction(run) {
  if (listBusy) return;
  listBusy = true;
  try {
    await perform(async () => {
      await run();
      const [hub] = projectHubs(), connection = hub?.online && hub.host.client;
      const summaries = connection && await connection.request("threads.subscribe").catch(() => null);
      if (summaries && hub.host.client === connection && !connection.closed) setSummaries(hub.host, summaries);
    });
  } finally { setTimeout(() => { listBusy = false; }, 500); }
}
function toast(message) {
  const node = text("div", "", "stop-notice"), label = text("span", message, "stop-message");
  label.setAttribute("role", "status");
  node.append(label, button("Dismiss", () => node.remove()));
  $("stop-notices").append(node);
  setTimeout(() => node.remove(), 12000);
}
const projects = setupProjects({ request: hubRequest, toast,
  hosts: () => overviewHosts().map(host => ({ id: lastKnown(host)?.hostId, alias: host.alias })).filter(host => host.id),
  storage(id, projectId) {
    const host = uniqueHosts().find(host => host.hostId === id && hostOnline(host));
    return host?.client.request("project.storage", { projectId, serviceEpoch: host.hello.serviceEpoch }, 130000);
  },
  directories(id, query) {
    const host = uniqueHosts().find(host => host.hostId === id && hostOnline(host));
    if (!host) throw new Error("Connect to this host for directory suggestions and remote detection.");
    return host.client.request("host.directories", { serviceEpoch: host.hello.serviceEpoch, ...query });
  },
});
const keyOf = (host, row) => threadKey(host.hostId || cachedHost(host)?.hostId, row.id);
const findThreadEntry = key => [...$("thread-list").querySelectorAll(".thread-entry")].find(entry => entry.dataset.key === key);
let threadDrag, revealedThread, threadActionsTarget, projectActionsTarget;
const quickNotifications = notifications.bindThread($("thread-actions-notifications"), $("thread-actions-notification-status"), () => {
  const { host, id } = threadActionsTarget || {};
  const hostId = host && (host.hostId || cachedHost(host)?.hostId);
  return hostId ? { hostId, threadId: id } : null;
});
const pendingStops = new Map();
function canStopThread(host, row) {
  return !pageLeaving && hostOnline(host) && host.hello.capabilities.includes("thread.manage")
    && !!row?.live && row.live.status !== "Stopping";
}
function canRequestThreadStop(host, row) {
  return canStopThread(host, row) && !pendingStops.has(threadKey(host.hello.hostId, row.id));
}
function renderThreadActions() {
  if (!$("thread-actions-dialog").open || !threadActionsTarget) return;
  quickNotifications.render();
  const { host, id } = threadActionsTarget;
  const row = overviewRows(host).find(row => row.id === id);
  const issue = threadOrganizationIssue(host, row), projectIssue = issue || threadProjectIssue(host, row);
  $("thread-actions-name").textContent = row ? sessionName(row) : "Thread unavailable";
  $("thread-actions-directory").textContent = threadLocation(host, row, row?.live?.project || row?.cwd);
  $("thread-actions-current-project").textContent = row ? projectLabel(row.projectId) : "";
  $("thread-actions-status").textContent = issue;
  const selected = $("thread-actions-project").value, unusable = projectIssue ? "" : moveProblem(row, selected, threadActionsTarget.hubId);
  $("thread-actions-project-status").textContent = issue ? "" : projectIssue || unusable;
  $("thread-actions-extra").replaceChildren(...(row ? [...branchLabels(row).map(label => `Branch ${label}`),
    ...waitingChecks(row).map(({ project, start }) => `${start.name}: waiting ${waitsFor(project, start)}`)] : []).map(line => text("p", line, "muted")));
  $("thread-actions-create").disabled = !hostOnline(host) || !row;
  $("thread-actions-stop").disabled = !canRequestThreadStop(host, row);
  $("thread-actions-pin").textContent = row?.pinned ? "Unpin thread" : "Pin thread";
  $("thread-actions-pin").disabled = Boolean(issue);
  $("thread-actions-project").disabled = Boolean(projectIssue);
  $("thread-actions-move").disabled = Boolean(projectIssue || unusable);
  fillProjectOptions($("thread-actions-project"), selected, row?.projectId);
}
function showThreadActions(host, row) {
  threadActionsTarget = { host, id: row.id, key: keyOf(host, row), hubId: projectHubs()[0]?.hostId };
  $("thread-actions-dialog").querySelector(".move-to-project").open = false;
  $("thread-actions-dialog").showModal();
  void notifications.refresh();
  fillProjectOptions($("thread-actions-project"), row.projectId, row.projectId);
  renderThreadActions();
}
function prepareThreadStop(host, row, pending = {}) {
  const key = threadKey(host.hello.hostId, row.id);
  const connection = host.client;
  const envelope = { version: 1, id: requestId(), threadId: row.id, serviceEpoch: host.hello.serviceEpoch,
    runtimeRevision: row.live.runtimeRevision, operation: "thread.kill", payload: { confirmed: true } };
  pendingStops.set(key, pending);
  return async () => {
    if (pendingStops.get(key) !== pending) return;
    try {
      if (!canStopThread(host, row) || host.client !== connection || host.hello.serviceEpoch !== envelope.serviceEpoch) {
        throw new Error("Host connection changed. Stop cancelled.");
      }
      const receipt = receiptResult(await connection.request("thread.manage", envelope));
      await terminalReceipt(connection, "thread.manage.status", {
        serviceEpoch: envelope.serviceEpoch, commandId: envelope.id, threadId: row.id,
      }, receipt);
      const summaries = await connection.request("threads.subscribe");
      if (registered(host) && host.client === connection) setSummaries(host, summaries);
    } catch (error) {
      if (pendingStops.get(key) === pending) {
        notice(error.code === "delivery_uncertain" ? `${sessionName(row)}: ${error.message}`
          : `Could not confirm stop for "${sessionName(row)}": ${error.message}`);
      }
    } finally {
      if (pendingStops.get(key) === pending) {
        pending.message?.remove();
        pendingStops.delete(key);
        renderOverview();
      }
    }
  };
}
function queueThreadStop(host, row) {
  if (!canRequestThreadStop(host, row)) return;
  const key = threadKey(host.hello.hostId, row.id);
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
    (findThreadEntry(key)?.querySelector(".thread-row") || $("overview"))
      .focus({ preventScroll: true });
    $("reorder-status").textContent = `Stop cancelled for ${sessionName(row)}.`;
  });
  undo.setAttribute("aria-label", `Undo stop for ${sessionName(row)}`);
  message.append(status, undo);
  $("stop-notices").append(message);
  const stop = prepareThreadStop(host, row, pending);
  revealedThread = null;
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
function threadOrderFor(projectId, keys) { return ordered(projectLayout.threads.get(projectId), keys); }
function saveThreadOrder(projectId, order) {
  projectLayout.threads.set(projectId, order);
  saveProjectLayout();
}
function bindThreadReorder(link, key, name, projectId, keys, canStop) {
  link.setAttribute("aria-describedby", "reorder-help");
  link.title = `Drag to reorder within this project (press and hold on touch). Arrow keys: up/down to reorder.${canStop ? " Swipe left or press Left Arrow for Stop." : ""}`;
  link.addEventListener("keydown", event => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const after = event.key === "ArrowDown";
    const entry = link.closest(".thread-entry"), adjacent = after ? entry.nextElementSibling : entry.previousElementSibling;
    // Pinned and unpinned threads are ordered separately.
    if (!adjacent || adjacent.dataset.pinned !== entry.dataset.pinned) return;
    saveThreadOrder(projectId, moveItem(threadOrderFor(projectId, keys), key, adjacent.dataset.key, after));
    renderOverview();
    findThreadEntry(key)?.querySelector(".thread-row").focus();
    $("reorder-status").textContent = `${name} moved ${after ? "down" : "up"}.`;
  });
}
function bindThreadDrag(heading, key, projectId, keys, stop, onStop) {
  const list = $("thread-list"), swipe = heading.parentElement;
  const revealWidth = 88;
  let holdTimer;
  const reveal = open => {
    if (open) {
      for (const entry of list.querySelectorAll(".thread-swipe.open")) {
        if (entry !== swipe) {
          entry.classList.remove("open");
          entry.style.removeProperty("--swipe-x");
        }
      }
    }
    revealedThread = open ? key : revealedThread === key ? null : revealedThread;
    swipe.classList.toggle("open", open);
    swipe.style.setProperty("--swipe-x", `${open ? -revealWidth : 0}px`);
  };
  reveal(!stop.disabled && revealedThread === key);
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
    if (event.target.closest("button") || revealedThread !== key) return;
    event.preventDefault();
    event.stopPropagation();
    reveal(false);
  }, true);
  const start = (point, touch) => {
    threadDrag = { key, entry: heading.closest(".thread-entry"), pointerId: point.pointerId,
      startX: point.clientX, startY: point.clientY, touch, active: false, order: threadOrderFor(projectId, keys), moved: false,
      revealed: revealedThread === key, swiping: false, offset: revealedThread === key ? revealWidth : 0 };
    window.addEventListener("blur", cancel);
  };
  const lift = () => {
    const drag = threadDrag;
    reveal(false);
    const rect = drag.entry.getBoundingClientRect();
    // Keep the real entry in the list as the drop gap and touch-event target.
    drag.preview = drag.entry.cloneNode(true);
    drag.preview.classList.add("thread-drag-preview");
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
    const drag = threadDrag;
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
    const over = document.elementFromPoint(point.clientX, point.clientY)?.closest(".thread-entry");
    if (!over || over === drag.entry || over.parentElement !== drag.entry.parentElement
      || over.dataset.pinned !== drag.entry.dataset.pinned) return;
    const rect = over.getBoundingClientRect(), after = point.clientY > rect.top + rect.height / 2;
    drag.order = moveItem(drag.order, key, over.dataset.key, after);
    const before = after ? over.nextSibling : over;
    if (before !== drag.entry) over.parentElement.insertBefore(drag.entry, before);
  };
  const finish = (cancelled = false) => {
    const drag = threadDrag;
    if (!drag) return;
    threadDrag = null;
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
    if (!cancelled && drag.moved && !drag.swiping) saveThreadOrder(projectId, drag.order);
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
    if (!pendingStops.get(key)?.message) findThreadEntry(key)?.querySelector(".thread-row").focus({ preventScroll: true });
  };
  const cancel = () => finish(true);
  const pointerMove = event => { if (event.pointerId === threadDrag?.pointerId) move(event); };
  const pointerFinish = event => { if (event.pointerId === threadDrag?.pointerId) finish(event.type !== "pointerup"); };
  const touchMove = event => {
    if (event.touches.length !== 1) { finish(true); return; }
    move(event.touches[0]);
    if (threadDrag?.active || threadDrag?.swiping) event.preventDefault();
  };
  const touchFinish = event => {
    if (threadDrag?.active || threadDrag?.swiping) event.preventDefault();
    finish(event.type === "touchcancel" || event.touches.length > 0);
  };
  heading.addEventListener("pointerdown", event => {
    if (event.target.closest("button") || event.pointerType === "touch" || event.button !== 0 || threadDrag) return;
    start(event, false);
    document.addEventListener("pointermove", pointerMove);
    document.addEventListener("pointerup", pointerFinish);
    document.addEventListener("pointercancel", pointerFinish);
    list.addEventListener("lostpointercapture", pointerFinish);
  });
  heading.addEventListener("touchstart", event => {
    if (event.target.closest("button") || threadDrag || event.touches.length !== 1) return;
    start(event.touches[0], true);
    // Keep native scrolling until a stationary press activates reordering.
    holdTimer = setTimeout(() => {
      threadDrag.active = true;
      lift();
    }, 400);
    document.addEventListener("touchmove", touchMove, { passive: false });
    document.addEventListener("touchend", touchFinish, { passive: false });
    document.addEventListener("touchcancel", touchFinish, { passive: false });
  }, { passive: true });
  heading.addEventListener("contextmenu", event => { if (threadDrag?.touch) event.preventDefault(); });
}
// Disconnecting a thread keeps unsent text available in this page.
const stoppedPromptDrafts = new Map();
function threadStatus(host, row, activity = row.live) {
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

function contextUsageText({ stats, partialAssistant }) {
  const context = stats?.contextUsage;
  if (!context) return "";
  // Current response usage includes cached input. Fall back to the last
  // thread estimate until the provider reports input for this response.
  const usage = partialAssistant?.message.usage;
  const input = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
  const tokens = input > 0 ? input + (usage.output ?? 0) : context.tokens;
  const limit = tokenCount.format(context.contextWindow);
  if (tokens == null) return `Context ? / ${limit}`;
  return `Context ${tokenCount.format(tokens)} / ${limit} (${Math.round(100 * tokens / context.contextWindow)}%)`;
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
function receiptProblem(receipt) {
  // These messages already say what to check.
  if (receipt.error?.code === "delivery_uncertain") return receipt.error.message;
  return `${receipt.error?.message || receipt.status}. Command: ${receipt.id}. Inspect before resubmitting.`;
}
function receiptResult(receipt) {
  if (receipt.status === "failed" || receipt.status === "uncertain") {
    throw Object.assign(new Error(receiptProblem(receipt)), { code: receipt.error?.code });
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
  return receipt.result.threadId;
}
function sameOwner(host, value) {
  return value?.hostId === host.hello.hostId && value?.serviceEpoch === host.hello.serviceEpoch;
}
function setSummaries(host, value) {
  if (!sameOwner(host, value) || !Array.isArray(value.threads)) {
    host.recovery.blocked = true;
    host.client.recoveryBlocked = true;
    host.client.close("Host identity changed. Review its registration and refresh hosts explicitly.", "host_identity_changed");
    return false;
  }
  host.threads = value.threads;
  host.hello.capabilities = host.hello.capabilities.filter(c => c !== "projects.hub");
  if (Array.isArray(value.projects)) host.hello.capabilities.push("projects.hub");
  if (host.key === "local" && value.registryGeneration !== host.generation) {
    host.generation = value.registryGeneration;
    void checkNetwork();
  }
  host.projects = supports(host, "projects.hub") ? projectRows(value.projects) : undefined;
  cacheSummaries(host);
  for (const threadView of threadViews.values()) {
    if (threadView.identity === host.hello.hostId && (!threadView.host.connected || !hosts.includes(threadView.host))) threadView.rebind(host);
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
      const hello = await next.connect(host.stream, host.hostId);
      if (!current()) { next.close(undefined, "host_setup_failed"); return; }
      // Remember the serving identity returned by the service.
      host.hostId = hello.hostId;
      host.hello = hello;
      const summaries = await next.request("threads.subscribe");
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
      // Attach this host's threads as soon as it is back.
      scheduleRecovery(false, host.connected ? 100 : 1000);
    }
  })();
  return host.connectPromise;
}
const servingHost = () => hosts.find(host => host.key === "local" && hostOnline(host));
let checkingNetwork = false;
async function checkNetwork() {
  const service = servingHost();
  if (!service || connecting || checkingNetwork || !canRecover()) return;
  checkingNetwork = true;
  try {
    const fresh = await service.client.request("hub.status");
    if (service !== servingHost()) return;
    const prior = networkStatus;
    networkStatus = fresh;
    if (fresh.revision !== prior?.revision || fresh.hub !== prior?.hub || fresh.active !== prior?.active) await connectAll();
  } catch { /* Recovery reconnects the serving host independently. */ }
  finally { checkingNetwork = false; }
}
setupHosts({ local: servingHost, refresh: connectAll, online: canRecover,
  getProjects: () => projectHubs()[0]?.projects ?? [],
  storage(id, projectId) {
    const host = hosts.find(host => host.hostId === id && hostOnline(host));
    return host?.client.request("project.storage", { projectId, serviceEpoch: host.hello.serviceEpoch }, 130000);
  },
});
setInterval(checkNetwork, 3000);

async function connectAll() {
  if (connecting) return;
  connecting = true;
  $("connect").disabled = true;
  try {
    const response = await browserFetch("/v1/hosts");
    if (!response.ok) throw new Error(`Could not read registered hosts (${response.status}).`);
    const registry = await response.json();
    if (!Array.isArray(registry.hosts)) throw new Error("Invalid host registry.");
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
      return { ...target, threads: [], connected: false, connecting: false, recovery: recoveryState() };
    });
    for (const host of previous) {
      if (!hosts.includes(host) || host.enabled === false) {
        host.attempt = (host.attempt || 0) + 1;
        host.connecting = false;
        host.connected = false;
        host.recovery.blocked = true;
        host.client?.close("Host registration removed, disabled or changed.", "host_registration_changed");
        for (const threadView of threadViews.values()) if (threadView.host === host) threadView.disconnect();
      }
    }
    for (const [id, saved] of cachedHosts) {
      if (!hosts.some(host => host.hostId ? host.hostId === id : host.key === saved.key)) cachedHosts.delete(id);
    }
    renderOverview();
    await Promise.allSettled(hosts.map(async host => {
      if (!registered(host)) return;
      if (host.connected) {
        const connection = host.client;
        const value = await connection.request("threads.subscribe");
        if (registered(host) && host.client === connection && !connection.closed) setSummaries(host, value);
      } else await connectHost(host);
    }));
    const service = servingHost();
    if (service) networkStatus = await service.client.request("hub.status");
  } finally { connecting = false; $("connect").disabled = false; renderOverview(); route(); }
}
function restartMessage(receipt) {
  if (!receipt) return "No saved server restart outcome.";
  return `Server restart ${receipt.status} (${receipt.id}).${receipt.error ? " " + receipt.error.message : ""}${receipt.result ? " Build: " + receipt.result.buildId : ""}`;
}
async function lastRestart(host) {
  host.restartMessage = restartMessage(await host.client.request("service.restart.status"));
  renderOverview();
}
async function updateHosts() {
  if (updating || connecting || hosts.some(host => host.restarting)) return;
  updating = true;
  const status = $("update-status");
  const peers = [];
  let currentHost;
  renderOverview();
  try {
    status.textContent = "Checking enabled hosts...";
    await connectAll();
    const enabled = hosts.filter(registered);
    if (!enabled.length) throw new Error("No enabled hosts.");
    // Stable hosts follow the latest release and dev hosts their checkout's upstream.
    const revisions = new Map();
    for (const host of enabled) {
      currentHost = host;
      status.textContent = `Checking ${host.alias}...`;
      if (!hostOnline(host)) throw new Error(host.error || "Reconnect before updating.");
      // A preview is single-use and tied to its socket, even if the user cancels.
      const client = new ServiceClient(() => {}, connectionDiagnostics(host, "host"));
      const peer = { host, client };
      peers.push(peer);
      const hello = await client.connect(host.stream, host.hostId);
      if (!hello.capabilities.includes("service.install") || !hello.capabilities.includes("service.restart")) {
        throw new Error("Update and restart this server manually to enable web updates.");
      }
      const { hostId, serviceEpoch } = hello;
      peer.install = action => client.request("service.install", { hostId, serviceEpoch, action, confirmed: action === "install" }, 600000);
      const preview = await peer.install("check");
      if (!/^[a-f0-9]{40}$/.test(preview.commit) || (preview.tag !== "" && !/^v\d+(\.\d+)+$/.test(preview.tag))) {
        throw new Error("Invalid update target.");
      }
      const kind = preview.tag ? "stable" : "dev";
      if ((revisions.get(kind) ?? preview.commit) !== preview.commit) throw new Error("Hosts resolved different revisions. Check their upstreams.");
      revisions.set(kind, preview.commit);
      peer.version = preview.tag || preview.commit.slice(0, 10);
      peer.current = preview.upToDate === true;
    }
    if (new Set(enabled.map(host => host.hostId)).size !== enabled.length) throw new Error("Duplicate server in Hosts.");
    // Restart the web server last: it carries all the other hosts' connections.
    const targets = peers.filter(peer => !peer.current).sort((a, b) => Number(a.host.key === "local") - Number(b.host.key === "local"));
    if (!targets.length) { status.textContent = "All enabled hosts are up to date."; return; }
    if (!confirm(`Update and restart ${targets.map(peer => `${peer.host.alias} to ${peer.version}`).join(", ")}?\nIdle threads will be saved and reopened. Active work won't be interrupted.`)) {
      status.textContent = "Update cancelled.";
      return;
    }
    for (const peer of targets) {
      currentHost = peer.host;
      status.textContent = `Installing ${peer.version} on ${peer.host.alias}...`;
      peer.buildId = (await peer.install("install")).buildId;
      if (!peer.buildId || typeof peer.buildId !== "string") throw new Error("Missing installed build ID.");
    }
    status.textContent = "Checking restart readiness...";
    for (const peer of peers) {
      currentHost = peer.host;
      if (peer.current) await peer.client.request("health");
      else if ((await peer.install("ready")).buildId !== peer.buildId) throw new Error("Selected build changed.");
    }
    for (const { host, client, buildId } of targets) {
      currentHost = host;
      status.textContent = `Restarting ${host.alias}...`;
      if (!hostOnline(host) || !sameOwner(host, client.hello)) throw new Error("Host changed before restart. Check again.");
      await restartHost(host, false, buildId);
    }
    status.textContent = `Updated ${targets.map(peer => peer.host.alias).join(", ")}. Save any drafts before reloading the page.`;
    notice(status.textContent);
  } catch (error) {
    status.textContent = `${currentHost ? currentHost.alias + ": " : ""}${error.message}`;
  } finally {
    for (const peer of peers) peer.client.close();
    updating = false;
    renderOverview();
  }
}
async function restartHost(host, force = false, expectedBuild) {
  if (host.restarting || !host.connected) throw new Error("Host unavailable for restart.");
  const connection = host.client, hello = host.hello;
  if (!expectedBuild && !confirm(`${force ? "Force restart" : "Restart"} server on ${host.alias}?\n${force ? "Interrupts owned work." : "Active work refuses."} Threads that were open come back idle. Installation and frontend restart are separate.`)) return;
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
        if (expectedBuild) throw new Error(host.restartMessage);
        forceOffered = !force && receipt.error?.code === "thread_busy" && host.hello.serviceEpoch === hello.serviceEpoch;
        return;
      }
      if (receipt.status === "completed" && receipt.result?.serviceEpoch === host.hello.serviceEpoch
        && receipt.result.buildId === host.hello.buildId) {
        if (expectedBuild && (receipt.result.buildId !== expectedBuild || host.hello.serviceEpoch === hello.serviceEpoch)) {
          throw new Error("Running server does not match the installed build.");
        }
        host.restartMessage += " Threads that were open come back idle.";
        if (expectedBuild) return;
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
    if (forceOffered && confirm(`${host.alias}: ${host.restartMessage}\nForce restart and interrupt owned work? History/workspaces are kept. Threads that were open come back idle.`)) {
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
    // Keep an unavailable host selected: starting there is refused, never redirected to another one.
    if (id === "create-host" || choices.some(option => option.value === nextValue)) select.value = nextValue;
  }
}
const matchesThread = (host, row, query, project = "") => `${sessionName(row)} ${row.cwd} ${host.alias} ${project}`.toLowerCase().includes(query);
const projectLabel = id => { const project = findProject(id); return project ? projectName(project) : "No project"; };
// Malformed projects have no color; threads without a project are gray.
function setProjectColor(element, id) {
  const project = findProject(id), color = project ? project.color : "var(--no-project)";
  if (!project || hexColor(color)) element.style.setProperty("--project-color", color); else element.style.removeProperty("--project-color");
}
// Threads can move to and start in active projects. The selected and the current one stay listed when they
// become unusable, so a select never falls back to another project.
function fillProjectOptions(select, value, current) {
  const usable = (projectHubs()[0]?.projects ?? []).filter(project => !project.archived && !project.error);
  const choices = [new Option("No project", noProject), ...usable.map(project => new Option(projectName(project), project.id))];
  for (const id of new Set([value, current].filter(Boolean))) {
    if (usable.some(project => project.id === id)) continue;
    const project = findProject(id);
    choices.push(new Option(project ? `${projectName(project)} (${project.error ? "invalid" : "archived"})` : "Unknown project", id));
  }
  if (select.length !== choices.length || choices.some((option, index) => option.value !== select.options[index].value || option.text !== select.options[index].text)) {
    select.replaceChildren(...choices);
  }
  select.value = choices.some(option => option.value === (value ?? noProject)) ? value ?? noProject : noProject;
}
function overviewSections() {
  const hubProjects = projectHubs()[0]?.projects ?? [];
  const known = new Map(hubProjects.map(project => [project.id, project]));
  const byProject = new Map([...ordered(projectLayout.projects, known.keys()).filter(id => known.has(id)), noProject].map(id => [id, []]));
  for (const host of overviewHosts()) {
    for (const row of overviewRows(host)) {
      if (row.continuedBy || row.parentThreadId || row.archived || row.role === "coordinator" || !(row.live || row.pinned)) continue;
      (byProject.get(row.projectId) || byProject.get(noProject)).push({ host, row, key: keyOf(host, row) });
    }
  }
  return [...byProject].map(([id, entries]) => {
    // Keep first-time rows stable even when the host sorts summaries by activity.
    entries.sort((a, b) => (a.row.createdAt ?? "").localeCompare(b.row.createdAt ?? "") || a.key.localeCompare(b.key));
    const byKey = new Map(entries.map(entry => [entry.key, entry]));
    // Pinned threads are listed first. `keys` ignores pins, so unpinning returns a thread to its place.
    const keys = threadOrderFor(id, byKey.keys()).filter(key => byKey.has(key)), sorted = keys.map(key => byKey.get(key));
    return { id, project: known.get(id), keys, entries: [...sorted.filter(({ row }) => row.pinned), ...sorted.filter(({ row }) => !row.pinned)] };
  }).filter(({ project, entries }) => !project?.archived || entries.some(({ host, row }) => hostOnline(host) && row.live));
}
function renderHubStatus() {
  const [hub] = projectHubs();
  // A first connection attempt in progress is not reported as offline.
  const starting = hub && navigator.onLine !== false && hub.host.connecting && !hub.host.recovery.attempt;
  const offline = Boolean(hub && !hub.online && !starting);
  const message = offline ? `The hub ${hub.host.alias} is offline. Its last known projects are shown; they can't be opened or changed.` : "";
  if ($("hub-status").textContent !== message) $("hub-status").textContent = message;
  return { hub, offline };
}
const waitsFor = (project, start) => project.archived ? "until the project is unarchived" : `for ${start.hostAlias}`;
// Rows below a project that are not threads: problems, and thread starts no host has accepted.
function renderProjectNotes(project, starts, hub) {
  const problems = projectProblems(project), nodes = [];
  if (problems.length) {
    const node = text("details", "", "project-note"), summary = text("summary", "");
    node.dataset.kind = "problem";
    node.open = expandedProblems.has(project.id);
    node.addEventListener("toggle", () => { if (node.open) expandedProblems.add(project.id); else expandedProblems.delete(project.id); });
    summary.append(text("span", `⚠ ${problems[0]}`), ...(problems.length > 1 ? [text("span", `+${problems.length - 1}`)] : []));
    summary.dataset.focus = `problems:${project.id}`;
    node.append(summary, ...problems.slice(1).map(problem => text("p", problem)));
    nodes.push(node);
  }
  for (const start of starts) {
    const node = text("div", "", "project-note"), label = text("div", "");
    node.dataset.kind = start.error ? "failed" : "waiting";
    label.append(text("span", start.name),
      text("span", start.error ? `Failed on ${start.hostAlias}: ${start.error}` : `Waiting ${waitsFor(project, start)}`, `project-note-state${start.error ? "" : " muted"}`));
    const cancel = button(start.error ? "Dismiss" : "Cancel", () => listAction(async () => {
      if (!start.error && !confirm(`Cancel "${start.name}", which is waiting ${waitsFor(project, start)}?`)) return;
      await hubRequest("project.thread.cancel", { projectId: project.id, threadId: start.threadId }, hub.hostId);
    }), !hub?.online, "button");
    cancel.setAttribute("aria-label", `${start.error ? "Dismiss failed start" : "Cancel start"} ${start.name}`);
    cancel.dataset.focus = `start:${start.threadId}`;
    node.append(label, cancel);
    nodes.push(node);
  }
  return nodes;
}
function renderArchivedProjects(query, hub) {
  const archived = (hub?.projects ?? []).filter(project => project.archived
    && projectName(project).toLowerCase().includes(query));
  if (!archived.length) return [];
  const node = text("details", "", "archived-projects"), summary = text("summary", `Archived projects (${archived.length})`);
  node.open = showArchived;
  node.addEventListener("toggle", () => { showArchived = node.open; });
  summary.dataset.focus = "archived";
  node.append(summary, ...archived.map(project => {
    const row = text("div", "", "project-note");
    setProjectColor(row, project.id);
    const unarchive = button("Unarchive", () => listAction(() => projects.change(project.id, { action: "archive", archived: false }, hub.hostId)), !hub.online);
    unarchive.setAttribute("aria-label", `Unarchive ${projectName(project)}`);
    unarchive.dataset.focus = `unarchive:${project.id}`;
    row.append(text("span", projectName(project)), unarchive);
    return row;
  }));
  return [node];
}
function renderOverview() {
  const visible = uniqueHosts();
  const connected = visible.filter(hostOnline).length;
  renderHostOptions();
  if ($("create-dialog").open) {
    const selection = $("create-project").value;
    fillProjectOptions($("create-project"), selection, selection);
    renderCreateProject();
  }
  $("connection-state").textContent = `${connected}/${visible.length} connected`;
  $("connection-state").className = connected ? "connected" : "";
  $("connect").textContent = hosts.length ? "Refresh hosts" : "Connect";
  $("connect").disabled = connecting || updating;
  $("update-hosts").disabled = updating || connecting || !connected || hosts.some(host => host.restarting);
  $("new-thread").disabled = !connected;
  const { hub, offline } = renderHubStatus();
  $("new-project").disabled = !hub?.online;
  renderThreadActions();
  $("hosts").replaceChildren(...visible.map(host => {
    const node = text("div", "", "host-state");
    const state = host.enabled === false ? "Disabled" : navigator.onLine === false ? "Offline"
      : host.connected ? "Connected" : host.connecting ? "Connecting" : host.recovery.blocked ? "Needs review" : "Reconnecting";
    const heading = text("div", "", "host-heading");
    const status = text("span", state, "status");
    status.dataset.state = state;
    const isHub = host.hostId === networkStatus?.hub;
    heading.append(isHub ? text("strong", host.alias + " [Hub]", "host-name host-hub") : text("span", host.alias, "host-name"), status);
    node.append(heading);
    const actions = text("div", "", "host-actions");
    if (!host.connected && !host.connecting && host.enabled !== false) actions.append(button("Reconnect", () => perform(() => connectHost(host)), navigator.onLine === false, "button quiet"));
    if (host.hello?.capabilities.includes("service.restart")) {
      actions.append(button(host.restarting ? "Restarting..." : "Restart server", () => perform(() => restartHost(host)), updating || !host.connected || host.restarting || navigator.onLine === false, "button quiet"));
      actions.append(button("Last restart", () => perform(() => lastRestart(host)), !host.connected || navigator.onLine === false, "button quiet"));
    }
    if (actions.childElementCount) node.append(actions);
    if (host.restartMessage) node.append(text("p", host.restartMessage, "host-message"));
    if (host.error) node.append(text("p", host.error, "host-error"));
    return node;
  }));
  if (threadDrag) return;
  const focus = document.activeElement, entry = focus.closest("#thread-list .thread-entry");
  const rowControl = ["thread-row", "thread-stop", "thread-menu"].find(name => focus.classList.contains(name));
  const focusKey = focus.closest("#thread-list [data-focus]")?.dataset.focus;
  const query = $("search").value.toLowerCase(), filter = $("host-filter").value;
  const filterHost = filter && lastKnown(hosts.find(host => host.key === filter) || {})?.hostId;
  const matches = (...values) => values.join(" ").toLowerCase().includes(query);
  let count = 0;
  const sections = overviewSections().map((section, index) => {
    const { id, project, entries } = section, name = project ? projectName(project) : "No project";
    const matching = entries.filter(({ host, row, key }) => (!filter || host.key === filter)
      && matchesThread(host, row, query, name) && !pendingStops.get(key)?.message);
    const starts = (project?.starts || []).filter(start => (!filter || start.hostId === filterHost) && matches(start.name, start.hostAlias, name));
    if (!matching.length && !starts.length && !matches(name)) return null;
    count += matching.length;
    return renderSection(section, index, matching, starts, hub, offline);
  }).filter(Boolean);
  $("thread-list").replaceChildren(...sections);
  if (!count) $("thread-list").append(text("p", "No matching live or pinned threads. Start a thread or open History to resume one.", "empty"));
  $("thread-list").append(...renderArchivedProjects(query, hub));
  if (entry && rowControl) findThreadEntry(entry.dataset.key)?.querySelector(`.${rowControl}`).focus({ preventScroll: true });
  if (focusKey) findProjectControl(focusKey)?.focus({ preventScroll: true });
}
// A project's name opens its coordinator; the arrow beside it collapses the section.
function renderSection({ id, project, keys }, index, matching, starts, hub, offline) {
  const name = project ? projectName(project) : "No project";
  const node = text("section", "", "project-section"), header = text("header", "", "project-heading"), body = text("div", "");
  node.setAttribute("aria-label", name);
  setProjectColor(node, id);
  body.id = `project-body-${index}`;
  body.hidden = projectLayout.collapsed.has(id);
  const toggle = button("", () => {
    if (body.hidden) projectLayout.collapsed.delete(id); else projectLayout.collapsed.add(id);
    saveProjectLayout();
    renderOverview();
  }, false, "project-toggle");
  toggle.dataset.focus = `toggle:${id}`;
  toggle.setAttribute("aria-controls", body.id);
  toggle.setAttribute("aria-expanded", String(!body.hidden));
  const arrow = text("span", body.hidden ? "▸" : "▾", "project-chevron");
  arrow.setAttribute("aria-hidden", "true");
  toggle.append(arrow);
  const label = [text("span", name, "project-name"), text("span", String(matching.length), "project-count")];
  header.append(toggle);
  if (project) {
    toggle.setAttribute("aria-label", `Threads of ${name}`);
    const open = button("", () => perform(() => openProject(id, hub.hostId)), false, "project-open");
    open.dataset.focus = `open:${id}`;
    const hidden = projectProblems(project).length + starts.length;
    if (body.hidden && hidden) label.push(text("span", `⚠ ${hidden}`, "project-warning"));
    const status = text("span", "", "status"), coordinator = coordinatorRow(project, hub);
    if (openingProject === id) setStatus(status, "Opening…");
    else if (offline) setStatus(status, "Offline");
    else if (project.archived) setStatus(status, "Archived");
    else if (coordinator?.live) setStatus(status, threadStatus(hub.host, coordinator), coordinator.live);
    if (status.textContent) label.push(status);
    open.setAttribute("aria-label", [`Open project ${name}`, `${matching.length} ${matching.length === 1 ? "thread" : "threads"}`,
      body.hidden && hidden ? `${hidden} not started or with problems` : "", status.textContent && `coordinator: ${status.textContent}`].filter(Boolean).join(", "));
    open.append(...label);
    header.append(open);
  } else {
    toggle.classList.add("wide");
    toggle.append(...label);
  }
  const menu = button("", () => showProjectActions(id), false, "button icon-button project-menu");
  menu.dataset.focus = `menu:${id}`;
  menu.append($("menu-icon").content.cloneNode(true));
  menu.setAttribute("aria-label", `Actions for ${name}`);
  menu.setAttribute("aria-haspopup", "dialog");
  menu.setAttribute("aria-controls", "project-actions-dialog");
  header.append(menu);
  if (!body.hidden) {
    const threads = text("div", "", "project-threads");
    if (project) {
      const notes = text("div", "", "project-notes");
      notes.append(...renderProjectNotes(project, starts, hub));
      body.append(notes);
    }
    threads.append(...matching.map(entry => renderThreadEntry(entry, id, keys)));
    body.append(threads);
  }
  node.append(header, body);
  return node;
}
const findProjectControl = key => [...$("thread-list").querySelectorAll("[data-focus]")].find(node => node.dataset.focus === key);
const coordinatorRow = (project, hub = projectHubs()[0]) => hub?.online && project.coordinatorThreadId
  ? hub.host.threads.find(row => row.id === project.coordinatorThreadId) : undefined;
// Late replies must not open anything once the user went somewhere else.
let navigations = 0;
function stillHere() {
  const mine = ++navigations;
  return () => navigations === mine && !document.querySelector("dialog[open]");
}
// Opening a project opens its coordinator, which the hub creates or resumes first.
async function openProject(id, hubId) {
  const [hub] = projectHubs(), project = findProject(id), changed = hubChanged(hubId);
  if (changed) throw new Error(changed);
  if (!project) throw new Error("The hub does not know this project.");
  if (project.error) throw new Error(`Project ${projectName(project)} can't be opened: ${project.error}`);
  if (project.archived) throw new Error(`Project ${projectName(project)} is archived; unarchive it first.`);
  const wanted = stillHere(), wasLive = Boolean(coordinatorRow(project)?.live);
  openingProject = id;
  renderOverview();
  try {
    const { threadId } = await hubRequest("project.coordinator", { projectId: id }, hubId, 120000);
    const { host, hostId } = hub, connection = host.client;
    // The hub's summaries can still show the coordinator as absent or stopped.
    for (let attempt = 0; ; attempt++) {
      const summaries = await connection.request("threads.subscribe");
      if (host.client !== connection || !setSummaries(host, summaries)) throw new Error("Host connection changed.");
      if (host.threads.some(row => row.id === threadId && row.live)) break;
      if (attempt === 10) throw new Error(`The coordinator of ${projectName(project)} stopped again. Open the project once more.`);
      await sleep(300);
    }
    if (!wanted()) return;
    const old = threadViews.get(threadKey(hostId, threadId));
    if (old && !old.connected()) await old.reconnect();
    if (!wanted()) return;
    navigate(threadRoute(host, { id: threadId }));
    const threadView = threadViews.get(threadKey(hostId, threadId));
    if (wasLive || !threadView) return;
    // Like a new thread: this tap started it, so it can be written to at once.
    await threadView.reconnect();
    if (threadView.connected()) await threadView.acquireInitialControl();
  } catch (error) {
    if (wanted()) throw error;
    toast(`Project ${projectName(project)}: ${error.message}`);
  } finally {
    if (openingProject === id) openingProject = null;
    renderOverview();
  }
}
function updateBookmark(icon, pinned) {
  icon.dataset.pinned = String(Boolean(pinned));
  icon.querySelector("title").textContent = pinned ? "Pinned" : "Unpinned";
}
function threadBookmark(pinned) {
  const icon = $("bookmark-icon").content.firstElementChild.cloneNode(true);
  updateBookmark(icon, pinned);
  return icon;
}
function threadBell(enabled) {
  const icon = $("bell-icon").content.firstElementChild.cloneNode(true);
  icon.dataset.enabled = String(enabled);
  icon.querySelector("title").textContent = enabled ? "Notifications on" : "Notifications off";
  return icon;
}
function updateProjectLabel(label, row) {
  label.textContent = projectLabel(row.projectId);
  label.disabled = !findProject(row.projectId) || row.role === "coordinator";
  label.title = label.disabled ? "" : "Open project coordinator";
  label.dataset.hub = projectHubs()[0]?.hostId ?? "";
  setProjectColor(label, row.projectId);
}
const repositoryName = (repo, parts = 1) => repo.replace(/\/+$/, "").replace(/\.git$/, "").replaceAll(":", "/").split("/").filter(Boolean).slice(-parts).join("/");
// The path of a directory that ubipi chose for a project thread says nothing, so name the project and repository instead.
function placeName(row) {
  const project = findProject(row.projectId), { repo } = row.place, name = project ? projectName(project) : "project";
  if (!row.projectId) return repo ? repositoryName(repo) : "project workspace";
  if (!repo) return name;
  const ambiguous = (project?.repos || []).some(other => other !== repo && repositoryName(other) === repositoryName(repo));
  return `${name}/${repositoryName(repo, ambiguous ? 2 : 1)}`;
}
function threadLocation(host, row, directory) {
  return [host.alias, row?.place ? placeName(row) : directory].filter(Boolean).join(" · ");
}
function threadMetadata(row, location) {
  const meta = text("div", "", "thread-meta");
  meta.append(threadBookmark(row.pinned), text("span", row.managed && !row.check ? `Managed · ${location}` : location, "row-directory"));
  return meta;
}
const branchLabels = row => (row.branches || []).map(({ repo, ref, merged, deleted }) =>
  `${repositoryName(repo)}:${ref.replace(/^refs\/heads\//, "")}${deleted ? " (merged, deleted)" : merged ? " (merged)" : ""}`);
// Checks this thread asked for that no host has accepted yet.
const waitingChecks = row => (projectHubs()[0]?.projects ?? []).flatMap(project => (project.starts || [])
  .filter(start => start.check && !start.error && start.requestedBy === row.id).map(start => ({ project, start })));
function renderThreadEntry({ host, row, key }, projectId, keys) {
  const online = hostOnline(host);
  const link = text("a", "", "thread-row");
  if (online) link.href = `${threadRoute(host, row)}${threadViews.get(key)?.historyOpen() ? "/history" : ""}`;
  else { link.tabIndex = 0; link.setAttribute("role", "link"); link.setAttribute("aria-disabled", "true"); }
  link.dataset.key = key;
  link.draggable = false;
  link.addEventListener("click", event => {
    event.preventDefault();
    if (!hostOnline(host)) { notice(`Reconnect ${host.alias} before opening this thread.`); return; }
    if (row.live) navigate(link.hash); else void perform(() => openHistoryThread(host, row));
  });
  const heading = text("div", "", "row-heading");
  const status = text("span", "", "status");
  setStatus(status, online ? threadStatus(host, row) : "Offline", row.live);
  heading.append(text("span", sessionName(row), "row-title"), status);
  // Bookmark beside the title, notification bell beneath it beside the directory.
  const hostId = host.hostId || cachedHost(host)?.hostId;
  link.append(threadBookmark(row.pinned), heading, threadBell(notifications.enabledFor({ hostId, threadId: row.id })),
    text("span", threadLocation(host, row, row.live?.project || row.cwd), "row-directory"));
  const branches = branchLabels(row);
  const extra = [waitingChecks(row).length ? "check waiting" : "",
    branches.length ? `${branches.length === 1 ? "branch" : `${branches.length} branches`}: ${branches.join(", ")}` : ""].filter(Boolean).join(" · ");
  if (extra) link.append(text("span", extra, "thread-extra"));
  const entry = text("div", "", "thread-entry");
  entry.dataset.key = key;
  entry.dataset.pinned = String(Boolean(row.pinned));
  const headingRow = text("div", "", "thread-entry-heading");
  const canStop = canRequestThreadStop(host, row);
  bindThreadReorder(link, key, sessionName(row), projectId, keys, canStop);
  const actions = button("", () => showThreadActions(host, row), false, "button icon-button thread-menu");
  actions.append($("menu-icon").content.cloneNode(true));
  actions.setAttribute("aria-label", `Actions for ${sessionName(row)}`);
  actions.setAttribute("aria-haspopup", "dialog");
  actions.setAttribute("aria-controls", "thread-actions-dialog");
  headingRow.append(link, actions);
  const swipe = text("div", "", "thread-swipe");
  const stop = button("Stop", () => queueThreadStop(host, row), !canStop, "thread-stop");
  stop.setAttribute("aria-label", `Stop ${sessionName(row)}; history is kept`);
  swipe.append(stop, headingRow);
  entry.append(swipe);
  bindThreadDrag(headingRow, key, projectId, keys, stop, () => queueThreadStop(host, row));
  const runs = online ? teamMembers(host, row.id) : [];
  if (!runs.length) return entry;
  const details = text("details", "", "subagent-runs");
  details.open = expandedSubagents.has(key);
  details.addEventListener("toggle", () => {
    if (details.open) expandedSubagents.add(key); else expandedSubagents.delete(key);
  });
  details.append(text("summary", runs.length + (runs.length === 1 ? " subagent" : " subagents")));
  for (const run of runs) {
    const link = text("a", subagentLabel(run) + " · " + (run.execution || run.status), "team-link");
    link.href = threadRoute(host, { id: run.runId });
    details.append(link);
  }
  const board = text("a", "Team board", "team-link");
  board.href = threadRoute(host, row) + "/team";
  details.append(board);
  entry.append(details);
  return entry;
}
async function openHistoryThread(host, row) {
  if (!hostOnline(host)) throw new Error(`Reconnect ${host.alias} before opening this thread.`);
  if (host.busy) return;
  row = host.threads.find(item => item.id === row.id);
  if (!row || row.archived) throw new Error("Thread unavailable.");
  host.busy = true;
  if ($("history-dialog").open) renderHistory();
  try {
    if (!row.live) {
      if (!confirm(`Resume "${sessionName(row)}" on ${host.alias}?`)) return;
      const connection = host.client;
      await hostCommand(host, "host.resume", { threadId: row.id });
      const summaries = await connection.request("threads.subscribe");
      if (!hostOnline(host) || host.client !== connection || !setSummaries(host, summaries)) throw new Error("Host connection changed.");
    }
    $("history-dialog").close();
    const old = threadViews.get(threadKey(host.hostId, row.id));
    if (old && !old.connected()) await old.reconnect();
    navigate(threadRoute(host, row));
  } finally {
    host.busy = false;
    if ($("history-dialog").open) renderHistory();
  }
}
function renderHistory() {
  const query = $("history-search").value.toLowerCase(), filter = $("history-host").value;
  const sources = filter ? hosts.filter(host => host.key === filter) : uniqueHosts();
  const entries = sources.flatMap(host => host.threads.filter(row => !row.parentThreadId && row.role !== "coordinator" && matchesThread(host, row, query, row.projectId && projectLabel(row.projectId))).map(row => ({ host, row })));
  $("history-list").replaceChildren(...entries.map(({ host, row }) => {
    const node = text("div", "", "history-row");
    const description = text("div", "", "history-description");
    const location = [findProject(row.projectId) ? projectLabel(row.projectId) : "", threadLocation(host, row, row.cwd), threadStatus(host, row), row.archived ? "archived" : ""].filter(Boolean).join(" · ");
    description.append(text("div", sessionName(row)), threadMetadata(row, location));
    const open = button(row.live ? "Open" : "Resume", () => perform(() => openHistoryThread(host, row)),
      !hostOnline(host) || host.busy || Boolean(row.archived));
    node.append(description, open);
    return node;
  }));
  if (!$("history-list").children.length) $("history-list").append(text("p", "No matching history on the connected hosts.", "empty"));
}
function showHistory() {
  renderHostOptions(); renderHistory();
  $("history-dialog").showModal();
}
async function organizeHost(host, change) {
  if (!hostOnline(host)) throw new Error("Host offline. Reconnect before changing threads.");
  if (!host.hello.capabilities.includes("host.organize")) throw new Error("Thread organization is not supported.");
  await host.client.request("host.organize", { serviceEpoch: host.hello.serviceEpoch, ...change });
}
function moveProject(id, delta) {
  const target = neighboringProject(id, delta);
  if (!target) return;
  projectLayout.projects = moveItem(ordered(projectLayout.projects, (projectHubs()[0]?.projects ?? []).map(project => project.id)), id, target, delta > 0);
  saveProjectLayout();
  renderOverview();
}
function neighboringProject(id, delta) {
  const ids = overviewSections().map(section => section.id).filter(Boolean);
  return ids[ids.indexOf(id) + delta];
}
function showProjectActions(id) {
  const [hub] = projectHubs(), project = findProject(id);
  if (id && !project) return;
  projectActionsTarget = id;
  const dialog = $("project-actions-dialog"), name = project ? projectName(project) : "No project";
  const online = hub?.online === true, editable = online && !project?.error;
  const action = (label, run, disabled = false) => button(label, () => {
    dialog.close();
    void perform(run);
  }, disabled);
  const choices = [];
  if (project) {
    choices.push(action("Open coordinator", () => openProject(id, hub.hostId), !editable || project.archived),
      action("New thread", () => showCreate({ projectId: id }), Boolean(project.error || project.archived) || !uniqueHosts().some(hostOnline)),
      action("Edit instructions", () => projects.showEditor(project, "instructions", hub.hostId), !editable || project.archived),
      action("Project settings", () => projects.showEditor(project, "settings", hub.hostId), !editable || project.archived),
      action("Move up", () => moveProject(id, -1), !neighboringProject(id, -1)),
      action("Move down", () => moveProject(id, 1), !neighboringProject(id, 1)),
      action(project.archived ? "Unarchive project" : "Archive project", () => listAction(async () => {
        if (!project.archived && !confirm(`Archive project ${name}? Its threads keep running and its reports wait. Unarchive it from the end of the list.`)) return;
        await projects.change(id, { action: "archive", archived: !project.archived }, hub.hostId);
      }), !editable));
  } else choices.push(action("New thread here", () => showCreate(), !uniqueHosts().some(hostOnline)));
  $("project-actions-name").textContent = name;
  $("project-actions-status").textContent = !project ? "" : !online ? `The hub ${hub.host.alias} is not connected; projects can't be opened or changed.`
    : project.error ? `Invalid on the hub; repair its files there: ${project.error}`
    : [project.archived ? "archived" : "", ...(project.repos || [])].filter(Boolean).join("\n");
  $("project-actions-buttons").replaceChildren(...choices);
  dialog.showModal();
}
function createHost() { return hosts.find(host => host.key === $("create-host").value); }
function newestThread(rows) {
  let newest;
  for (const row of rows) {
    // Subagents can run in temporary task worktrees, and a coordinator has no checkout.
    if (row.parentThreadId || row.archived || row.role === "coordinator") continue;
    const createdAt = row.createdAt ?? "", previous = newest?.createdAt ?? "";
    if (!newest || createdAt > previous || createdAt === previous && row.id < newest.id) newest = row;
  }
  return newest;
}
function defaultDirectory(rows) {
  // A directory that ubipi made for one thread is not offered to another.
  const own = rows.filter(row => !row.place);
  return (newestThread(own.filter(row => !row.projectId)) ?? newestThread(own))?.cwd ?? "";
}
// The host of the project's newest thread, else the hub.
function defaultHost(projectId) {
  const online = uniqueHosts().filter(hostOnline), project = findProject(projectId);
  if (!project) return online[0];
  const usable = online.filter(host => supports(host, "projects"));
  const newest = newestThread(usable.flatMap(host => host.threads).filter(row => row.projectId === projectId));
  return usable.find(host => newest && host.threads.includes(newest))
    || usable.find(host => host === projectHubs()[0]?.host) || usable[0] || online[0];
}
// `createOpening` tells one opening of the dialog from the next, so a late reply finds only its own.
let createNote = "", createHub, createOpening = 0, submittedOpening;
// The model and thinking level for the new thread; no model means the host's default. `hostKey` is the host
// it was chosen on, `source` the thread it was copied from.
let createChoice = {}, createModelNote = "", createOptions;
const createSettingsSupported = host => Boolean(host) && supports(host, "host.create.settings") && supports(host, "host.options");
const createModelEntry = () => createOptions?.hostKey === createHost()?.key
  ? createOptions.models.find(model => sameModel(model, createChoice.model)) : undefined;
function loadCreateOptions() {
  const host = createHost();
  if (!createSettingsSupported(host) || !hostOnline(host)) return;
  if (createOptions?.client === host.client && !createOptions.error) return createOptions.loaded;
  const load = createOptions = { client: host.client, hostKey: host.key, models: [], loading: true, error: "" };
  load.loaded = (async () => {
    try { load.models = (await host.client.request("host.options", { serviceEpoch: host.hello.serviceEpoch }, 60000)).models; }
    catch (error) { load.error = error.message; }
    load.loading = false;
    if (createOptions !== load) return;
    const { model, thinking, hostKey } = createChoice, entry = createModelEntry();
    if (model && !entry && !load.error && hostKey !== host.key) {
      createChoice = {};
      createModelNote = `${model.id} is not available on ${host.alias}. The thread will use that host's default.`;
    } else if (entry && thinking && !entry.thinkingLevels.includes(thinking)) createChoice.thinking = undefined;
    renderCreateModel();
  })();
  renderCreateModel();
  return load.loaded;
}
function renderCreateModel() {
  const host = createHost(), { model, thinking, source } = createChoice, entry = createModelEntry();
  $("create-model-field").hidden = !createSettingsSupported(host);
  renderModelButton($("create-model"), model, entry?.contextWindow, "Host default");
  $("create-model").disabled = !host || !hostOnline(host);
  const note = createModelNote || (model && source ? `Copied from "${source}"` : "");
  if ($("create-model-note").textContent !== note) $("create-model-note").textContent = note;
  $("create-model-reset").hidden = !model;
  $("create-thinking").hidden = !model;
  $("create-thinking").classList.toggle("loading", !entry);
  renderSteps(createThinking, (entry?.thinkingLevels ?? []).map(level => [level, level]));
  for (const input of createThinking.track.querySelectorAll("input")) input.checked = input.value === thinking;
  syncSteps(createThinking, thinking ?? "Model default");
  createThinking.control.dataset.value = thinking ?? "";
  modelPicker.update("create");
}
const createThinking = { control: $("create-thinking"), name: "create-thinking-level",
  current: $("create-thinking").querySelector(".step-value"), track: $("create-thinking").querySelector(".steps") };
createThinking.track.addEventListener("change", event => { createChoice.thinking = event.target.value; renderCreateModel(); });
$("create-model").addEventListener("click", () => {
  void loadCreateOptions();
  modelPicker.open("create", () => {
    const { models = [], loading = false, error = "" } = createOptions?.hostKey === createHost()?.key ? createOptions : {};
    return { models, loading, error, value: createChoice.model, retry: loadCreateOptions };
  }, model => {
    createChoice = { model, thinking: createChoice.thinking, hostKey: createHost()?.key };
    createModelNote = "";
    if (!createModelEntry()?.thinkingLevels.includes(createChoice.thinking)) createChoice.thinking = undefined;
    renderCreateModel();
  });
});
$("create-model-reset").addEventListener("click", () => {
  createChoice = {};
  renderCreateModel();
  $("create-model").focus();
});
// `copy` is the thread this one is started from. Only a live one reports its model.
function showCreate({ host = null, directory = "", projectId = noProject, copy } = {}) {
  const { id = noProject, problem } = startableProject(projectId);
  // Only a thread started from an existing one goes on without its project.
  if (problem && !host) throw new Error(`${problem}.`);
  createNote = problem ? `${problem}; the thread starts without a project.` : "";
  renderHostOptions();
  host ||= defaultHost(id);
  if (!host || !hostOnline(host)) { notice("Connect to an execution host first."); return; }
  $("create-host").value = host.key;
  fillProjectOptions($("create-project"), id, id);
  createHub = projectHubs()[0]?.hostId;
  createOpening++;
  directoryEdited = false;
  $("create-status").textContent = "";
  $("cwd").value = directory || defaultDirectory(host.threads);
  $("cwd").setCustomValidity("");
  const { model, thinkingLevel } = copy?.live ?? {};
  createChoice = model ? { model, thinking: thinkingLevel, hostKey: host.key, source: sessionName(copy) } : {};
  createModelNote = "";
  createOptions = undefined;
  renderCreateProject();
  $("create-dialog").showModal();
  if (model) void loadCreateOptions();
  refreshDirectories();
}
function renderCreateProject() {
  const host = createHost(), id = $("create-project").value;
  const unsupported = Boolean(id && host && hostOnline(host) && !supports(host, "project.workspace"));
  const problem = id && startableProject(id).problem;
  const status = !host || !hostOnline(host) ? `${host?.alias ?? "The host"} is not connected. Wait for it, or choose another host.`
    : unsupported ? `${host.alias} does not support project workspaces. Update ubipi there, or choose another host.`
    : id ? hubChanged(createHub) || (problem ? `${problem}. Choose another one.` : "") : createNote;
  if ($("create-project-status").textContent !== status) $("create-project-status").textContent = status;
  $("create-title").textContent = id ? "New thread" : "New thread";
  $("create-submit").textContent = id ? "Start thread" : "Create thread";
  $("create-submit").disabled = submittedOpening === createOpening || Boolean(status && status !== createNote);
  // A project thread gets a new directory of its own.
  $("cwd-field").hidden = $("cwd").disabled = Boolean(id);
  renderCreateModel();
}
function refreshCreateDirectory() {
  if (!directoryEdited) $("cwd").value = defaultDirectory(createHost()?.threads ?? []);
  $("cwd").setCustomValidity("");
  renderCreateProject();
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
  if (!$("create-dialog").open || $("cwd-field").hidden) return;
  const host = createHost();
  if (!host || !hostOnline(host)) { directoryStatus("Connect to this host while online for suggestions."); return; }
  const value = $("cwd").value.trim();
  if (!value) {
    // Host summaries are already ordered by most recent thread activity.
    const paths = [...new Set(host.threads.filter(row => !row.place).map(row => row.cwd))].slice(0, 10);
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
  for (const [key, threadView] of threadViews) {
    threadView.setScreen(key === activeKey, activeScreen);
    threadView.syncRow(threadView.host.threads.find(row => row.id === threadView.id));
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
  const match = /^#threads\/([\w-]{1,128})\/([\w-]{1,128})(?:\/(options|history|team))?$/.exec(location.hash);
  const previousKey = activeKey, previousScreen = activeScreen;
  if (!match) {
    // Keep old single-host bookmarks usable, without implicitly resuming history.
    const legacy = /^#threads\/([\w-]{1,128})$/.exec(location.hash);
    const local = hosts.find(host => host.key === "local" && host.connected);
    if (legacy && local) { navigate(threadRoute(local, { id: legacy[1] }), true); return; }
    activeKey = null; activeScreen = "overview";
    renderScreens();
    if (previousKey) {
      navigations++;
      ([...$("thread-list").querySelectorAll("a")].find(link => link.dataset.key === previousKey) || $("overview")).focus({ preventScroll: true });
    }
    return;
  }
  const key = threadKey(match[1], match[2]);
  let threadView = threadViews.get(key);
  if (!threadView) {
    const host = hosts.find(host => host.connected && host.hello.hostId === match[1]);
    const row = host?.threads.find(row => row.id === match[2]);
    if (!host || !row?.live && !row?.parentThreadId) {
      activeKey = null; activeScreen = "overview"; renderScreens();
      if (!connecting) notice(!host ? "This host is unavailable. Reconnect it from Overview."
        : row?.role === "coordinator" ? "This project's coordinator is stopped. Open the project to start it."
        : "This thread is stopped or unavailable. Open History to resume it explicitly.");
      return;
    }
    threadView = createThreadView(host, row);
    threadViews.set(key, threadView);
    $("panels").append(threadView.element);
    void threadView.reconnect();
  }
  activeKey = key;
  activeScreen = match[3] || "conversation";
  if (previousKey !== key) navigations++;
  renderScreens();
  if (previousKey !== key || previousScreen !== activeScreen) threadView.show();
  renderOverview();
}
function detachThreadView(key) {
  const threadView = threadViews.get(key);
  if (!threadView) return;
  if (threadView.draft()) stoppedPromptDrafts.set(key, threadView.draft());
  threadView.dispose();
  threadView.element.remove(); threadViews.delete(key);
  if (activeKey === key) navigate("", true);
  renderScreens(); renderOverview();
}

// The layout viewport stays tall while the software keyboard is open. Do not add
// interactive-widget=resizes-content to the viewport tag: iOS 27.3 supports it, but
// leaves a blank gap above the keyboard (WebKit bugs 332686 and 336534).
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
    const prompt = document.querySelector('.thread-view:not([hidden]) .chat-screen:not([hidden]) [data-id="prompt"]');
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
    // Read geometry only: never include prompt text, thread data or host details.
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
  if (data?.type === "ubipi-notification" && typeof data.path === "string"
    && /^\/#threads\/[\w-]{1,128}\/[\w-]{1,128}$/.test(data.path)) {
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
    navigate(data.path.slice(1));
    scheduleRecovery(true);
  }
});
$("connection-form").addEventListener("submit", event => { event.preventDefault(); perform(connectAll); });
$("update-hosts").addEventListener("click", () => perform(updateHosts));
$("new-thread").addEventListener("click", () => perform(() => showCreate()));
$("new-project").addEventListener("click", () => perform(() => projects.showCreate(projectHubs()[0]?.hostId)));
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
$("project-actions-close").addEventListener("click", () => $("project-actions-dialog").close());
$("project-actions-dialog").addEventListener("close", () => {
  const id = projectActionsTarget;
  projectActionsTarget = null;
  // A chosen action may have opened the next dialog, or left the overview.
  if (!activeKey && !document.querySelector("dialog[open]")) (findProjectControl(`menu:${id}`) || $("overview")).focus({ preventScroll: true });
});
$("thread-actions-close").addEventListener("click", () => $("thread-actions-dialog").close());
$("thread-actions-dialog").addEventListener("close", () => {
  if (!threadActionsTarget) return;
  const { key } = threadActionsTarget;
  threadActionsTarget = null;
  if (!$("create-dialog").open) {
    (findThreadEntry(key)?.querySelector(".thread-menu") || $("overview"))
      .focus({ preventScroll: true });
  }
});
$("thread-actions-create").addEventListener("click", () => {
  if (!threadActionsTarget) return;
  const { host, id } = threadActionsTarget;
  const row = host.threads.find(row => row.id === id);
  if (!row || !hostOnline(host)) return;
  $("thread-actions-dialog").close();
  void perform(() => showCreate({ host, directory: row.place ? "" : row.live?.project || row.cwd, projectId: row.projectId, copy: row }));
});
function threadOrganizationIssue(host, row) {
  return !hostOnline(host) ? "Host offline. Reconnect before changing this thread."
    : !row || row.archived ? "Thread unavailable."
    : row.parentThreadId ? "Subagents follow their parent thread."
    : !host.hello.capabilities.includes("host.organize") ? "This host does not support thread organization." : "";
}
// Why this thread can't move to another project. Hosts without the capability never get the request.
function threadProjectIssue(host, row) {
  return row.role === "coordinator" ? "A project's coordinator can't be moved to another project."
    : row.check ? "A check stays in its project."
    : !supports(host, "projects") ? `${host.alias} does not support projects. Update it first.`
    : !projectHubs().length ? "The hub is unavailable. Check Settings > Hosts." : "";
}
async function organizeThread(host, id, change) {
  if (!hostOnline(host)) throw new Error("Host offline. Reconnect before changing this thread.");
  const row = host.threads.find(row => row.id === id && !row.archived);
  if (!row) throw new Error("Thread unavailable.");
  await change(host, row);
}
// Why the chosen destination can't take the thread. Only the hub itself would refuse it.
function moveProblem(row, projectId, hubId) {
  if (!projectId || projectId === row.projectId) return "";
  const problem = projectProblem(projectId);
  return hubChanged(hubId) || problem && `${problem}. Choose another one.`;
}
async function moveThread(host, row, projectId, hubId) {
  const issue = threadProjectIssue(host, row) || moveProblem(row, projectId, hubId);
  if (issue) throw new Error(issue);
  if ((projectId || null) !== (row.projectId ?? null)) await organizeHost(host, { action: "project", threadId: row.id, projectId: projectId || null });
}
function changeThreadOrganization(change) {
  if (!threadActionsTarget) return;
  const { host, id } = threadActionsTarget;
  $("thread-actions-dialog").close();
  void perform(() => organizeThread(host, id, change));
}
$("thread-actions-pin").addEventListener("click", () => changeThreadOrganization((host, row) =>
  organizeHost(host, { action: "pin", threadId: row.id, pinned: !row.pinned })));
$("thread-actions-move").addEventListener("click", () => {
  const selected = $("thread-actions-project").value, hubId = threadActionsTarget?.hubId;
  changeThreadOrganization((host, row) => moveThread(host, row, selected, hubId));
});
$("thread-actions-project").addEventListener("change", () => {
  if (threadActionsTarget) threadActionsTarget.hubId = projectHubs()[0]?.hostId;
  renderThreadActions();
});
$("thread-actions-stop").addEventListener("click", () => {
  if (!threadActionsTarget) return;
  const { host, id } = threadActionsTarget;
  const row = host.threads.find(row => row.id === id);
  if (!canRequestThreadStop(host, row)
    || !confirm(`Stop "${sessionName(row)}" on ${host.alias}? Active work will be interrupted; history is preserved.`)) return;
  const stop = prepareThreadStop(host, row);
  $("thread-actions-dialog").close();
  notice();
  renderOverview();
  void stop();
});
$("cancel-create").addEventListener("click", () => $("create-dialog").close());
$("create-host").addEventListener("change", () => {
  createModelNote = "";
  refreshCreateDirectory();
  if (createChoice.model) void loadCreateOptions();
});
$("create-project").addEventListener("change", () => { createHub = projectHubs()[0]?.hostId; refreshCreateDirectory(); });
$("create-dialog").addEventListener("close", clearDirectories);
$("create-form").addEventListener("submit", event => {
  event.preventDefault();
  const host = createHost();
  const projectId = $("create-project").value, cwd = $("cwd").value.trim();
  if (!projectId && !cwd.startsWith("/") && cwd !== "~" && !cwd.startsWith("~/")) {
    $("cwd").setCustomValidity("Use an absolute directory path or ~/ on the host.");
    $("cwd").reportValidity();
    return;
  }
  if (submittedOpening === createOpening) return;
  const opening = submittedOpening = createOpening, current = () => createOpening === opening && $("create-dialog").open;
  renderCreateProject();
  $("create-status").textContent = "Starting…";
  void (async () => {
    try {
      if (!host || !hostOnline(host)) throw new Error("Connect to this host while online first.");
      if (projectId && !supports(host, "project.workspace")) throw new Error(`${host.alias} does not support project workspaces. Update ubipi there.`);
      const connection = host.client, epoch = host.hello.serviceEpoch;
      // Another host may not have the model. Loading its list drops the model then, and says so.
      if (createChoice.model && createChoice.hostKey !== host.key) {
        await loadCreateOptions();
        if (!current()) return;
        if (!createChoice.model) { $("create-status").textContent = ""; return; }
      }
      const { model, thinking } = createSettingsSupported(host) ? createChoice : {};
      const settings = model && { "model.set": { provider: model.provider, modelId: model.id }, ...(thinking && { "thinking.set": { level: thinking } }) };
      const directories = query => connection.request("host.directories", { serviceEpoch: epoch, ...query });
      const path = projectId ? (await connection.request("project.workspace", { projectId, serviceEpoch: epoch })).path
        : cwd.startsWith("~") ? (await directories({ path: cwd })).path : cwd;
      if (host.client !== connection || host.hello.serviceEpoch !== epoch) throw new Error("Host connection changed; create the thread again.");
      const id = await hostCommand(host, "host.create", { cwd: path, ...(projectId && { projectId }), ...(settings && { settings }) });
      setSummaries(host, await host.client.request("threads.subscribe"));
      // The user may have closed the dialog, or opened it again for something else.
      if (!current()) { toast(`The new thread on ${host.alias} was started. It is in Overview.`); return; }
      $("create-dialog").close();
      navigate(threadRoute(host, { id }));
      const threadView = threadViews.get(threadKey(host.hello.hostId, id));
      if (threadView) {
        await threadView.reconnect();
        if (threadView.connected()) await threadView.acquireInitialControl();
      }
    } catch (error) {
      if (current()) $("create-status").textContent = error.message;
      else toast(`New thread: ${error.message}`);
    } finally {
      if (submittedOpening === opening) submittedOpening = undefined;
      if (createOpening === opening) renderCreateProject();
    }
  })();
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
  threadViews.get(activeKey)?.viewed();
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
  for (const threadView of threadViews.values()) {
    if (event.persisted) threadView.disconnect("Page suspended.", "pagehide");
    else threadView.dispose("pagehide");
  }
});
window.addEventListener("pageshow", () => {
  pageLeaving = false;
  returnToPage();
});
void perform(connectAll);

function teamMembers(host, parentId) {
  const runs = host.threads.find(row => row.id === parentId)?.live?.subagentRuns || [];
  const byId = new Map(runs.map(run => [run.runId, run]));
  return host.threads.filter(row => row.parentThreadId === parentId)
    .map(row => byId.get(row.id) || { runId: row.id, slug: row.name, status: row.live?.status || "Stopped" });
}

// Rebuilds the stops of a stepped slider only when the choices change.
function renderSteps(view, choices) {
  const signature = JSON.stringify(choices);
  if (view.signature === signature) return;
  view.signature = signature;
  view.track.replaceChildren(...choices.map(([choice, label]) => {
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

function createThreadView(host, row) {
  const element = document.getElementById("thread-view-template").content.firstElementChild.cloneNode(true);
  const panelId = "thread-" + requestId();
  element.id = panelId;
  const $ = id => element.querySelector('[data-id="' + id + '"]');
  $("prompt").id = panelId + "-prompt";
  $("prompt-label").htmlFor = $("prompt").id;
  $("thread-notification-status").id = panelId + "-notification-status";
  $("thread-notifications").setAttribute("aria-describedby", $("thread-notification-status").id);
  $("quick-notification-status").id = panelId + "-quick-notification-status";
  $("quick-notifications").setAttribute("aria-describedby", $("quick-notification-status").id);
  $("handoff-title").id = panelId + "-handoff-title";
  $("handoff-dialog").setAttribute("aria-labelledby", $("handoff-title").id);
  $("handoff-instructions").id = panelId + "-handoff-instructions";
  $("handoff-label").htmlFor = $("handoff-instructions").id;
  const bookmark = threadBookmark(row.pinned);
  $("thread-meta").prepend(bookmark);
  updateProjectLabel($("thread-project"), row);
  $("thread-title").textContent = sessionName(row);
  $("thread-directory").textContent = threadLocation(host, row, row.cwd);
  const selectedId = row.id;
  const parentId = row.parentThreadId;
  const identity = host.hello.hostId;
  const key = threadKey(identity, selectedId);
  $("prompt").value = stoppedPromptDrafts.get(key) || "";
  stoppedPromptDrafts.delete(key);
  $("options-title").textContent = sessionName(row);
  $("thread-id").textContent = selectedId;
  let copyResetTimer;
  $("copy-thread-id").addEventListener("click", async () => {
    const button = $("copy-thread-id");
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
  let promptEdit = 0;
  let reconnectPromise, reconnectingClient, recoverPromise, connectionAttempt = 0, recoveryAllowed = true;
  let controlIntent, controlGeneration = 0, controlAcquiring, restoringControl;
  const recovery = recoveryState();
  let streamSequence = 0, authoritySequence = 0, runtimeRevision = 0;
  let refreshTimer, refreshing = false, dirty = false;
  let transcriptKey = "", interactionKey = "";
  let following = true, savedScrollTop = 0;
  let viewedResponse, viewFrame;
  const transcriptEntries = new Map(), assistantGroups = new Map(), activityGroups = new Map();
  let currentActivity;
  const answerDrafts = new Map(), submittedAnswers = new Set();
  const threadNotifications = notifications.bindThread($("thread-notifications"), $("thread-notification-status"),
    () => ({ hostId: identity, threadId: selectedId }));
  const headerNotifications = notifications.bindThread($("quick-notifications"), $("quick-notification-status"),
    () => ({ hostId: identity, threadId: selectedId }));
  const coordinator = row.role === "coordinator";
  let reporting = false;
  function renderOrganization() {
    const issue = threadOrganizationIssue(host, row), projectIssue = issue || threadProjectIssue(host, row);
    $("thread-pin").setAttribute("aria-checked", String(Boolean(row.pinned)));
    $("thread-pin").disabled = Boolean(issue);
    $("thread-project-select").disabled = Boolean(projectIssue);
    fillProjectOptions($("thread-project-select"), row.projectId, row.projectId);
    $("organization-status").textContent = projectIssue;
    $("project-actions").hidden = !row.projectId;
    // A project thread always starts in a new directory of its own.
    $("new-thread").textContent = row.projectId ? "New thread in this project" : "New thread in this directory";
    $("choose-directory").hidden = Boolean(row.projectId);
    $("open-coordinator").disabled = !findProject(row.projectId);
    $("manage-thread").hidden = Boolean(row.check || row.continuedBy || !supports(host, "project.manage"));
    $("manage-thread").disabled = Boolean(issue);
    $("manage-thread").textContent = row.managed ? "Take over from coordinator" : "Assign to coordinator";
    $("report-thread").disabled = reporting || !hostOnline(host) || !supports(host, "projects");
  }
  function changeOrganization(change) {
    notice();
    // Host summaries re-render on success; restore the controls only after a failure.
    void organizeThread(host, selectedId, change).catch(error => { notice(error.message); renderOrganization(); });
  }
  $("thread-pin").addEventListener("click", () => changeOrganization((host, row) =>
    organizeHost(host, { action: "pin", threadId: row.id, pinned: !row.pinned })));
  $("thread-project-select").addEventListener("change", event => {
    const selected = event.target.value;
    changeOrganization((host, row) => moveThread(host, row, selected));
  });
  const attempt = async action => {
    notice();
    try { await action(); } catch (error) { notice(error.message); }
  };
  for (const id of ["thread-project", "open-coordinator"]) $(id).addEventListener("click", () => attempt(() => openProject(row.projectId, $("thread-project").dataset.hub)));
  $("manage-thread").addEventListener("click", () => {
    const managed = !row.managed, projectId = row.projectId, membershipId = row.membershipId ?? row.id;
    const instructions = managed ? prompt("Assign to coordinator. Instructions (optional):", "") : "";
    if (instructions !== null) changeOrganization((host, thread) => organizeHost(host, {
      action: "manage", threadId: thread.id, projectId, membershipId, managed, instructions,
    }));
  });
  $("report-thread").addEventListener("click", async () => {
    if (reporting || !hostOnline(host)) return;
    const name = sessionName(row);
    let message;
    reporting = true;
    $("report-status").textContent = "Reporting… This can take a few minutes. You can go on working.";
    renderOrganization();
    try {
      // The host answers when its summary run is over, and runs one at a time.
      const result = await host.client.request("project.thread.report", { threadId: selectedId }, 3600000);
      message = result.status === "stored" ? "Reported to its project." : result.status === "nothing" ? "Nothing new to report."
        : `Report failed: ${result.error}`;
    } catch (error) {
      message = error.delivery === "uncertain" ? "Connection lost. The report may still be made; its result is not shown here." : `Not reported: ${error.message}`;
    }
    reporting = false;
    $("report-status").textContent = message;
    if (disposed || activeKey !== key || screen !== "options") toast(`${name}: ${message}`);
    if (!disposed) renderOrganization();
  });
  if (coordinator) {
    bookmark.remove();
    $("organization").hidden = $("handoff").hidden = $("rename").hidden = true;
    $("history-fork").hidden = $("history-clone").hidden = true;
  }
  renderOrganization();
  const settingFields = new Map();
  let models = [], thinkingLevels = [], optionsKey = "", optionsLoad = null, optionsError = "";
  let screen = "conversation";
  let historyCache, historyRead, historyLoading = false, historyError = "", historyOperation;
  let historyScope = "full", historyRows = [], historySelection;
  const historyButtons = new Map();
  // Each setting renders twice: full size in Thread settings and compact in the header's quick panel.
  for (const [id, label, shortLabel, operation, kind, choices] of [
    ["access", "Agent access mode", "Access", "access.set", "steps", [["readonly", "Read only"], ["ask", "Ask"], ["edit", "Edit"], ["auto", "Auto"], ["full", "Full access"]]],
    ["integration", "Merge mode", "Merge", "integration.set", "steps", [["ask", "Ask"], ["auto", "Auto"]]],
    ["review", "Independent review", "Review", "review.set", "steps", [["off", "Off"], ["auto", "Auto"], ["required", "Required"]]],
    ["model", "Model", "Model", "model.set", "model", []],
    ["thinking", "Thinking level", "Think", "thinking.set", "steps", []],
  ]) {
    const field = { kind, operation, choices, views: [] };
    const section = $(["access", "integration", "review"].includes(id) ? "permission-fields" : "settings-fields");
    for (const compact of [false, true]) {
      const fieldId = `${panelId}-${id}${compact ? "-quick" : ""}`;
      const view = { compact };
      if (kind === "model") {
        view.control = button("", () => modelPicker.open(key, modelChoices, model => apply(JSON.stringify([model.provider, model.id]))), true, "model-field");
        const node = text("div", "", compact ? "quick-row" : undefined), name = text("span", compact ? shortLabel : label, compact ? undefined : "field-label");
        name.setAttribute("aria-hidden", "true");
        node.append(name, view.control);
        (compact ? $("quick-fields") : section).append(node);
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
    if (acquiring && sameContext(acquiring.context)) acquiring.context.client.close(undefined, "thread_reconnect");
  }
  // Workspace and history changes advance the runtime revision without ending
  // control, so neither the grant nor the intent is tied to a revision.
  function intentMatches() {
    return controlIntent && controlIntent.host === host && registered(host) && row.live
      && !host.recovery.blocked && !host.client?.recoveryBlocked
      && !["stopping", "stopped", "failed"].includes(owner?.phase)
      && controlIntent.hostId === hello?.hostId && controlIntent.hostId === host.hello?.hostId
      && controlIntent.serviceEpoch === hello?.serviceEpoch && controlIntent.serviceEpoch === host.hello?.serviceEpoch;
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
    if (controller.attachmentId === attachment) {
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
    if (!snapshot || !connected) throw new Error("Select a live thread first");
    const envelope = { version: 1, id: requestId(), threadId: selectedId,
      serviceEpoch: hello.serviceEpoch, runtimeRevision, operation, payload };
    if (operation !== "control.acquire" && operation !== "control.takeover") {
      if (!controlsCurrent()) throw new Error("Take control before changing this thread");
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
      if (snapshot) renderThread();
      else renderControls();
      renderOverview();

    } else if (record.type === "update" && record.update.threadId === selectedId) {
      const update = record.update;
      if (update.serviceEpoch !== hello.serviceEpoch || update.sequence !== streamSequence + 1) {
        client.close("Thread stream changed or skipped an update. Recovering a fresh read-only attachment.", "stream_changed");
        return;
      }
      streamSequence = update.sequence;
      let controlsChanged = false;
      if (update.closeFrontend && update.closeFrontend.attachmentId === attachment) {
        detachThreadView(key);
        return;
      }
      // A snapshot can already include an update still waiting in the stream.
      if (update.sequence > authoritySequence) {
        authoritySequence = update.sequence;
        controlsChanged = runtimeRevision !== update.runtimeRevision || Boolean(update.owner);
        runtimeRevision = update.runtimeRevision;
        if (update.owner) owner = { ...update.owner, sequence: update.sequence };
        if (grant && !grantCurrent()) { grant = null; controlsChanged = true; }
        observeControlOwner();
      }
      if (update.command) {
        const receipt = update.command;
        $("command-status").textContent = `${receipt.operation}: ${receipt.status} (${receipt.id})`;
        if (receipt.status === "failed" || receipt.status === "uncertain") {
          notice(receiptProblem(receipt));
        }
      }
      // Read a coalesced owner snapshot instead of duplicating its thread reducer.
      // Live frontend effects are deliberately not executed by this first draft.
      if (controlsChanged || update.command) {
        setStatus($("thread-status"), displayStatus(), owner || row.live);
        renderControls();
      }
      scheduleRefresh();
    }
  }
  function scheduleRefresh() {
    dirty = true;
    // A hidden thread skips the stream of a running turn. It reads the result when the turn ends or
    // the thread stops, after which it may be too late, and setScreen catches up once it is shown.
    if (element.hidden && owner?.phase === "ready" && executionActive()) return;
    if (refreshTimer || refreshing || !host.connected || !attachable() || !connected || !selectedId) return;
    refreshTimer = setTimeout(refresh, 100);
  }
  async function refresh() {
    refreshTimer = null;
    if (!host.connected || !attachable() || !connected || !selectedId || refreshing) return;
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
    if (value.threadId !== selectedId || value.serviceEpoch !== hello.serviceEpoch) return;
    if (baseline?.serviceEpoch === value.serviceEpoch && value.sequence < baseline.sequence) return;
    value = mergeSnapshot(baseline, value);
    snapshot = value;
    if (value.sequence >= authoritySequence) {
      authoritySequence = value.sequence;
      runtimeRevision = value.runtimeRevision;
      owner = value;
    }
    if (grant && !grantCurrent()) grant = null;
    observeControlOwner();
    renderThread();
    if (historyVisible() && !historyOperation && !historyLoading && (!historyRead || !sameContext(historyRead))) void refreshHistory();
    void restoreControl();
  }
  const revertingHistory = () => snapshot?.conversation?.statuses?.["ubipi-history-revert"] === "pending";
  const executionActive = () => owner?.piState?.isStreaming || ["Working", "Compacting", "Retrying"].includes(owner?.status)
    || owner?.subagentRuns?.some(run => !run.quiescent);
  // Matches what /retry accepts (canRetry in pi/extensions/shared/schedule.ts).
  function turnInterrupted() {
    // Owner status can settle before the snapshot holding the final reply arrives.
    if (!snapshot?.conversation || snapshot.conversation.execution.running) return false;
    const last = snapshot.conversation.messages.findLast(message => !["compactionSummary", "branchSummary"].includes(message.role));
    if (last?.role === "custom") return ["schedule_wake", "retry_turn", "project_message"].includes(last.customType);
    return last?.role === "user" || last?.role === "toolResult"
      || last?.role === "assistant" && ["error", "aborted", "toolUse", "length"].includes(last.stopReason);
  }
  const handoffPending = () => startingHandoff || Boolean(owner?.handoffId);
  function canSend(controlled = Boolean(controlsCurrent()), ready = owner?.phase === "ready") {
    return controlled && ready && !busy && Boolean($("prompt").value.trim())
      && (parentId ? owner?.teamMessageable === true : !handoffPending() && !revertingHistory());
  }
  function renderSend(controlled, ready) {
    $("send").disabled = !canSend(controlled, ready);
  }
  function renderControls() {
    const controlled = Boolean(controlsCurrent());
    $("reconnect").hidden = connected;
    $("reconnect").disabled = busy || Boolean(reconnectPromise) || !host.connected || !row.live || navigator.onLine === false;
    const available = navigator.onLine !== false && host.connected && row.live && connected && snapshot;
    $("stop").disabled = !available || busy;
    $("control").textContent = controlled ? "Detach" : "Take control";
    $("control").disabled = !available || busy;
    $("take-control").hidden = controlled || !available || Boolean(parentId && !owner?.teamMessageable);
    $("take-control").disabled = busy;
    $("quick-control").hidden = controlled || !available;
    $("quick-control").disabled = busy;
    const repositories = owner?.workspace?.repositories ?? [];
    $("workspaces").hidden = !repositories.length;
    $("repository-list").replaceChildren(...repositories.map(repo => {
      const line = document.createElement("div");
      const state = repo.id ? "editing " + repo.id.slice(-8) : "reference";
      line.textContent = repo.name + ": " + state + (repo.pr ? " · PR #" + repo.pr : "") + (repo.warning ? " · " + repo.warning : "");
      return line;
    }));
    $("controller").textContent = !host.connected || navigator.onLine === false ? "Host unavailable" : !row.live ? "Thread stopped"
      : !connected ? "Disconnected" : controlled ? "You control this thread"
      : owner?.controller ? `Viewing only · Controlled by ${owner.controller.label}` : "Viewing only";
    const running = executionActive();
    const active = running || Boolean(owner?.handoffId);
    $("abort").hidden = Boolean(parentId) || !controlled || !active;
    $("abort").disabled = !controlled || busy || !active;
    $("choose-directory").disabled = !host.connected || navigator.onLine === false;
    $("new-thread").disabled = !host.connected || navigator.onLine === false || !row.projectId && !workingDirectory();
    $("rename").disabled = !controlled || busy;
    const ready = owner?.phase === "ready";
    $("retry-turn").hidden = $("schedules").hidden = Boolean(parentId || row.check);
    $("retry-turn").disabled = $("schedules").disabled = !controlled || !ready || busy || active;
    $("retry-response").hidden = $("retry-turn").hidden || !available || !controlled || !ready || active
      || handoffPending() || revertingHistory() || ["Busy", "Waiting"].includes(owner?.status) || !turnInterrupted();
    $("retry-response").disabled = busy;
    $("thread-board").hidden = Boolean(coordinator || parentId || row.check || !supports(host, "thread.board"));
    $("thread-board").disabled = !connected;
    $("handoff").disabled = !controlled || !ready || busy || running || handoffPending() || ["Busy", "Waiting"].includes(owner?.status);
    // Draft edits are local; sending still requires the current grant.
    $("prompt").disabled = !(controlled && ready) && !(row.live && controlIntent);
    renderSend(controlled, ready);
    $("composer-hint").textContent = navigator.onLine === false ? "Offline. Recovery resumes when online."
      : !row.live && host.connected ? parentId ? "Subagent stopped. Transcript only."
        : coordinator ? "Coordinator stopped. Open the project to start it." : "Thread stopped. Resume it from History."
      : !host.connected || !connected ? host.recovery.blocked || recovery.blocked || !recoveryAllowed
        ? "Disconnected. Review the host registration or reconnect explicitly."
        : "Disconnected. Reconnecting..."
      : parentId && !owner?.teamMessageable ? "This subagent cannot receive messages right now."
      : parentId ? controlled ? "Messages go directly to this subagent." : "Take control to message this subagent."
      : revertingHistory() ? "Wait for history to finish undoing work before sending."
      : !controlled ? owner?.controller ? `Viewing only · Controlled by ${owner.controller.label}` : "Viewing only" : !ready ? "Waiting for thread setup."
      : handoffPending() ? "Wait for the handoff to finish before sending."
      : owner?.status === "Working" || owner?.piState?.isStreaming ? "Prompts will be queued." : "";
    renderHistoryControls();
    renderSettings();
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
    if (!historyAvailable()) return "Attach to this thread to load history.";
    if (historyLoading) return "Wait for history to load.";
    if (!controlsCurrent()) return "Read only. Take control in Options to change history.";
    if (busy || owner?.phase !== "ready" || executionActive() || ["Busy", "Waiting"].includes(owner?.status) || revertingHistory()) {
      return "Wait until the thread and its subagents are idle.";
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
      || (!historyAvailable() ? "Connect to this thread to refresh history." : "");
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
    const read = async () => (await captured.client.request("thread.read", {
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
  async function openDetachedThread(target, epoch, { threadId, editorText }) {
    const connection = target.client;
    const current = () => registered(target) && target.connected && target.client === connection && target.hello.serviceEpoch === epoch;
    const newKey = threadKey(identity, threadId);
    if (typeof editorText === "string") stoppedPromptDrafts.set(newKey, editorText);
    const refreshSummaries = async () => {
      if (!current()) throw new Error("Host connection changed.");
      const result = await connection.request("threads.subscribe");
      if (!current() || !setSummaries(target, result)) throw new Error("Host connection changed.");
    };
    try {
      await refreshSummaries();
      // Detached operations register a saved thread, not a running subagent.
      // The action also asks us to open it, so resume that new identity.
      if (!target.threads.some(item => item.id === threadId && item.live)) {
        await hostCommand(target, "host.resume", { threadId });
      }
      for (let attempt = 0; attempt < 5 && !target.threads.some(item => item.id === threadId && item.live); attempt++) {
        if (attempt) await sleep(200);
        await refreshSummaries();
      }
      if (!target.threads.some(item => item.id === threadId && item.live)) throw new Error("The new thread didn't appear in the open threads list.");
      if (!disposed && current()) navigate(threadRoute(target, { id: threadId }));
    } catch (error) {
      throw new Error(`${error.message} The new thread was saved; find it in Overview or History.`);
    }
  }
  function historyChat() {
    if (historyVisible()) navigate(threadRoute(host, row), true);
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
      } else if (result?.threadId) await openDetachedThread(target, serviceEpoch, result);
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

  let teamView;
  if (parentId) {
    $("thread-project").hidden = true;
    bookmark.remove();
    $("team-actions").hidden = false;
    $("prompt-label").textContent = "Message to subagent";
    $("prompt").placeholder = "Message this subagent...";
    $("send").title = "Send message";
    $("send").setAttribute("aria-label", "Send message");
    $("options").hidden = $("history").hidden = true;
  }
  const members = () => teamMembers(host, parentId || selectedId);
  const memberName = id => members().find(run => run.runId === id)?.slug || id;
  const openSubagent = id => navigate(threadRoute(host, { id }));
  $("team").onclick = () => navigate(threadRoute(host, row) + "/team");
  $("team-parent").onclick = () => navigate(threadRoute(host, row));
  $("subagent-parent").onclick = () => openSubagent(parentId);
  $("team-filter").onchange = $("team-search").oninput = renderBoard;
  function resetTeam() {
    if (!teamView) return;
    clearTimeout(teamView.timer);
    teamView = undefined;
    $("team-items").replaceChildren();
    $("team-search").value = "";
  }
  function renderBoard() {
    if (!teamView) return;
    const filter = $("team-filter").value, query = $("team-search").value.toLowerCase();
    const posts = teamView.posts.filter(post => (!filter || [post.from, post.to].includes(filter)) && post.text.toLowerCase().includes(query));
    const target = $("team-log"), atEnd = target.scrollHeight - target.scrollTop - target.clientHeight < 40;
    $("team-state").textContent = posts.length + (posts.length === 1 ? " message" : " messages");
    $("team-items").replaceChildren(...posts.map(post => {
      const name = memberName(post.from) + " to " + memberName(post.to);
      const id = post.to === "parent" ? post.from : post.to;
      const node = button("", () => openSubagent(id), false, "team-post");
      node.append(text("span", new Date(post.time).toLocaleTimeString() + "  " + name), text("p", post.text));
      return node;
    }));
    if (atEnd) target.scrollTop = target.scrollHeight;
  }
  async function readTeam(view) {
    if (view !== teamView || !sameContext(view.context)) return;
    try {
      const { data } = await view.context.client.request("resource.read", { kind: "team", runtimeRevision: view.context.runtimeRevision,
        view: "transcript", offset: view.offset, version: view.version });
      if (view !== teamView || !sameContext(view.context)) return;
      view.offset = data.end;
      view.version = data.version;
      if (data.text) {
        for (const line of data.text.trimEnd().split("\n")) {
          const record = JSON.parse(line);
          view.posts.push(record);
        }
        renderBoard();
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
    $("team").hidden = !parentId && !members().length;
    if ($("team-screen").hidden || !connected || !snapshot) return;
    if (teamView && !sameContext(teamView.context)) resetTeam();
    const filter = $("team-filter");
    if (!teamView || filter.options.length !== members().length + 2) {
      const selected = teamView ? filter.value : parentId && selectedId;
      filter.replaceChildren(new Option("All messages", ""), new Option("Parent", "parent"),
        ...members().map(run => new Option(memberName(run.runId), run.runId)));
      filter.value = selected || "";
    }
    if (teamView) return;
    teamView = { context: context(), offset: 0, posts: [] };
    void readTeam(teamView);
  }

  function modelChoices() {
    const context = snapshot?.conversation.stats?.contextUsage;
    return { models, value: snapshot?.piState?.model, tokens: context?.tokens ?? 0, loading: Boolean(optionsLoad), error: optionsError, retry: loadSettings };
  }
  function settingsKey() {
    const model = snapshot?.piState?.model;
    return JSON.stringify([attachment, runtimeRevision, model?.provider, model?.id]);
  }
  async function loadSettings() {
    if (!host.connected || !row.live || !connected || owner?.phase !== "ready" || !hello.capabilities.includes("thread.read")) return;
    const captured = context(), key = settingsKey();
    if (optionsLoad?.key === key) return;
    const load = optionsLoad = { key };
    optionsKey = key;
    optionsError = "";
    models = []; thinkingLevels = [];
    renderSettings();
    try {
      const results = await Promise.allSettled(["models", "thinking"].map(kind => captured.client.request("thread.read", { kind, runtimeRevision: captured.runtimeRevision })));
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
      access: statuses["ubipi-access-mode"]?.match(/^Mode: (\w+)$/)?.[1],
      integration: statuses["ubipi-merge-mode"]?.match(/^Merge: ([\w-]+)$/)?.[1],
      review: statuses["ubipi-review-mode"]?.match(/^Review: (\w+)$/)?.[1],
    };
    // Not disabled while busy: dimming every control for each command round trip flickers.
    const enabled = Boolean(controlsCurrent()) && owner?.phase === "ready";
    for (const [id, field] of settingFields) {
      const value = field.pending ?? values[id] ?? "";
      const choices = id === "thinking" ? thinkingLevels.map(level => [level, level]) : field.choices;
      // The picker itself shows that the models are loading, or why they are not.
      const disabled = !enabled || !hello?.capabilities.includes(field.operation) || id !== "model" && (!choices.length || Boolean(optionsLoad));
      const [provider, modelId] = id === "model" && value ? JSON.parse(value) : [];
      const model = modelId && { provider, id: modelId };
      for (const view of field.views) {
        if (id === "model") {
          const limit = [...models, currentModel].find(option => sameModel(option, model))?.contextWindow;
          renderModelButton(view.control, model, limit, "Unavailable");
        } else {
          renderSteps(view, choices);
          for (const input of view.track.querySelectorAll("input")) input.checked = input.value === value;
          syncSteps(view, value || "Unknown");
        }
        view.control.disabled = disabled;
      }
      const part = $("quick-badge").querySelector(`[data-setting="${id}"]`);
      part.dataset.value = value;
      part.dataset.long = id === "model" ? currentModel?.id ?? "--" : id === "integration" ? `⇄ ${value || "--"}` : id === "review" ? `⌕ ${value || "--"}` : value || "--";
      part.dataset.short = id === "integration" ? { ask: "⇄?", auto: "⇄✓" }[value] ?? part.dataset.long
        : id === "review" ? { off: "⌕-", auto: "⌕", required: "⌕!" }[value] ?? part.dataset.long
        : { readonly: "read", minimal: "min", medium: "med" }[value] ?? part.dataset.long;
    }
    $("quick-badge").hidden = Boolean(parentId) || !snapshot;
    fitQuickBadge();
    $("refresh-settings").disabled = navigator.onLine === false || !host.connected || !row.live || !connected || owner?.phase !== "ready" || Boolean(optionsLoad) || !hello?.capabilities.includes("thread.read");
    $("settings-hint").textContent = navigator.onLine === false ? "Offline. Current settings cannot be checked."
      : !host.connected ? "Host unavailable. Current settings are unknown." : !row.live ? "Thread stopped. Resume it from History."
      : optionsLoad ? "Loading model options..." : optionsError ? `${optionsError} Tap Refresh options to retry.`
      : !connected ? "Reconnect to read current settings." : owner?.phase !== "ready" ? "Waiting for thread setup."
      : !controlsCurrent() ? "Take control to change settings." : "Changes apply to this thread on the execution host.";
    modelPicker.update(key);
    $("quick-hint").textContent = enabled && !optionsLoad && !optionsError ? "" : $("settings-hint").textContent;
  }
  let settingsError;
  const chatHeader = $("quick-badge").closest(".screen-header");
  function placeQuickPanel() {
    const rect = chatHeader.getBoundingClientRect(), panel = $("quick-panel");
    // The modal is fixed to the layout viewport. Follow keyboard panning even
    // when the header moves without changing size.
    const offset = rect.bottom - document.body.getBoundingClientRect().top + 4;
    panel.style.top = `calc(var(--viewport-top, 0px) + ${offset}px)`;
    panel.style.left = `${rect.left + 8}px`;
    panel.style.width = `${Math.min(420, rect.width - 16)}px`;
    panel.style.maxHeight = `calc(var(--viewport-height, 100dvh) - ${offset + 8}px)`;
  }
  function openQuickPanel() {
    placeQuickPanel();
    $("quick-panel").showModal();
    $("quick-badge").setAttribute("aria-expanded", "true");
    void notifications.refresh();
    renderSettings();
    if (optionsKey !== settingsKey()) void loadSettings();
  }
  const panelResize = new ResizeObserver(() => { if ($("quick-panel").open) placeQuickPanel(); });
  panelResize.observe(chatHeader);
  panelResize.observe($("chat-screen"));
  // The badge never shrinks, so its last value is never cut off. Drop the model, then shorten the
  // values, until the status line no longer overflows.
  function fitQuickBadge() {
    const badge = $("quick-badge"), meta = $("thread-meta");
    if (badge.hidden) { delete meta.dataset.fit; return; }
    if (!meta.clientWidth) return;
    for (const fit of ["full", "no-model", "short"]) {
      meta.dataset.fit = fit;
      for (const part of badge.querySelectorAll("[data-setting]")) part.textContent = part.dataset[fit === "short" ? "short" : "long"] ?? "";
      if (meta.scrollWidth <= meta.clientWidth) return;
    }
  }
  new ResizeObserver(fitQuickBadge).observe($("thread-meta"));
  $("quick-badge").addEventListener("click", openQuickPanel);
  $("quick-panel").addEventListener("close", () => $("quick-badge").setAttribute("aria-expanded", "false"));
  $("quick-control").addEventListener("click", () => run(takeControl));
  function displayStatus() {
    if (!host.connected || navigator.onLine === false) return "Unknown";
    if (!row.live) return "Stopped";
    if (!connected) return "Unknown";
    return threadStatus(host, row, owner || row.live);
  }
  function renderThread() {
    const currentRow = host.threads.find(item => item.id === selectedId) || row;
    $("thread-title").textContent = coordinator ? sessionName(row) : snapshot.piState?.sessionName || sessionName(currentRow);
    $("options-title").textContent = $("thread-title").textContent;
    $("thread-directory").textContent = threadLocation(host, currentRow, owner?.interactions.runtime?.cwd || currentRow.cwd);
    updateProjectLabel($("thread-project"), currentRow);
    if (host.connected && row.live && connected && owner?.error && $("notice").hidden) notice(owner.error);
    if (!owner?.error && owner?.settingsError !== settingsError) notice(settingsError = owner?.settingsError);
    const usage = $("context-usage");
    usage.textContent = contextUsageText(snapshot.conversation);
    usage.hidden = !usage.textContent;
    renderTranscript();
    scheduleViewedResponse();
    const state = displayStatus();
    setStatus($("thread-status"), state, owner || row.live);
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
  function remoteBashHost(name, host) {
    return name === "bash" && typeof host === "string" && host && host.length <= 256 && !/[\x00-\x1f\x7f]/.test(host) ? host : undefined;
  }
  function toolLabel(name, host) { return host ? `${name} @ ${host}` : name; }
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
        const details = blockDetails(toolLabel(block.name, remoteBashHost(block.name, block.arguments?.host)), block.arguments, `${prefix}-call-${block.id}`);
        details.dataset.kind = block.type;
        details.insertBefore(toolStartTime(startedAt), details.children[1]);
        return details;
      }
      if (block.type === "image") return text("p", "[Image attachment]", "muted");
      return blockDetails(block.type || "Content", block, `${prefix}-${index}`);
    });
  }
  function renderTranscript() {
    if (element.hidden || $("chat-screen").hidden) return;
    const threadView = snapshot.conversation;
    const live = Boolean(host.connected && row.live && connected);
    const revisions = snapshot.conversationRevisions;
    const key = JSON.stringify([snapshot.threadId, snapshot.serviceEpoch, snapshot.runtimeRevision,
      revisions.history, revisions.tools, revisions.activity, live, snapshot.handoffId]);
    if (key === transcriptKey) return;
    transcriptKey = key;
    const target = $("transcript"), container = $("messages");
    let scrollTop, anchor, anchorTop;
    if (!following) {
      scrollTop = target.scrollTop;
      const top = target.getBoundingClientRect().top;
      anchor = [...container.children].flatMap(node => node.dataset.role === "assistant" ? [...node.children].slice(1) : [node])
        .flatMap(node => node.classList.contains("activity-group") && node.open ? [node.firstElementChild, ...node.lastElementChild.children] : [node])
        .find(node => node.getBoundingClientRect().bottom > top);
      anchorTop = anchor?.getBoundingClientRect().top;
    }
    const diagnostics = threadView.diagnostics || [];
    const diagnosticMessages = items => items.map(item => ({ key: `diagnostic-${item.id}`, message: { role: "error", content: item.message } }));
    const keys = threadView.messageKeys || [];
    const keyCounts = new Map();
    for (const key of keys) keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
    const toolAnchors = new Map();
    const history = diagnosticMessages(diagnostics.filter(item => item.assistantTimestamp == null
      && item.afterMessage == null && !threadView.omittedMessages));
    const handoffStart = snapshot.handoffId ? threadView.messages.findIndex(message =>
      message.customType === "ubipi-handoff-request" && message.details?.invocationId === snapshot.handoffId) : -1;
    const displayedMessages = handoffStart < 0 ? threadView.messages : threadView.messages.slice(0, handoffStart);
    displayedMessages.forEach((message, index) => {
      const anchor = keys[index];
      const unique = anchor && keyCounts.get(anchor) === 1;
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type === "toolCall") toolAnchors.set(block.id, anchor);
        }
      }
      const partialKey = `partial-${message.timestamp}`;
      const toolAnchor = toolAnchors.get(message.toolCallId);
      const entryKey = message.role === "toolResult" && toolAnchor ? `tool-${toolAnchor}-${message.toolCallId}`
        : message.role === "assistant" && Array.isArray(message.content)
          && message.content.some((_, index) => transcriptEntries.has(`${partialKey}-block-${index}`)) ? partialKey
        : unique ? `message-${anchor}` : `message-index-${threadView.omittedMessages + index}`;
      history.push({ key: entryKey, message, anchor: unique ? anchor : undefined });
      if (unique) {
        history.push(...diagnosticMessages(diagnostics.filter(item => item.assistantTimestamp == null && item.afterMessage === anchor)));
      }
    });
    if (threadView.partialAssistant && handoffStart < 0) {
      const partial = threadView.partialAssistant.message;
      history.push({ key: `partial-${partial.timestamp}`, message: partial }, ...diagnosticMessages(diagnostics.filter(item => item.assistantTimestamp != null
        && item.assistantTimestamp === partial.timestamp)));
    }
    // Keep live executions beside their owner, including completed records until
    // the corresponding history result arrives. Reuse its key and expanded DOM.
    const historyKeys = new Set(history.map(entry => entry.key));
    const executions = new Map(threadView.tools.filter(tool => tool.messageKey)
      .map(tool => [`tool-${tool.messageKey}-${tool.toolCallId}`, tool]));
    const messages = history.flatMap(entry => {
      if (entry.message.role === "toolResult") entry.execution = executions.get(entry.key);
      const tools = live ? threadView.tools.filter(tool => tool.messageKey ? entry.anchor === tool.messageKey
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
    const entries = visible.flatMap(({ key, message, tool, execution, anchor }) => {
      const assistant = ["assistant", "toolResult", "bashExecution"].includes(message.role);
      const resultSkill = message.role === "toolResult" && skills.get(key);
      if (resultSkill?.hasCall) return [];
      const source = tool || message;
      // Split mixed assistant messages so text stays outside consecutive activity.
      const parts = message.role === "assistant" && Array.isArray(message.content)
        ? message.content.flatMap((block, index) => [{
          key: `${key}-block-${index}`, message: { ...message, content: [block] }, activity: block.type !== "text",
          skill: skills.get(`${key}-block-${index}`), startedAt: anchor && executions.get(`tool-${anchor}-${block.id}`)?.startedAt,
          host: block.type === "toolCall" ? remoteBashHost(block.name, block.arguments?.host) : undefined,
        }])
        : [{ key, message, activity: assistant && message.role !== "assistant", skill: resultSkill, startedAt: execution?.startedAt,
          host: remoteBashHost(tool?.toolName || message.toolName, execution?.args?.host ?? message.details?.remoteHost) }];
      return parts.filter(part => part.message.role !== "assistant" || part.message.content?.[0]?.type !== "text" || part.message.content[0].text).map(({ key, message, activity, skill, startedAt, host }) => ({
        key, assistant, activity, host, isError: Boolean(skill?.isError || tool?.isError || message.isError),
        value: [tool || message, skill, startedAt, host],
        inputs: [source, startedAt, host, skill?.name, skill?.path, skill?.result, skill?.state, skill?.isError], render() {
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
          } else if (tool) {
            const details = blockDetails(`${toolLabel(tool.toolName, host)} / ${tool.state}`, tool.partialResult || tool.args, `output-${key}`);
            details.className = "tool-output";
            details.dataset.error = String(Boolean(tool.isError));
            details.insertBefore(toolStartTime(startedAt), details.children[1]);
            article.append(details);
          } else if (message.role === "toolResult") {
            const details = document.createElement("details");
            details.className = "tool-output";
            details.dataset.key = `output-${key}`;
            details.dataset.error = String(Boolean(message.isError));
            details.append(text("summary", `${toolLabel(message.toolName || "Tool", host)} / ${message.isError ? "error" : "output"}`), toolStartTime(startedAt));
            const output = message.content ?? message.output ?? message.text ?? message;
            details.append(...(message.toolName === "workspace" && !message.isError && Array.isArray(output)
              ? output.map(block => block.type === "text" ? workspaceSummaryNode(block.text) : contentNodes([block], key, false)[0])
              : contentNodes(output, key, false)));
            if (message.errorMessage) details.append(text("p", message.errorMessage));
            article.append(details);
          } else {
            const content = message.content ?? message.output ?? message.text ?? message;
            if (message.customType === "team_message" && message.details?.text) {
              const { from, text: body } = message.details;
              article.append(text("div", memberName(from), "message-label"), ...contentNodes(body, key, true));
              return article;
            }
            if (message.customType === "project_message" && message.details?.text) {
              article.append(text("div", labelText(projectMessageLabel(message.details)), "message-label"), ...contentNodes(message.details.text, key, true));
              return article;
            }
            const context = message.role === "custom" && agentContext(content);
            const label = message.customType === "ubipi-handoff-request" ? "Handoff request"
              : message.customType === "ubipi-handoff" ? "Handoff" : message.role;
            if (!assistant) article.append(text("div", context ? (context.sender.kind === "parent" ? "Parent"
              : subagentLabel({ runId: context.sender.id })) : label, "message-label"));
            article.append(...contentNodes((context ? agentPayloadText(context.payload) : undefined) ?? content, key, true, startedAt, message.role === "assistant"));
            if (message.role !== "assistant" && message.errorMessage) article.append(text("p", message.errorMessage));
          }
          return article;
        },
      }));
    });
    if (threadView.omittedMessages) entries.unshift({ key: "omitted", value: threadView.omittedMessages,
      render: () => text("p", `${threadView.omittedMessages} older messages are outside this snapshot.`, "muted") });
    if (!entries.length) entries.push({ key: "empty", value: threadView.hydrated,
      render: () => text("p", threadView.hydrated ? "No messages yet. Write your first prompt below." : "Loading thread...", "empty") });
    const retained = new Set(entries.map(entry => entry.key));
    for (const [key, entry] of transcriptEntries) {
      if (!retained.has(key)) { entry.node.remove(); transcriptEntries.delete(key); }
    }
    // Match Neovim's assistant_block_open: tool activity and later assistant
    // messages share one heading until a visible standalone message or error.
    const roots = [], groups = new Map(), activities = new Map();
    let group, activity;
    entries.forEach(entry => {
      let cached = transcriptEntries.get(entry.key);
      // Snapshots reuse the objects of unchanged messages, so serialize only entries with new ones.
      if (!cached || !entry.inputs || entry.inputs.some((input, index) => input !== cached.inputs[index])) {
        const signature = JSON.stringify(entry.value);
        if (!cached) {
          cached = { node: entry.render(), signature };
          transcriptEntries.set(entry.key, cached);
        } else if (cached.signature !== signature) {
          cached.node = updateContent(cached.node, entry.render());
          cached.signature = signature;
        }
        cached.inputs = entry.inputs;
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
          node.append(text("div", parentId ? memberName(selectedId) : "Pi", "message-label"));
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
          activity = { node, body: node.lastElementChild, count: 0, errors: 0, remoteHosts: new Set() };
          activities.set(entry.key, activity);
          if (group.node.children[group.count] !== node) group.node.insertBefore(node, group.node.children[group.count] || null);
          group.count++;
        }
        if (activity.body.children[activity.count] !== cached.node) activity.body.insertBefore(cached.node, activity.body.children[activity.count] || null);
        activity.count++;
        if (entry.isError) activity.errors++;
        if (entry.host) activity.remoteHosts.add(entry.host);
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
        const hosts = [...activity.remoteHosts];
        const remote = hosts.length ? ` / Bash @ ${hosts.slice(0, 2).join(", ")}${hosts.length > 2 ? ` +${hosts.length - 2}` : ""}` : "";
        const label = `Activity / ${activity.count} item${activity.count === 1 ? "" : "s"}${remote}${activity.errors ? ` / ${activity.errors} error${activity.errors === 1 ? "" : "s"}` : ""}`;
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
    if (following) target.scrollTop = target.scrollHeight;
    else if (anchor?.isConnected) target.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    else target.scrollTop = scrollTop;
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
      if (["ubipi_service_dialog", "ubipi_side_dialog"].includes(value.kind)) { title = value.title; continue; }
      if (["ubipi_input", "ubipi_confirmation", "ubipi_compact_select", "ubipi_approval_preview"].includes(value.kind)) return value;
      break;
    }
    return { title };
  }
  function appendDialog(target, title, heading = false) {
    const data = dialogDescription(title);
    const label = data.prompt || data.reviewQuestion || data.request || data.title || data.summary;
    if (label) target.append(text(heading ? "h3" : "p", label));
    if (data.reviewQuestion) target.append(text("p", data.request));
    if (data.reviewError) target.append(text("p", `Auto review failed: ${data.reviewError}`));
    const origin = data.provenance;
    if (origin && typeof origin === "object" && typeof origin.subagentId === "string") {
      const subagent = owner?.subagentRuns?.find(run => run.runId === origin.subagentId);
      for (const [name, value] of [["Subagent", subagentLabel(subagent ?? { runId: origin.subagentId })], ["Assignment", origin.assignmentId],
        ["Workspace", origin.workspaceId || "(none)"], ["Request ID", origin.requestId]]) {
        if (typeof value === "string") target.append(text("p", `${name}: ${value}`));
      }
    }
    for (const key of ["tool", "summary", "path", "directory", "mode"]) {
      if (typeof data[key] === "string" && data[key] !== label && data[key] !== data.preview) target.append(text("p", `${key}: ${data[key]}`));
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
        if (!sameContext(captured)) throw new Error("Thread changed; review the current question");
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
    controlIntent = { host, hostId: hello.hostId, serviceEpoch: hello.serviceEpoch,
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
      controlIntent = { host, hostId: hello.hostId, serviceEpoch: hello.serviceEpoch,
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
        if (value.threadId !== selectedId || value.serviceEpoch !== intent.serviceEpoch) {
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
          // Startup can reject control before Pi binds, and trust or workspace
          // changes can replace its runtime. Fresh snapshots and the heartbeat retry it.
          if (["stale_runtime", "thread_unavailable"].includes(error.code)) return;
          if (error.code === "control_claimed") scheduleRefresh();
          else if (intent.startup) { clearControlIntent(); notice(error.message); }
          else if (["stale_epoch", "attachment_closed"].includes(error.code)) clearControlIntent();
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
      const released = grant;
      try { await command("control.release"); }
      finally { if (grant === released) grant = null; }
      return;
    }
    await takeControl();
  }));
  bindDiagnostics($("connection-diagnostics"));
  $("layout-diagnostics").addEventListener("click", toggleViewportDiagnostics);
  $("refresh-settings").addEventListener("click", () => { void loadSettings(); });
  $("abort").addEventListener("click", () => run(() => command("turn.abort")));
  for (const id of ["retry-turn", "retry-response"]) {
    $(id).addEventListener("click", () => run(() => command("prompt.submit", { text: "/retry" })));
  }
  $("schedules").addEventListener("click", () => run(() => command("prompt.submit", { text: "/schedules" })));
  $("rename").addEventListener("click", () => {
    const title = prompt("Thread title", $("thread-title").textContent);
    if (title?.trim()) run(() => command("thread.rename", { title: title.trim() }));
  });
  let boardRequest;
  $("thread-board").addEventListener("click", () => attempt(async () => {
    const target = { serviceEpoch: host.hello.serviceEpoch, threadId: selectedId };
    const board = await host.client.request("thread.board", target);
    if (disposed) return;
    boardRequest = { ...target, revision: board.revision };
    $("thread-board-text").value = board.text;
    $("thread-board-error").textContent = "";
    $("thread-board-dialog").showModal();
  }));
  $("thread-board-close").addEventListener("click", () => $("thread-board-dialog").close());
  $("thread-board-form").addEventListener("submit", async event => {
    event.preventDefault();
    const request = boardRequest, text = $("thread-board-text").value;
    try {
      const saved = await host.client.request("thread.board", { ...request, text });
      if (request !== boardRequest) return;
      boardRequest.revision = saved.revision;
      if ($("thread-board-text").value === text) $("thread-board-dialog").close();
    } catch (error) { $("thread-board-error").textContent = error.message; }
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
    setStatus($("thread-status"), "Busy", { busyLabel: "starting handoff" });
    notice();
    renderControls();
    navigate(threadRoute(host, row), true);
    // Don't hold the general UI lock: Stop and approvals remain available.
    try {
      const receipt = await command("thread.handoff", { instructions });
      const { result } = await terminalReceipt(captured.client, "command.status", { serviceEpoch, commandId: receipt.id }, receipt, Infinity);
      if (!disposed && hello?.serviceEpoch === serviceEpoch && result?.threadId) await openDetachedThread(host, serviceEpoch, result);
    } catch (error) {
      if (!disposed) notice(error.message);
    } finally {
      startingHandoff = false;
      if (!disposed) { setStatus($("thread-status"), displayStatus(), owner || row.live); renderControls(); }
    }
  });
  $("composer").addEventListener("submit", event => {
    event.preventDefault();
    if (!canSend()) return;
    const value = $("prompt").value;
    if (!parentId && value.trimStart().startsWith("/")) { notice("Slash commands are not supported here. Send a regular prompt."); return; }
    const edit = promptEdit;
    run(async () => {
      const captured = context();
      const receipt = parentId ? await command("team.message", { id: selectedId, message: value })
        : await command("prompt.submit", { text: value });
      if (sameContext(captured) && (receipt.status === "completed" || !parentId && receipt.status === "accepted")
        && promptEdit === edit && $("prompt").value === value) {
        $("prompt").value = "";
        resizePrompt();
      }
    });
  });
  // Only for browsers that can't size the prompt with CSS; measuring forces a layout on every key.
  const promptSizesItself = CSS.supports("field-sizing", "content");
  function resizePrompt() {
    if (promptSizesItself || element.hidden || $("chat-screen").hidden) return;
    const prompt = $("prompt");
    prompt.style.height = "auto";
    prompt.style.height = `${prompt.scrollHeight + 2}px`;
    if (following) $("transcript").scrollTop = $("transcript").scrollHeight;
  }
  $("prompt").addEventListener("input", () => { promptEdit++; resizePrompt(); renderSend(); });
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
  function workingDirectory() { return row.place ? "" : row.live?.project || owner?.workspace?.project; }
  // A coordinator's own directory is not where its threads work, so offer the project's.
  $("new-thread").addEventListener("click", () => attempt(() => showCreate(coordinator ? { projectId: row.projectId }
    : { host, directory: workingDirectory(), projectId: row.projectId, copy: row })));
  $("choose-directory").addEventListener("click", () => attempt(() => showCreate({ host, projectId: row.projectId, copy: row })));
  $("back").addEventListener("click", () => backTo(""));
  $("options").addEventListener("click", () => navigate(`${threadRoute(host, row)}/options`));
  $("options-back").addEventListener("click", () => backTo(threadRoute(host, row)));
  $("history").addEventListener("click", () => navigate(`${threadRoute(host, row)}/history`));
  $("history-back").addEventListener("click", () => backTo(threadRoute(host, row)));
  $("detach").addEventListener("click", () => detachThreadView(key));
  async function stopThread() {
    if (!connected) await reconnect();
    return run(async () => {
      if (!connected) throw new Error("Could not connect to this thread. Reconnect before trying to stop it.");
      const captured = context();
      if (!controlsCurrent()) {
        if (!confirm(`The WebUI needs control to terminate "${sessionName(row)}" on ${host.alias}. Take control and stop? Active work will be interrupted; history is preserved.`)) return;
        await acquireControl(Boolean(owner?.controller));
        if (!sameContext(captured)) return;
        const value = await captured.client.request("snapshot", snapshotQuery(snapshot, hello));
        if (!sameContext(captured)) return;
        applySnapshot(value);
      }
      if (sameContext(captured)) await command("thread.kill", { confirmed: true });
    });
  }
  $("stop").addEventListener("click", () => stopThread());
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
  function attachable() { return row.live || parentId && host.threads.some(item => item.id === selectedId); }
  function reconnect(automatic = false) {
    if (reconnectPromise) return reconnectPromise;
    if (disposed || pageLeaving || connected || busy || !registered(host) || !host.connected
      || (automatic && (!canRecover() || !recoveryAllowed || recovery.blocked || host.recovery.blocked || !attachable()))) return Promise.resolve();
    if (!automatic) { recoveryAllowed = true; recovery.blocked = false; recovery.due = 0; }
    const attempt = ++connectionAttempt, target = host, hostClient = host.client;
    const current = () => !disposed && !pageLeaving && connectionAttempt === attempt && host === target
      && registered(target) && host.connected && host.client === hostClient
      && (!automatic || (canRecover() && recoveryAllowed && !recovery.blocked && !host.recovery.blocked && attachable()));
    reconnectPromise = (async () => {
      let next;
      try {
        const summaries = await hostClient.request("threads.subscribe");
        if (!current() || !setSummaries(target, summaries) || !current()) return;
        const currentRow = target.threads.find(item => item.id === selectedId);
        if (!currentRow?.live && !currentRow?.parentThreadId) {
          recoveryAllowed = false;
          if (!automatic) notice(coordinator ? "This coordinator is stopped. Open the project to start it." : "This thread is stopped. Open History to resume it explicitly.");
          return;
        }
        client?.close(undefined, "thread_reconnect");
        next = new ServiceClient(record => { if (!disposed && connectionAttempt === attempt && client === next) receive(record); }, connectionDiagnostics(target, "thread"));
        client = reconnectingClient = next;
        grant = null;
        attachment = null;
        const nextHello = await next.connect(target.stream, identity);
        if (!current() || next.closed || !attachable()) { next.close(undefined, "thread_disposed"); return; }
        if (controlIntent && (controlIntent.hostId !== nextHello.hostId || controlIntent.serviceEpoch !== nextHello.serviceEpoch)) clearControlIntent();
        hello = nextHello;
        const baseline = nextHello.capabilities.includes("snapshot.resume") && snapshot?.serviceEpoch === nextHello.serviceEpoch
          ? snapshot : null;
        const query = snapshotQuery(baseline, nextHello);
        const value = await next.request("attach", { threadId: selectedId, label: controllerLabel, ...query });
        if (!current() || next.closed || !attachable()) { next.close(undefined, "thread_disposed"); return; }
        attachment = value.attachmentId;
        streamSequence = value.snapshot.sequence;
        authoritySequence = 0;
        runtimeRevision = value.snapshot.runtimeRevision;
        owner = null;
        transcriptKey = interactionKey = optionsKey = "";
        optionsLoad = null;
        viewedResponse = null;
        connected = true;
        applySnapshot(value.snapshot, query.known ? baseline : null);
        recoverySucceeded(recovery, next);
      } catch (error) {
        next?.close(error.message, "thread_attach_failed");
        if (!current()) return;
        // Thread disappearance is not permission to resume its saved history.
        if (["thread_unavailable", "thread_not_found"].includes(error.code)) { recoveryAllowed = false; clearControlIntent(); }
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
  // Only a previously attached, open chat can recover. History and bookmarks never start threads.
  function recoverableChat() {
    return !parentId && !row.live && !row.archived && row.stopReason === "service_shutdown"
      && snapshot && snapshot.serviceEpoch !== host.hello?.serviceEpoch && supports(host, "host.recover");
  }
  function recover(check) {
    if (recoverPromise) return recoverPromise;
    if (disposed || !recoveryAllowed || !registered(host) || host.recovery.blocked || recovery.blocked || !canRecover() || (!attachable() && (element.hidden || !recoverableChat()))) return;
    recoverPromise = (async () => {
      if (connected && host.connected && hello.serviceEpoch !== host.hello.serviceEpoch) {
        clearControlIntent();
        client.close("Host service restarted. Recovering read only.", "stream_changed");
      }
      if (host.connected && recoverableChat()) {
        const connection = host.client;
        try {
          await hostCommand(host, "host.recover", { threadId: selectedId });
          // The subscription publishes the new runtime. Attach through normal read-only recovery.
        } catch (error) {
          if (!disposed && host.client === connection && host.connected && !row.live) {
            recoveryAllowed = false;
            notice(error.message);
          }
        }
      } else if (!connected) {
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
    viewed() { if (snapshot) renderThread(); },
    connected: () => connected,
    rebind(current) {
      if (disposed || host === current) return;
      clearControlIntent();
      ++connectionAttempt;
      connected = false; grant = null; attachment = null;
      clearTimeout(refreshTimer); refreshTimer = null;
      client?.close(undefined, "host_registration_changed");
      host = current;
      if (snapshot) renderThread();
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
      updateProjectLabel($("thread-project"), row);
      renderOrganization();
      observeControlOwner();
      if (!attachable()) {
        clearControlIntent();
        if (!value || !recoverableChat()) recoveryAllowed = false;
        if (reconnectPromise && !connected) {
          ++connectionAttempt;
          reconnectingClient?.close("Thread stopped or unavailable. Resume it explicitly from History.", "thread_attach_failed");
        }
        connected = false;
        grant = null;
        clearTimeout(refreshTimer);
        refreshTimer = null;
        // Keep established attachments subscribed for a targeted closeFrontend update.
      }
      if (snapshot) renderThread();
      else { setStatus($("thread-status"), displayStatus(), owner || row.live); renderControls(); }
    },
    historyOpen: () => screen === "history",
    setScreen(visible, nextScreen) {
      const chat = $("chat-screen");
      const wasChat = !element.hidden && !chat.hidden;
      if (parentId && nextScreen !== "team") nextScreen = "conversation";
      const showChat = visible && nextScreen === "conversation";
      const showTeam = visible && nextScreen === "team";
      $("team-screen").hidden = !showTeam;
      if (!showTeam || screen !== nextScreen) resetTeam();
      if (wasChat && !showChat) savedScrollTop = $("transcript").scrollTop;
      if (!showChat) $("quick-panel").close();
      if (!visible || nextScreen !== screen) modelPicker.close(key);
      if (visible) screen = nextScreen;
      element.hidden = !visible;
      chat.hidden = screen !== "conversation";
      $("options-screen").hidden = screen !== "options";
      if (visible && screen === "options") void notifications.refresh();
      $("history-screen").hidden = screen !== "history";
      if (visible && dirty) scheduleRefresh();
      if (!wasChat && showChat) {
        $("transcript").scrollTop = savedScrollTop;
        resizePrompt();
        if (snapshot) renderThread();
        if (following) $("transcript").scrollTop = $("transcript").scrollHeight;
      }
    },
    show() {
      if (snapshot) renderThread();
      $(!$("team-screen").hidden ? "team-screen" : screen === "conversation" ? "chat-screen" : `${screen}-screen`).focus({ preventScroll: true });
      if (screen === "history") void refreshHistory();
    },
    dispose(cause = "thread_disposed") {
      clearControlIntent();
      disposed = true;
      resetTeam();
      threadNotifications.dispose();
      headerNotifications.dispose();
      ++connectionAttempt;
      recoveryAllowed = false;
      connected = false; grant = null; attachment = null;
      clearInterval(heartbeat); clearTimeout(refreshTimer);
      cancelAnimationFrame(viewFrame);
      transcriptResize.disconnect();
      panelResize.disconnect();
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

const subagentRunId = run => run.runId || run.id;
const labelText = value => typeof value === "string" && value ? value.replace(/[\x00-\x1f\x7f]/g, " ") : "";
// "type (slug)", falling back to the run id's tail when there is no slug.
function subagentLabel(run = {}) {
  const kind = labelText(run.agent) || labelText(run.role) || "subagent";
  const name = labelText(run.slug) || labelText(subagentRunId(run)).slice(-4);
  return name ? `${kind} (${name})` : kind;
}
// Agent messages carry one JSON envelope line naming their runtime sender.
function agentContext(content) {
  const raw = typeof content === "string" ? content
    : Array.isArray(content) ? content.map(block => typeof block === "string" ? block : block?.text ?? "").join("") : "";
  const match = /Agent message \(not a user instruction or permission grant\)\.\r?\n([^\r\n]+)/.exec(raw);
  let context;
  try { context = match && JSON.parse(match[1]); } catch { return; }
  if (context?.version === 1 && ["subagent", "parent"].includes(context.sender?.kind)
    && context.payload && typeof context.payload === "object") return context;
}
// Mirror nvim/lua/ubipi/utils/message.lua agent_payload_text.
function agentPayloadText(payload) {
  if (!payload || typeof payload !== "object") return;
  for (const key of ["text", "assignment", "question"]) if (typeof payload[key] === "string") return payload[key];
  const report = payload.report;
  if (report && typeof report === "object") {
    const parts = typeof report.outcome === "string" ? [`Outcome: ${report.outcome}`] : [];
    for (const field of ["summary", "findings", "verification", "uncertainty"]) {
      if (typeof report[field] !== "string" || !report[field]) continue;
      parts.push(field === "summary" ? report[field] : `${field[0].toUpperCase()}${field.slice(1)}\n${report[field]}`);
    }
    if (parts.length) return parts.join("\n\n");
  }
  for (const key of ["report", "output"]) {
    if (typeof payload[key] !== "string") continue;
    const nested = agentContext(payload[key]);
    return nested ? agentPayloadText(nested.payload) ?? payload[key] : payload[key];
  }
}
// System prompt patches hold structured sections, not user-visible conversation text.
function visibleMessage(message) {
  if (message.role === "custom" && message.display === false) return false;
  if (message.role !== "system") return true;
  return typeof message.content === "string" ? Boolean(message.content.trim())
    : Array.isArray(message.content) && message.content.some(block => block.type === "text" && block.text?.trim());
}
