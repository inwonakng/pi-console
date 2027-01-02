// Project changes on the hub. Every edit quotes the revision it is based on.
const $ = id => document.getElementById(id);

// Matches the host palette (server/src/project-store.ts).
const projectPalette = [["Rosewater", "#f2d5cf"], ["Flamingo", "#eebebe"], ["Pink", "#f4b8e4"], ["Mauve", "#ca9ee6"],
  ["Maroon", "#ea999c"], ["Peach", "#ef9f76"], ["Yellow", "#e5c890"], ["Green", "#a6d189"], ["Teal", "#81c8be"],
  ["Sky", "#99d1db"], ["Sapphire", "#85c1dc"], ["Blue", "#8caaee"], ["Lavender", "#babbf1"]];
export const projectName = project => project.name || "Unreadable project";
// Problems the hub reports for a project, one text each.
export const projectProblems = project => [...(project.error ? [project.error] : []),
  ...(project.hostErrors || []).map(({ hostAlias, error }) => `${hostAlias}: ${error}`),
  ...(project.memoryErrors || []).map(error => `Memory: ${error}`)];
// Mirror nvim/lua/ubipi/utils/message.lua project_message_label.
export function projectMessageLabel(details) {
  if (details.from !== "thread") return "Coordinator";
  const name = `${details.name || "thread"} · ${details.host || "unknown host"}`;
  return details.summary ? `Summary of your conversation in ${name}` : `Report from ${name} · ${details.outcome || "unknown outcome"}`;
}

const settingsOf = ({ name, color, merge, review = "auto", delivery = "ask", tools, repos }) => ({ name, color, merge, review, delivery, tools, repos });
const toolList = text => text.split(/[,\s]+/).filter(Boolean);
const element = (tag, className = "") => Object.assign(document.createElement(tag), { className });
function action(label, run, className = "button quiet") {
  const button = element("button", className);
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", run);
  return button;
}
function labelled(text, field) {
  const label = element("label");
  label.append(text, field);
  return label;
}

