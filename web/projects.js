// Project changes on the hub. Every edit quotes the revision it is based on.
const $ = id => document.getElementById(id);

// Matches the host palette (server/src/catalog-storage.ts).
export const projectPalette = [["Rosewater", "#f2d5cf"], ["Flamingo", "#eebebe"], ["Pink", "#f4b8e4"], ["Mauve", "#ca9ee6"],
  ["Maroon", "#ea999c"], ["Peach", "#ef9f76"], ["Yellow", "#e5c890"], ["Green", "#a6d189"], ["Teal", "#81c8be"],
  ["Sky", "#99d1db"], ["Sapphire", "#85c1dc"], ["Blue", "#8caaee"], ["Lavender", "#babbf1"]];
export const projectName = project => project.name || project.id;
// Problems the hub reports for a project, one text each.
export const projectProblems = project => [...(project.error ? [project.error] : []),
  ...(project.hostErrors || []).map(({ hostAlias, error }) => `${hostAlias}: ${error}`),
  ...(project.memoryErrors || []).map(error => `Memory: ${error}`)];
// Mirror nvim/lua/pi-integration/utils/message.lua project_message_label.
export function projectMessageLabel(details) {
  if (details.from !== "thread") return "Coordinator";
  const name = `${details.name || "thread"} · ${details.host || "unknown host"}`;
  return details.summary ? `Summary of your conversation in ${name}` : `Report from ${name} · ${details.outcome || "unknown outcome"}`;
}

// Mirror nvim/lua/pi-integration/projects.lua slug.
const proposedId = name => name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 64).replace(/-+$/, "");
const editable = {
  name: { action: "update", title: "Rename project", normalize: value => value.trim(), encode: value => value },
  instructions: { action: "instructions", title: "Project instructions",
    normalize: value => value.replace(/\r\n?/g, "\n").trimEnd(), encode: value => value && value + "\n" },
};

