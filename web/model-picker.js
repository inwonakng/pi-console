export const tokenCount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
export const sameModel = (a, b) => Boolean(a && b) && a.provider === b.provider && a.id === b.id;

const $ = id => document.getElementById(id);
const span = (value, className) => {
  const node = document.createElement("span");
  node.textContent = value;
  if (className) node.className = className;
  return node;
};

// Shows the current choice on a button that opens the picker.
export function renderModelButton(button, model, contextWindow, fallback) {
  const limit = contextWindow ? tokenCount.format(contextWindow) : "";
  const label = `Model: ${model ? `${model.id}, ${model.provider}` : fallback}${limit ? `, ${limit} context` : ""}`;
  if (button.getAttribute("aria-label") === label) return;
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-haspopup", "dialog");
  button.title = model ? `${model.provider} / ${model.id}` : "";
  button.replaceChildren(span(model?.id ?? fallback, "model-name"), ...(model ? [span(model.provider, "model-provider")] : []),
    ...(limit ? [span(limit, "model-context")] : []));
}

/** One dialog, shared by everything that chooses a model. `source` returns
 * `{models, value, tokens, loading, error, retry}` and is read again on `update`. */
export function setupModelPicker() {
  const dialog = $("model-dialog"), search = $("model-search"), list = $("model-list");
  let source, choose, owner, rendered;
  function render() {
    const { models, value, tokens, loading, error } = source();
    const terms = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = models.filter(model => {
      const name = `${model.provider}/${model.id} ${model.name ?? ""}`.toLowerCase();
      return terms.every(term => name.includes(term));
    });
    $("model-status").textContent = loading ? "Loading models…" : error ? error
      : !models.length ? "No models are available on this host." : matches.length ? "" : "No matching models.";
    $("model-retry").hidden = loading || !error;
    const signature = JSON.stringify([matches.map(model => [model.provider, model.id, model.contextWindow,
      tokens > model.contextWindow]), value?.provider, value?.id]);
    if (rendered === signature) return;
    rendered = signature;
    const providers = new Map();
    for (const model of matches) {
      if (!providers.has(model.provider)) providers.set(model.provider, []);
      providers.get(model.provider).push(model);
    }
    list.replaceChildren(...[...providers].map(([provider, models]) => {
      const group = document.createElement("section"), heading = document.createElement("h3");
      heading.textContent = provider;
      group.setAttribute("aria-label", provider);
      group.append(heading, ...models.map(model => {
        const row = document.createElement("button"), small = tokens > model.contextWindow;
        row.type = "button";
        row.className = "model-option";
        if (sameModel(model, value)) row.setAttribute("aria-current", "true");
        const context = span(tokenCount.format(model.contextWindow) + (small ? " · below current use" : ""), "model-context");
        context.dataset.small = String(small);
        row.append(span(model.id, "model-name"), context);
        row.addEventListener("click", () => {
          const done = choose;
          dialog.close();
          done({ provider: model.provider, id: model.id });
        });
        return row;
      }));
      return group;
    }));
  }
  search.addEventListener("input", () => { render(); list.scrollTop = 0; });
  dialog.addEventListener("keydown", event => {
    if (event.isComposing) return;
    const rows = [...list.querySelectorAll(".model-option")], index = rows.indexOf(document.activeElement);
    if (event.key === "Enter" && event.target === search) {
      event.preventDefault();
      if (search.value.trim()) rows[0]?.click();
    } else if (event.key === "ArrowDown" && (index >= 0 || event.target === search)) {
      event.preventDefault();
      rows[Math.min(index + 1, rows.length - 1)]?.focus();
    } else if (event.key === "ArrowUp" && index >= 0) {
      event.preventDefault();
      (rows[index - 1] ?? search).focus();
    }
  });
  $("model-close").addEventListener("click", () => dialog.close());
  $("model-retry").addEventListener("click", () => source().retry());
  dialog.addEventListener("close", () => { list.replaceChildren(); });
  return {
    open(nextOwner, nextSource, nextChoose) {
      owner = nextOwner; source = nextSource; choose = nextChoose;
      rendered = undefined;
      search.value = "";
      dialog.showModal();
      render();
      list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" });
      // Focusing the search on a touch screen would cover the list with the keyboard.
      if (matchMedia("(pointer: fine)").matches) search.focus();
    },
    update(changed) { if (dialog.open && owner === changed) render(); },
    close(closed) { if (dialog.open && owner === closed) dialog.close(); },
  };
}