function settingsForm(settings, suggestions, hosts, directories) {
  const name = $("project-name"), merge = $("project-merge"), review = $("project-review"), delivery = $("project-delivery"), tools = $("project-tools"), picker = $("project-tool-picker");
  name.value = settings.name;
  merge.value = settings.merge;
  review.value = settings.review ?? "auto";
  delivery.value = settings.delivery ?? "ask";
  tools.value = settings.tools.join(", ");
  const color = element("input", "project-custom-color");
  color.type = "color";
  color.setAttribute("aria-label", "Custom color");
  color.value = settings.color;
  function markColor() {
    for (const swatch of swatches) swatch.setAttribute("aria-pressed", String(swatch.value === color.value));
  }
  const swatches = projectPalette.map(([label, hex]) => {
    const swatch = action("", () => { color.value = hex; markColor(); }, "project-swatch");
    swatch.value = hex;
    swatch.style.setProperty("--swatch", hex);
    swatch.setAttribute("aria-label", label);
    swatch.title = label + " " + hex;
    return swatch;
  });
  color.oninput = markColor;
  markColor();
  $("project-colors").replaceChildren(...swatches, color);
  function toolOptions() {
    picker.replaceChildren(new Option("Add a tool…", ""));
    const first = toolList(tools.value)[0];
    for (const prefix of ["+", "-", ""]) {
      if (first && Boolean(prefix) !== /^[+-]/.test(first)) continue;
      const group = element("optgroup");
      group.label = prefix === "+" ? "Enable" : prefix ? "Disable" : "Only use listed tools";
      for (const [key, description] of Object.entries(suggestions)) group.append(new Option(key + " · " + description, prefix + key));
      picker.append(group);
    }
  }
  tools.oninput = toolOptions;
  picker.onchange = () => {
    if (!picker.value) return;
    const plain = value => value.replace(/^[+-]/, "");
    tools.value = [...toolList(tools.value).filter(t => plain(t) !== plain(picker.value)), picker.value].join(", ");
    toolOptions();
  };
  toolOptions();
  const repos = $("project-repos");
  repos.replaceChildren();
  let listId = 0;
  const resolving = new Set();
  function addRepo(repo, detect = false) {
    const url = typeof repo === "string" ? repo : repo.url;
    const alias = element("input", "project-alias"), description = element("input", "project-description");
    alias.value = repo.name ?? "";
    alias.maxLength = 128;
    description.value = repo.description ?? "";
    description.maxLength = 512;
    description.placeholder = "Which tasks belong here?";
    const section = element("section", "project-repo"), heading = element("div", "dialog-heading"), title = element("h3");
    title.textContent = "Repository";
    heading.append(title, action("Remove", () => section.remove()));
    const remote = element("input");
    remote.className = "project-remote";
    function suggestName() {
      if (!alias.value.trim()) alias.value = remote.value.trim().replace(/\/+$/, "").split(/[/:]/).pop().replace(/\.git$/, "")
        .replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 128);
    }
    remote.onchange = suggestName;
    remote.value = url;
    suggestName();
    remote.placeholder = "Git remote URL";
    remote.spellcheck = false;
    remote.autocapitalize = "off";
    section.append(heading);
    let focus = remote;
    if (detect) {
      const row = element("div", "project-checkout");
      const owner = element("select"), input = element("input"), list = element("datalist"), status = element("p", "muted");
      for (const { alias, id } of hosts) owner.append(new Option(alias + " · " + id.slice(0, 8), id));
      focus = input;
      list.id = "project-paths-" + ++listId;
      input.setAttribute("list", list.id);
      input.autocomplete = "off";
      input.autocapitalize = "off";
      input.spellcheck = false;
      input.placeholder = "~/ or absolute path";
      remote.readOnly = true;
      status.setAttribute("role", "status");
      let timer, generation = 0;
      function refresh(detect) {
        clearTimeout(timer);
        list.replaceChildren();
        status.textContent = "";
        remote.value = "";
        const value = input.value.trim(), mine = ++generation;
        const current = () => generation === mine && row.isConnected && !$("project-fields").hidden;
        if (!value || !owner.value) return;
        const split = value.lastIndexOf("/") + 1;
        const lookup = async () => {
          if (!current()) return;
          try {
            if (detect) {
              const page = await directories(owner.value, { path: value, origin: true });
              if (!current()) return;
              input.value = page.path;
              if (page.origin) { remote.value = page.origin; suggestName(); }
              else status.textContent = "No usable origin found. Choose another directory or add a remote URL.";
              return;
            }
            const parent = value === "~" ? "~" : value.slice(0, split);
            if (!parent) return;
            let offset;
            do {
              const page = await directories(owner.value, { path: parent, offset });
              if (!current()) return;
              for (const entry of page.entries) {
                const leaf = entry.slice(entry.lastIndexOf("/") + 1);
                if (value === "~" || leaf.startsWith(value.slice(split))) list.append(new Option(entry, (value === "~" ? "~/" : parent) + leaf));
                if (list.children.length >= 20) return;
              }
              offset = page.nextOffset;
            } while (offset != null);
          } catch (error) { if (current()) status.textContent = error.message; }
        };
        if (detect) {
          // A click on Save can also be what commits the directory input.
          const pending = lookup();
          resolving.add(pending);
          pending.finally(() => resolving.delete(pending));
        } else timer = setTimeout(lookup, 180);
      }
      input.oninput = () => refresh(false);
      owner.onchange = input.onchange = () => refresh(true);
      row.append(labelled("Read origin on", owner), labelled("Existing checkout directory", input), list, status);
      section.append(row);
    }
    section.append(labelled("Git remote", remote), labelled("Repository name", alias), labelled("Description", description));
    repos.append(section);
    return focus;
  }
  for (const url of settings.repos) addRepo(url);
  $("project-add-repo").onclick = () => addRepo("").focus();
  $("project-add-local").onclick = () => addRepo("", true).focus();
  const collect = () => ({ name: name.value.trim(), color: color.value, merge: merge.value, review: review.value, delivery: delivery.value, tools: toolList(tools.value),
    repos: [...repos.children].map(section => {
      const remote = section.querySelector(".project-remote").value.trim();
      if (!remote) throw new Error("Enter a Git remote or choose a checkout with a usable origin.");
      const name = section.querySelector(".project-alias").value.trim();
      if (!name) throw new Error("Enter a repository name.");
      return { name, url: remote, description: section.querySelector(".project-description").value.trim() };
    }) });
  return { collect, async resolve() { await Promise.all(resolving); return collect(); } };
}

