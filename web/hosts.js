const $ = id => document.getElementById(id);
const el = (tag, text = "", className = "") => {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
};
const button = (label, run, kind = "") => {
  const node = el("button", label, `button ${kind}`);
  node.type = "button";
  node.onclick = run;
  return node;
};
const group = () => el("div", "", "network-actions");
const warning = message => el("p", message, "network-warning");
const labeled = (label, input) => {
  const node = el("label", label);
  node.append(input);
  return node;
};
function input(value, onInput, type = "text") {
  const node = el("input");
  node.type = type;
  node.value = value ?? "";
  node.autocomplete = "off";
  node.addEventListener("input", () => onInput(node.value));
  return node;
}
function addressFields(origin) {
  if (!origin) return {};
  const url = new URL(origin);
  return { endpoint: url.hostname, port: Number(url.port || 443) };
}
function addressInputs(value, changed, label = "Endpoint") {
  const endpoint = input(value.endpoint, text => { value.endpoint = text.trim(); changed(); });
  endpoint.placeholder = "Hostname or IP address";
  const port = input(value.port, text => { value.port = text === "" ? undefined : Number(text); changed(); }, "number");
  port.placeholder = "8443"; port.min = "1"; port.max = "65535";
  return [labeled(label, endpoint), labeled("Port", port)];
}
const entries = status => [...status.registry.members, ...status.registry.pending].map(({ fingerprint, remote, ...host }) => ({ ...host, ...addressFields(remote) }));
const base = status => ({ group: status.registry.group, generation: status.registry.generation });
const mergeStatus = {
  merging: "Merging networks in the background. No action needed.",
  prepared: "Waiting for the other hub to confirm the merge.",
  committed: "Finishing the merge.",
  waiting: "Waiting for the merged network to sync.",
  cancelling: "Trying to stop the merge.",
  installed: "Networks merged successfully.",
  recovered: "Previous network restored.",
  failed: "Merge failed.",
  idle: "No merge in progress.",
};
const labels = { cancel: "Stop merge", complete: "Complete merge", discard: "Discard staged merge", recover: "Recover previous network" };
const refreshStates = new Set(["installed", "idle", "recovered"]);
const size = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1048576).toFixed(1)} MiB`;

function mergeActions(parent, state, request, run, changed) {
  if (!state) return;
  const message = el("p", mergeStatus[state.state] ?? state.state, "network-signal");
  if (state.message) message.textContent += " " + state.message;
  message.setAttribute("role", "status");
  parent.append(message);
  if (state.warning) parent.append(warning(state.warning));
  const actions = group();
  for (const action of state.actions) {
    if (!labels[action]) continue;
    const execute = () => run(async () => {
      const recover = action === "recover";
      const question = recover ? "Restore the previous network on this machine? Hosts already in the merged network may need to pair again."
        : `${labels[action]}?${state.warning ? `\n\n${state.warning}` : ""}`;
      if (action !== "cancel" && !confirm(question)) return;
      const method = `hub.merge.${action}`;
      let result = await request(method, { id: state.id }, 130000);
      if (recover && result.warning) {
        if (!confirm(result.warning)) return;
        result = await request(method, { id: state.id, confirmed: true }, 130000);
      }
      await changed(result);
    });
    if (action === "cancel") {
      const stop = button(labels[action], () => {
        const choices = Array.from(actions.children);
        const proceed = button("Continue merging", () => { actions.replaceChildren(...choices); stop.focus(); }, "primary");
        actions.replaceChildren(el("span", "Stop the merge?"), proceed, button(labels[action], execute, "danger"));
        proceed.focus();
      }, "quiet");
      actions.append(stop);
    } else actions.append(button(labels[action], execute, action === "discard" ? "danger" : ""));
  }
  parent.append(actions);
}

// Follow the server's precedence when recovering a network with overlapping entries.
function mergeRows(preview, winner) {
  const order = winner === preview.candidateHubs[0].hostId ? ["local", "peer"] : ["peer", "local"];
  const hosts = new Map(), projects = new Map(), addresses = new Set();
  for (const side of order) {
    for (const host of preview[side].machines) if (!hosts.has(host.hostId)) {
      hosts.set(host.hostId, { name: host.alias, side, remote: host.remote });
      addresses.add(host.remote);
    }
    for (const project of preview[side].projects) if (!projects.has(project.id)) {
      projects.set(project.id, { name: project.name, side, archived: project.archived });
    }
  }
  for (const side of order) for (const host of preview[side].pending) if (!addresses.has(host.remote)) {
    addresses.add(host.remote);
    hosts.set(`pending:${host.remote}`, { name: host.alias, side, remote: host.remote, pending: true });
  }
  return { hosts, projects };
}

export function setupHosts({ local, refresh, getProjects, storage, online }) {
  const panel = $("hub-settings"), toggle = $("manage-hub"), form = $("network-form"), note = $("network-status");
  const pairDialog = $("network-pair-dialog"), pairBody = $("network-pair-body"), pairNote = $("network-pair-status");
  const mergeNote = el("div"), metadata = el("div", "", "network-metadata"), fields = el("div"), controls = group();
  const conflictNote = el("div"), measureResults = el("div");
  measureResults.setAttribute("aria-live", "polite");
  form.append(metadata, mergeNote, conflictNote, fields, controls, measureResults);
  let status, currentMerge, draft, raw, dirty = false, conflict, busy = false, pair, loading = false;
  const request = (method, payload, timeout) => {
    const service = local();
    if (!service) throw new Error("Connect to the server serving this page first.");
    return service.client.request(method, payload, timeout);
  };
  const say = (message, error = false) => { note.textContent = message; note.classList.toggle("network-warning", error); };
  const pairSay = message => { pairNote.textContent = message; };
  function mark() {
    if (!dirty) { dirty = true; say("Unsaved host changes"); }
  }
  function showConflict() {
    conflictNote.replaceChildren();
    if (!conflict) return;
    const current = el("details");
    current.append(el("summary", "View current hub YAML"), el("pre", conflict.text));
    conflictNote.append(warning("Hosts changed on the hub. Your draft is preserved. Open the current YAML to review the differences."), current);
  }
  async function run(action) {
    if (busy) return;
    busy = true;
    form.setAttribute("aria-busy", "true");
    form.inert = true;
    try { await action(); } catch (error) {
      if (error.current) { conflict = error.current; showConflict(); }
      say(error.message, true);
    } finally { busy = false; form.inert = false; form.removeAttribute("aria-busy"); }
  }
  async function load(force = false) {
    if (loading) return;
    loading = true;
    try {
      const fresh = await request("hub.status");
      const merge = await request("hub.merge.status").catch(() => undefined);
      const redraw = force || !status || status.revision !== fresh.revision;
      if (!dirty && !raw && redraw) {
        status = fresh; draft = entries(status); conflict = undefined;
        renderFields(); showConflict();
      } else if (status.revision !== fresh.revision && (dirty || raw) && conflict?.text !== fresh.text) {
        conflict = fresh; showConflict();
      }
      if (redraw || JSON.stringify([status.problem, status.file?.problem, status.inactive, status.issue, status.active, status.mergeWaiting, status.activation])
          !== JSON.stringify([fresh.problem, fresh.file?.problem, fresh.inactive, fresh.issue, fresh.active, fresh.mergeWaiting, fresh.activation])) {
        Object.assign(status, { problem: fresh.problem, file: fresh.file, inactive: fresh.inactive, issue: fresh.issue, active: fresh.active,
          mergeWaiting: fresh.mergeWaiting, activation: fresh.activation });
        renderMetadata(); renderControls();
      }
      if (force || JSON.stringify(currentMerge) !== JSON.stringify(merge)) {
        currentMerge = merge;
        mergeNote.replaceChildren();
        if (merge?.state !== "idle") mergeActions(mergeNote, merge, request, run, async () => { await refresh(); await load(true); });
      }
    } finally { loading = false; }
  }
  async function saved(message) {
    dirty = false; raw = undefined; conflict = undefined;
    say(message);
    await refresh(); await load(true);
  }
  async function clean() {
    if (dirty || raw) throw new Error("Save or discard your draft before changing the network.");
  }
  function change(label, method, payload, question) {
    return button(label, () => run(async () => {
      await clean();
      if (!confirm(question)) return;
      say(`${label} in progress…`);
      const reply = await request(method, payload, 130000);
      if (reply.problem) throw new Error(reply.problem.message);
      await saved(reply.informed === false ? "Left the network. Remove this machine from its old hub if it is still listed there."
        : payload.action === "transfer" ? "Hub transfer committed. Keep both machines online until the destination takes over." : "Network updated.");
    }), method === "hub.leave" || payload.action === "discard" ? "danger" : "");
  }
  function editYaml(text) {
    if (dirty) { say("Save or discard the form changes before editing YAML.", true); return; }
    raw = el("textarea"); raw.spellcheck = false; raw.rows = 12; raw.value = text;
    raw.oninput = mark;
    dirty = text !== status.text;
    fields.replaceChildren(labeled("Hosts YAML", raw));
    renderControls(); raw.focus();
  }
  function renderMetadata() {
    const hub = status.registry.members.find(host => host.hub);
    const topology = el("p", `${hub.alias} is the hub · Network version ${status.registry.generation}`, "network-signal");
    metadata.replaceChildren(topology);
    if (status.issue) metadata.append(warning(status.issue));
    if (status.problem) metadata.append(warning(status.problem.message));
    if (status.inactive.length) metadata.append(warning(`Inactive project copies (kept on disk): ${status.inactive.join(", ")}`));
    const problem = status.file?.problem;
    if (!problem) return;
    const details = el("details");
    details.append(el("summary", `hosts.yaml (${problem.code}): ${problem.message}`));
    const actions = group();
    if (problem.text) {
      details.append(el("pre", problem.text));
      actions.append(button("Edit file changes as a YAML draft", () => editYaml(problem.text)));
    }
    actions.append(change("Retry file edit", "hub.file", { action: "retry" }, "Submit the current hosts.yaml edits again?"));
    if (problem.digest) actions.append(change("Discard file edit", "hub.file", { action: "discard", digest: problem.digest }, "Replace these file edits with the hub's current configuration?"));
    details.append(actions); metadata.append(details);
  }
  function renderFields() {
    if (raw) return;
    fields.replaceChildren();
    draft.forEach((host, index) => {
      const waiting = !host.hostId, own = host.hostId === status.self;
      const row = el("fieldset", "", "network-entry"), legend = el("legend", `${host.alias || "New entry"}${host.hub ? " [Hub]" : ""}${own ? " · This machine" : waiting ? " · Waiting to pair" : ""}`);
      const inputs = el("div", "", "network-inputs"), flags = group();
      inputs.append(labeled("Alias", input(host.alias, value => { host.alias = value; mark(); })),
        ...addressInputs(host, mark));
      for (const [key, label] of [["enabled", "Enabled"], ["replicate", "Replicate"]]) {
        const check = el("input"); check.type = "checkbox"; check.checked = host[key] !== false;
        check.disabled = waiting || host.hub || (own && key === "enabled");
        check.onchange = () => { host[key] = check.checked; mark(); };
        const field = el("label", "", "network-check"); field.append(check, label); flags.append(field);
      }
      const actions = group();
      if (waiting && status.file && !status.mergeWaiting) actions.append(button("Pair this endpoint", () => openPair(false, host)));
      if (!own && !host.hub) actions.append(button("Remove from list", () => { draft.splice(index, 1); mark(); renderFields(); }, "quiet"));
      if (host.hostId && !host.hub && host.enabled !== false && host.replicate !== false && !status.mergeWaiting) {
        actions.append(change("Set as hub", "hub.change", { action: "transfer", hostId: host.hostId, revision: status.revision, confirmed: true },
          `Transfer the hub to ${host.alias}? Stop coordinators first and keep both hosts online. Worker threads stay where they are.`));
      }
      row.append(legend, inputs, flags, actions); fields.append(row);
    });
    fields.append(button("Add waiting entry", () => { draft.push({ alias: "" }); mark(); renderFields(); fields.lastElementChild.previousElementSibling.querySelector("input").focus(); }, "quiet"));
  }
  function renderControls() {
    const submit = el("button", "Save changes", "button primary"); submit.type = "submit";
    controls.replaceChildren(submit, button("Discard draft and reload", () => run(async () => {
      if (dirty && !confirm("Discard your unsaved host changes?")) return;
      await saved("");
    }), "quiet"));
    if (raw) return;
    controls.append(button("Edit as YAML", () => editYaml(status.text)));
    if (status.file && !status.mergeWaiting) controls.append(button("Add host", () => openPair(false)), button("Receive pairing", () => openPair(true)));
    else if (!status.file) controls.append(el("span", "This separate service profile cannot merge networks.", "muted"));
    if (status.activation && status.issue && status.hub !== status.self && !status.mergeWaiting) {
      controls.append(change("Recover hub from local replica", "hub.change", { action: "recover", hostId: status.self, revision: status.revision,
        activation: status.activation, confirmed: true }, "Unsynced changes on the old hub are not in this replica. Recover the hub here?"));
    }
    if (status.registry.members.length > 1 && !status.mergeWaiting) {
      if (status.hub !== status.self || status.problem?.code === "identity") controls.append(change("Leave network", "hub.leave", { revision: status.revision, confirmed: true },
        "Start a network of one here? Threads and workspaces stay. Project copies become inactive. If the old hub is offline, remove this machine there later."));
      else controls.append(el("span", "To leave, first set another host as hub.", "muted"));
    }
    controls.append(button("Measure project storage", () => {
      const projects = getProjects(), select = el("select"), results = el("div");
      measureResults.replaceChildren(labeled("Project to measure", select), results);
      select.add(new Option(projects.length ? "Choose a project" : "No projects available", ""));
      for (const project of projects) select.add(new Option(`${project.name ?? project.id}${project.archived ? " (archived)" : ""}`, project.id));
      select.onchange = () => {
        results.replaceChildren();
        if (!select.value) return;
        for (const host of status.registry.members) {
          const line = el("p", `${host.alias}: Measuring…`);
          results.append(line);
          Promise.resolve().then(() => storage(host.hostId, select.value)).then(value => {
            line.textContent = value ? `${host.alias}: ${value.replication} · Settings and instructions ${size(value.settings)} · Memory ${size(value.memory)} · Coordinator history ${size(value.history)} · Managed repositories ${size(value.bytes)}` : `${host.alias}: Offline`;
          }, error => { line.textContent = `${host.alias}: ${error.message}`; });
        }
      };
      select.focus();
    }));
  }
  form.onsubmit = event => {
    event.preventDefault();
    return run(async () => {
      if (!status) return;
      const removed = status.registry.members.filter(member => !draft.some(row => row.hostId === member.hostId));
      if (!raw && removed.length && !confirm(`Remove ${removed.map(host => host.alias).join(", ")} from the network? Local files stay on their machines.`)) return;
      const text = raw?.value;
      say("Saving hosts…");
      const result = await request("hub.edit", raw ? { text } : { base: base(status), hosts: draft.map(host => ({ ...host, alias: host.alias.trim(), endpoint: host.endpoint || undefined })) });
      if (raw && raw.value !== text) { conflict = result; showConflict(); say("Submitted YAML saved. Review the current version before saving newer edits."); return; }
      await saved("Hosts saved.");
    });
  };
  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) void run(() => load(true));
  };
  setInterval(() => {
    if (!panel.hidden && !busy && online() && local()) void load().catch(error => say(error.message, true));
  }, 3000);

  function openPair(receive, host) {
    if (dirty || raw || busy) { say("Save or discard your draft before pairing.", true); return; }
    pair = { receive, target: { endpoint: host?.endpoint, port: host?.port }, status, hostRenames: Object.create(null), projectRenames: Object.create(null), busy: false };
    $("network-pair-close").textContent = "Close";
    $("network-pair-title").textContent = receive ? "Receive pairing" : "Add host";
    pairSay(""); renderPair(); pairDialog.showModal();
  }
  async function pairRun(action) {
    const session = pair;
    if (!session || session.busy) return;
    session.busy = true;
    pairBody.inert = true;
    pairSay("Working…");
    try { await action(session); pairSay(""); }
    catch (error) { pairSay(error.message); }
    finally { session.busy = false; pairBody.inert = false; }
  }
  function acceptPair(session, result) {
    session.attempt = result;
    if (result.preview && !session.preview) {
      session.preview = result.preview;
      session.winner = undefined;
    }
    renderPair();
  }
  async function cancelPair() {
    if (pair?.busy) return;
    const attempt = pair?.attempt;
    if (attempt && !pair.merge && attempt.state !== "failed" && !(pair.receive && attempt.state === "paired")) {
      await pairRun(async () => { await request("peer.pair.cancel", { id: attempt.id }); pairDialog.close(); });
    } else pairDialog.close();
  }
  pairDialog.addEventListener("cancel", event => { event.preventDefault(); void cancelPair(); });
  $("network-pair-close").onclick = cancelPair;
  pairDialog.addEventListener("close", () => { pair = undefined; });
  function renderPair() {
    const session = pair, attempt = session.attempt;
    const focusKey = document.activeElement?.dataset?.networkFocus;
    pairBody.replaceChildren();
    if (session.merge) {
      const { state } = session.merge;
      const finished = refreshStates.has(state) || state === "failed";
      $("network-pair-close").textContent = finished ? "Close" : "Continue in background";
      mergeActions(pairBody, finished ? { ...session.merge, actions: [] } : session.merge, request, pairRun, async result => {
        session.merge = result; renderPair(); await refresh(); await load(true);
      });
      if (state === "installed") pairBody.append(el("p", "Hub: " + session.hubName));
      return;
    }
    if (attempt?.state === "paired" && session.preview) {
      renderPlan(session);
    } else if (attempt?.state === "compare") {
      pairBody.append(el("p", "Compare this code with the other machine before confirming."), el("output", attempt.code, "network-code"),
        el("p", `Presented host ID: ${attempt.hostId}`));
      if (session.receive) pairBody.append(el("p", `Claimed hub: ${attempt.claimedAlias} · ${attempt.claimedEndpoint}`),
        el("p", `Your network: ${attempt.networkNames.join(", ")}`), warning(attempt.consequence));
      else pairBody.append(el("p", `Dialed address: ${attempt.endpoint}`));
      pairBody.append(button("Codes match", () => pairRun(async () => {
        if (!confirm("Confirm only if both machines show the same code.")) return;
        acceptPair(session, await request("peer.pair.confirm", { id: attempt.id, code: attempt.code }));
      }), "primary"), button("Decline pairing", cancelPair));
    } else if (attempt && attempt.state !== "failed") {
      pairBody.append(el("p", attempt.state === "paired" ? "Code confirmed. The other side can now preview and confirm the merge."
        : attempt.state === "confirmed" ? "Confirmed here. Waiting for the other machine or the merge preview."
        : session.receive ? "Ready to receive. Choose Add host on the other machine." : "Waiting for a code. Choose Receive pairing on the other machine."));
    } else {
      if (attempt?.message) pairBody.append(warning(attempt.message));
      pairBody.append(el("p", "Adding a host merges both networks. To add only that machine, first use Leave network there."));
      const own = session.status.registry.members.find(host => host.hostId === session.status.self);
      if (!own?.remote) {
        const urls = local()?.hello.network?.urls ?? [];
        session.address ??= addressFields(urls[0]);
        pairBody.append(el("p", "Set an endpoint the other network can reach before pairing."), el("p", `Listener addresses: ${urls.join(", ") || "not reported"}`, "muted"),
          ...addressInputs(session.address, () => {}, "This machine's endpoint"), button("Save endpoint", () => pairRun(async () => {
            const hosts = entries(session.status);
            Object.assign(hosts.find(host => host.hostId === session.status.self), session.address);
            await request("hub.edit", { base: base(session.status), hosts });
            session.status = await request("hub.status");
            renderPair(); await refresh(); await load(true);
          }), "primary"));
      } else {
        if (!session.receive) pairBody.append(...addressInputs(session.target, () => {}, "Other machine's endpoint"));
        else pairBody.append(el("p", `Receive at ${own.remote}`));
        pairBody.append(button(session.receive ? "Arm Receive pairing" : "Dial host", () => pairRun(async () => {
          session.preview = undefined;
          session.hostRenames = Object.create(null); session.projectRenames = Object.create(null);
          acceptPair(session, await request("peer.pair.start", session.receive ? { receive: true }
            : { receive: false, endpoint: session.target.endpoint, port: session.target.port ?? 8443 }));
        }), "primary"));
      }
    }
    if (focusKey) Array.from(pairBody.querySelectorAll("[data-network-focus]")).find(node => node.dataset.networkFocus === focusKey)?.focus();
  }
  function renderPlan(session) {
    const { preview, winner, hostRenames, projectRenames, attempt } = session;
    const networks = el("div", "", "network-preview");
    for (const [key, title] of [["local", "Your network"], ["peer", "Other network"]]) {
      const section = el("section"), side = preview[key];
      section.append(el("h3", title));
      for (const host of side.machines) section.append(el("p", `${host.alias}${host.hub ? " [Hub]" : ""} · ${host.remote ?? "address not set"}`));
      for (const host of side.pending) section.append(el("p", `${host.alias} · ${host.remote} (waiting)`));
      section.append(el("h4", "Projects"));
      for (const project of side.projects) section.append(el("p", `${project.name ?? project.id}${project.archived ? " (archived)" : ""}`));
      if (!side.projects.length) section.append(el("p", "No projects", "muted"));
      networks.append(section);
    }
    const hubs = el("fieldset", "", "network-entry network-hubs");
    hubs.append(el("legend", "Which hub should the merged network use?"));
    for (const [i, candidate] of preview.candidateHubs.entries()) {
      const radio = el("input");
      radio.type = "radio"; radio.name = "hub"; radio.value = candidate.hostId;
      radio.dataset.networkFocus = candidate.hostId;
      radio.checked = winner === candidate.hostId;
      radio.onchange = () => {
        session.winner = candidate.hostId;
        session.hostRenames = Object.create(null); session.projectRenames = Object.create(null);
        renderPair();
      };
      const label = el("label", "", "network-check");
      const action = i === 0 ? "Keep this network's hub" : "Follow the other network's hub";
      label.append(radio, el("span", `${action} (${candidate.alias})`));
      hubs.append(label);
    }
    pairBody.append(hubs, el("p", "Either choice merges all machines and projects from both networks."), networks);
    if (!winner) return;
    const hub = preview.candidateHubs.find(candidate => candidate.hostId === winner);
    for (const same of preview.sharedProjects) pairBody.append(warning(`Same project ID: ${same.localName ?? same.id} / ${same.peerName ?? same.id}. The selected hub keeps its copy; the other copy is backed up.`));
    const losing = winner === preview.candidateHubs[0].hostId ? "peer" : "local";
    const blockers = preview.blockers.filter(blocker => blocker.code !== "running_coordinators" || blocker.side === losing);
    for (const blocker of blockers) pairBody.append(warning(blocker.message));
    const rows = mergeRows(preview, winner);
    const validate = (items, renames, normalize) => {
      const counts = new Map();
      for (const [id, item] of items) {
        const name = normalize((renames[id] ?? item.name ?? "").trim());
        counts.set(name, 1 + (counts.get(name) ?? 0));
      }
      return id => {
        const name = normalize((renames[id] ?? items.get(id).name ?? "").trim());
        return name === "" || counts.get(name) > 1;
      };
    };
    const hostKey = value => value, projectKey = value => value.normalize().toLowerCase();
    const fields = [];
    function rename(items, renames, key, label) {
      const original = validate(items, Object.create(null), key);
      for (const [id, item] of items) {
        if (!original(id) && !Object.hasOwn(renames, id)) continue;
        const entry = input(renames[id] ?? item.name, value => { renames[id] = value.trim(); update(); });
        fields.push({ id, entry, type: label });
        pairBody.append(labeled(`${label} “${item.name ?? id}” (${item.side === "local" ? "your" : "other"} network${item.pending ? ", waiting" : item.archived ? ", archived" : ""})`, entry));
      }
    }
    rename(rows.hosts, hostRenames, hostKey, "Host alias");
    rename(rows.projects, projectRenames, projectKey, "Project name");
    const merge = button("Add host", () => pairRun(async () => {
      if (!confirm(`Merge all listed machines and projects using ${hostRenames[winner] || hub.alias} as hub? All machines in both networks can control each other. Worker threads stay on their machines.`)) return;
      session.hubName = hostRenames[winner] || hub.alias;
      session.merge = await request("hub.merge.start", { id: attempt.id, winner, hostRenames, projectRenames,
        localGeneration: preview.local.generation, peerGeneration: preview.peer.generation, confirmed: true });
      renderPair();
    }), "primary");
    const instructions = el("p", "", "network-warning"); instructions.setAttribute("role", "status");
    function update() {
      const hostClash = validate(rows.hosts, hostRenames, hostKey), projectClash = validate(rows.projects, projectRenames, projectKey);
      const clashes = [...rows.hosts.keys()].some(hostClash) || [...rows.projects.keys()].some(projectClash);
      for (const { id, entry, type } of fields) entry.setAttribute("aria-invalid", String((type === "Host alias" ? hostClash : projectClash)(id)));
      instructions.textContent = clashes ? "Give hosts and projects with clashing names distinct names." : "";
      merge.disabled = clashes || blockers.length > 0;
    }
    pairBody.append(instructions, merge); update();
    // A newly typed name can clash with a previously unique row; editing this field still resolves it.
  }
  let pollingPair = false;
  setInterval(async () => {
    const session = pair, attempt = session?.attempt;
    if (!session || !attempt || session.busy || pollingPair || !local()) return;
    const merge = session.merge;
    if (merge && ["installed", "failed", "idle", "recovered"].includes(merge.state)) return;
    if (!merge && (attempt.state === "failed" || session.receive && attempt.state === "paired")) return;
    pollingPair = true;
    try {
      const result = await request(merge ? "hub.merge.status" : "peer.pair.status", { id: attempt.id });
      if (pair !== session || session.busy || session.attempt !== attempt || session.merge !== merge) return;
      if (JSON.stringify(result) === JSON.stringify(merge ?? attempt)) return;
      if (merge) {
        session.merge = result; renderPair();
        if (refreshStates.has(result.state)) { await refresh(); await load(true); }
      } else acceptPair(session, result);
    } catch (error) { if (pair === session && !session.busy) pairSay(error.message); }
    finally { pollingPair = false; }
  }, 1000);
}