// `request` sends to the hub with the given host ID, or to the current hub.
export function setupProjects({ request, toast }) {
  async function change(projectId, fields, hubId) {
    const { revision } = await request("project.read", { projectId }, hubId);
    await request("project.edit", { ...fields, projectId, expectedRevision: revision }, hubId);
  }

  // `opening` tells one opening of the dialog from the next, so a late reply finds only its own.
  let opening = 0, submitted, createHub, idEdited = false;
  function showCreate(hubId) {
    opening++;
    createHub = hubId;
    $("project-create-submit").disabled = false;
    $("project-create-form").reset();
    idEdited = false;
    $("project-create-status").textContent = "";
    $("project-create-dialog").showModal();
  }
  $("project-create-name").addEventListener("input", () => {
    if (!idEdited) $("project-create-id").value = proposedId($("project-create-name").value);
  });
  $("project-create-id").addEventListener("input", () => { idEdited = $("project-create-id").value !== ""; });
  $("project-create-cancel").addEventListener("click", () => $("project-create-dialog").close());
  $("project-create-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (submitted === opening) return;
    const mine = submitted = opening, current = () => opening === mine && $("project-create-dialog").open;
    const name = $("project-create-name").value.trim(), projectId = $("project-create-id").value.trim();
    const status = message => { if (current()) $("project-create-status").textContent = message; };
    $("project-create-submit").disabled = true;
    status("Creating…");
    try {
      await request("project.edit", { action: "create", projectId, name }, createHub);
      if (current()) $("project-create-dialog").close();
      toast(`Project ${name} created. Add its repositories in Neovim or in project.yaml on the hub.`);
    } catch (error) {
      const message = error.code === "resource_conflict" ? `The ID ${projectId} already exists. Choose another one.`
        : error.delivery === "uncertain" ? "The connection was lost. Check whether the project appears before trying again." : error.message;
      status(message);
      if (!current()) toast(`Project ${name} was not created: ${message}`);
    } finally {
      if (submitted === mine) submitted = undefined;
      if (opening === mine) $("project-create-submit").disabled = false;
    }
  });

  // One text of a project in a dialog. Unsaved text survives closing the dialog, but not a page reload.
  const drafts = new Map();
  let shown;
  const control = edit => $(edit.field === "name" ? "project-editor-name" : "project-editor-text");
  const dirty = edit => Boolean(edit.base) && editable[edit.field].normalize(edit.text) !== editable[edit.field].normalize(edit.base[edit.field]);
  function render(edit) {
    if (shown !== edit) return;
    const input = control(edit);
    if (input.value !== edit.text) input.value = edit.text;
    input.disabled = !edit.base;
    input.readOnly = edit.sending;
    $("project-editor-status").textContent = edit.status;
    $("project-editor-current").hidden = !edit.conflict;
    $("project-editor-current-text").textContent = edit.conflict ? edit.base[edit.field] || "(empty)" : "";
    $("project-editor-save").textContent = edit.conflict ? "Replace with mine" : "Save";
    $("project-editor-save").disabled = !edit.base || edit.sending || edit.held;
  }
  function showEditor(project, field, hubId) {
    const key = JSON.stringify([hubId, project.id, field]);
    const kept = drafts.get(key);
    const edit = shown = kept || { key, hubId, id: project.id, field, label: projectName(project), text: "", status: "Loading…",
      sending: false, uncertain: false, conflict: false, held: false };
    drafts.delete(key);
    if (kept && !kept.sending && !kept.conflict) edit.status = "Restored your unsaved text.";
    $("project-editor-title").textContent = editable[field].title;
    $("project-editor-project").textContent = `${edit.label} · ${edit.id}`;
    for (const name of ["name", "text"]) $(`project-editor-${name}-field`).hidden = (field === "name") !== (name === "name");
    render(edit);
    $("project-editor-dialog").showModal();
    if (kept) return;
    read(edit).then(value => {
      edit.base = value;
      edit.text = value[field];
      edit.status = "";
      render(edit);
      if (shown === edit) control(edit).focus();
    }, error => { edit.status = `Could not load: ${error.message}`; render(edit); });
  }
  const read = edit => request("project.read", { projectId: edit.id }, edit.hubId);
  function finish(edit, message) {
    drafts.delete(edit.key);
    if (shown === edit) $("project-editor-dialog").close();
    toast(message);
  }
  async function save(edit) {
    // A second tap must not count as consent to replace a version that has only just been shown.
    if (!edit.base || edit.sending || edit.held) return;
    const { action, normalize, encode } = editable[edit.field], text = normalize(edit.text);
    const matches = value => normalize(value[edit.field]) === text;
    const saved = `Saved the ${edit.field} of ${edit.label}.`;
    edit.sending = true;
    edit.status = "Saving…";
    render(edit);
    try {
      for (;;) {
        // After a lost answer, look at the hub before sending anything again.
        if (!edit.uncertain) {
          if (matches(edit.base)) { edit.sending = false; finish(edit, "No changes to save."); return; }
          try {
            edit.base = await request("project.edit", { action, projectId: edit.id, expectedRevision: edit.base.revision,
              [edit.field]: encode(text) }, edit.hubId);
            edit.sending = false;
            finish(edit, saved);
            return;
          } catch (error) {
            edit.uncertain = error.delivery === "uncertain";
            if (error.code !== "resource_conflict") throw error;
          }
        }
        const current = await read(edit), previous = normalize(edit.base[edit.field]);
        edit.base = current;
        edit.uncertain = false;
        if (matches(current)) { edit.sending = false; finish(edit, saved); return; }
        if (normalize(current[edit.field]) !== previous) {
          edit.conflict = edit.held = true;
          setTimeout(() => { edit.held = false; render(edit); }, 1000);
          throw new Error(`the ${edit.field} changed on the hub. Merge from the current version below, then save to replace it.`);
        }
        // Only another part of the project changed: save again with the new revision.
      }
    } catch (error) {
      edit.status = edit.uncertain ? "Not confirmed: the connection was lost. Save again to check." : `Not saved: ${error.message}`;
      if (shown !== edit) toast(`${edit.label}: ${edit.status} Your text is kept; open it again to continue.`);
    } finally {
      edit.sending = false;
      render(edit);
    }
  }
  for (const id of ["project-editor-name", "project-editor-text"]) {
    $(id).addEventListener("input", () => { if (shown) shown.text = $(id).value; });
  }
  $("project-editor-form").addEventListener("submit", event => { event.preventDefault(); if (shown) void save(shown); });
  $("project-editor-cancel").addEventListener("click", () => {
    if (shown && !shown.sending && dirty(shown)) {
      if (!confirm("Discard your unsaved text?")) return;
      shown.text = shown.base[shown.field];
    }
    $("project-editor-dialog").close();
  });
  $("project-editor-dialog").addEventListener("close", () => {
    const edit = shown;
    shown = null;
    if (edit && (edit.sending || dirty(edit))) drafts.set(edit.key, edit);
  });

  return { change, showCreate, showEditor };
}