// `request` sends to the hub with the given host ID, or to the current hub.
export function setupProjects({ request, toast, hosts, directories, storage }) {
  async function change(projectId, fields, hubId) {
    const { revision } = await request("project.read", { projectId }, hubId);
    await request("project.edit", { ...fields, projectId, expectedRevision: revision }, hubId);
  }

  // `opening` tells one opening of the dialog from the next, so a late reply finds only its own.
  let opening = 0, submitted, createHub;
  function showCreate(hubId) {
    opening++;
    createHub = hubId;
    $("project-create-submit").disabled = false;
    $("project-create-form").reset();
    $("project-create-status").textContent = "";
    $("project-create-dialog").showModal();
  }
  $("project-create-cancel").addEventListener("click", () => $("project-create-dialog").close());
  $("project-create-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (submitted === opening) return;
    const mine = submitted = opening, current = () => opening === mine && $("project-create-dialog").open;
    const name = $("project-create-name").value.trim();
    const status = message => { if (current()) $("project-create-status").textContent = message; };
    $("project-create-submit").disabled = true;
    status("Creating…");
    try {
      await request("project.edit", { action: "create", name }, createHub);
      if (current()) $("project-create-dialog").close();
      toast(`Project ${name} created. Add repositories in Project settings.`);
    } catch (error) {
      const message = error.delivery === "uncertain" ? "The connection was lost. Check whether the project appears before trying again." : error.message;
      status(message);
      if (!current()) toast(`Project ${name} was not created: ${message}`);
    } finally {
      if (submitted === mine) submitted = undefined;
      if (opening === mine) $("project-create-submit").disabled = false;
    }
  });

  const drafts = new Map();
  const blank = $("project-settings").cloneNode(true);
  let shown;
  const read = edit => request("project.read", { projectId: edit.id, editor: edit.settings }, edit.hubId);
  const convert = (edit, draft) => request("project.settings", { draft }, edit.hubId);
  const instructions = text => text.replace(/\r\n?/g, "\n").trimEnd();
  const fields = (edit, project) => edit.settings ? settingsOf(project) : { instructions: instructions(project.instructions) };
  const changes = (base, value) => Object.fromEntries(Object.entries(value).filter(([key, v]) => JSON.stringify(v) !== JSON.stringify(base[key])));
  const matches = (base, value) => !Object.keys(changes(base, value)).length;
  function dirty(edit) {
    if (!edit.base) return false;
    if (!edit.settings) return instructions(edit.text) !== instructions(edit.base.instructions);
    if (edit.raw) return true;
    try { return !matches(edit.base, edit.form.collect()); } catch { return true; }
  }
  function render(edit) {
    if (shown !== edit) return;
    const busy = !edit.base || edit.sending;
    $("project-settings").disabled = busy;
    $("project-fields").hidden = edit.raw;
    $("project-yaml").hidden = !edit.raw;
    $("project-yaml-toggle").textContent = edit.raw ? "Show form" : "Edit as YAML";
    const label = $("project-settings").querySelector("label");
    label.htmlFor = edit.raw ? "project-yaml" : "project-name";
    label.textContent = edit.raw ? "Settings YAML" : "Name";
    $("project-editor-text").readOnly = busy;
    $("project-editor-status").textContent = edit.status;
    $("project-editor-current").hidden = !edit.conflict;
    $("project-editor-current-text").textContent = edit.conflict || "";
    $("project-editor-save").textContent = edit.conflict ? "Replace with mine" : "Save";
    $("project-editor-save").disabled = busy || edit.held;
  }
  function form(edit, settings) {
    edit.form = settingsForm(settings, edit.base.toolSuggestions || {}, hosts(), directories);
    edit.raw = false;
  }
  async function toggle(edit) {
    edit.sending = true;
    edit.status = "";
    render(edit);
    try {
      const converted = await convert(edit, edit.raw ? $("project-yaml").value : await edit.form.resolve());
      if (shown !== edit) return;
      if (edit.raw) form(edit, converted);
      else { $("project-yaml").value = converted.yaml; edit.raw = true; }
    } catch (error) { edit.status = error.message; }
    finally { edit.sending = false; render(edit); }
  }
  function showEditor(project, field, hubId) {
    const key = JSON.stringify([hubId, project.id, field]), kept = drafts.get(key);
    const edit = shown = kept || { key, hubId, id: project.id, field, settings: field === "settings", label: projectName(project),
      text: "", raw: false, status: "Loading…", sending: false, uncertain: false };
    drafts.delete(key);
    if (kept && !kept.sending && !kept.conflict) edit.status = "Restored your unsaved changes.";
    $("project-editor-title").textContent = edit.settings ? "Project settings" : "Project instructions";
    const hub = hosts().find(host => host.id === hubId);
    $("project-editor-project").textContent = edit.label + (hub ? " · Hub: " + hub.alias : "");
    $("project-editor-text-field").hidden = edit.settings;
    $("project-editor-text").value = edit.text;
    // Keeping the form itself preserves even incomplete or invalid checkout rows.
    if (edit.settings) {
      edit.panel ??= blank.cloneNode(true);
      $("project-settings").replaceWith(edit.panel);
      $("project-yaml-toggle").onclick = () => toggle(edit);
      $("project-measure").onclick = () => {
        const results = $("project-storage");
        results.replaceChildren();
        for (const { id, alias } of hosts()) {
          const row = element("p", "muted");
          results.append(row);
          row.textContent = alias + ": Measuring…";
          Promise.resolve(storage(id, edit.id)).then(value => {
            if (!value) { row.textContent = alias + ": Offline"; return; }
            const size = bytes => bytes < 1024 ? bytes + " B" : bytes < 1048576 ? (bytes / 1024).toFixed(1) + " KiB" : (bytes / 1048576).toFixed(1) + " MiB";
            row.textContent = alias;
            if (value.replication) {
              row.append(": " + value.replication, document.createElement("br"),
                "Settings and instructions " + size(value.settings) + " · Memory " + size(value.memory) + " · Coordinator history " + size(value.history),
                document.createElement("br"), "Project data " + size(value.settings + value.memory + value.history) + " · ");
            }
            row.append("Managed repositories " + size(value.bytes));
          }, () => { row.textContent = alias + ": Unavailable"; });
        }
      };
    }
    $("project-settings").hidden = !edit.settings;
    $("project-editor-dialog").scrollTop = 0;
    render(edit);
    $("project-editor-dialog").showModal();
    if (kept) return;
    read(edit).then(value => {
      if (shown !== edit) return;
      edit.base = value;
      if (edit.settings) form(edit, value);
      else $("project-editor-text").value = edit.text = value.instructions;
      edit.status = "";
      render(edit);
      $(edit.settings ? "project-name" : "project-editor-text").focus();
    }, error => { edit.status = "Could not load: " + error.message; render(edit); });
  }
  function finish(edit, message) {
    drafts.delete(edit.key);
    edit.saved = true;
    if (shown === edit) $("project-editor-dialog").close();
    toast(message);
  }
  async function save(edit) {
    if (!edit.base || edit.sending || edit.held) return;
    edit.sending = true;
    edit.status = "Saving…";
    render(edit);
    const saved = "Saved the " + edit.field + " of " + edit.label + ".";
    try {
      const value = edit.settings ? (edit.raw ? await convert(edit, $("project-yaml").value) : await edit.form.resolve()) : { instructions: instructions(edit.text) };
      for (;;) {
        const before = fields(edit, edit.base);
        if (!edit.uncertain) {
          const update = changes(before, value);
          if (!Object.keys(update).length) return finish(edit, "No changes to save.");
          if (update.instructions) update.instructions += "\n";
          try {
            await request("project.edit", { action: edit.settings ? "update" : "instructions", projectId: edit.id,
              expectedRevision: edit.base.revision, ...update }, edit.hubId);
            return finish(edit, saved);
          } catch (error) {
            edit.uncertain = error.delivery === "uncertain";
            if (error.code !== "resource_conflict") throw error;
          }
        }
        const current = await read(edit), latest = fields(edit, current);
        edit.uncertain = false;
        if (matches(latest, value)) return finish(edit, saved);
        if (!matches(before, latest)) {
          edit.conflict = edit.settings ? (await convert(edit, latest)).yaml : current.instructions || "(empty)";
          edit.base = current;
          edit.held = true;
          setTimeout(() => { edit.held = false; render(edit); }, 1000);
          throw new Error("The " + edit.field + " changed on the hub. Merge from the current version below before replacing it.");
        }
        edit.base = current;
      }
    } catch (error) {
      edit.status = edit.uncertain ? "Not confirmed: the connection was lost. Save again to check." : "Not saved: " + error.message;
      if (shown !== edit) toast(edit.label + ": " + edit.status + " Open it again to continue.");
    } finally { edit.sending = false; render(edit); }
  }
  $("project-editor-text").addEventListener("input", event => { if (shown) shown.text = event.target.value; });
  $("project-editor-form").addEventListener("submit", event => { event.preventDefault(); if (shown) void save(shown); });
  $("project-editor-cancel").addEventListener("click", () => {
    if (shown && !shown.sending) {
      if (dirty(shown) && !confirm("Discard your unsaved changes?")) return;
      shown.discard = true;
    }
    $("project-editor-dialog").close();
  });
  $("project-editor-dialog").addEventListener("close", () => {
    const edit = shown;
    shown = null;
    if (edit && !edit.saved && !edit.discard && (edit.sending || dirty(edit))) drafts.set(edit.key, edit);
  });

  return { change, showCreate, showEditor };
}
