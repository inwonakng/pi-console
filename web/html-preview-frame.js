const baseStyles = document.head.querySelector("style");
let rendered = false;

window.addEventListener("message", event => {
  if (window.parent === window || event.source !== window.parent || event.origin !== location.origin) return;
  const { type, html, theme } = event.data ?? {};
  if (rendered || type !== "html-preview" || typeof html !== "string" || !["light", "dark"].includes(theme)) return;
  rendered = true;

  const fullDocument = /^(?:<!doctype|<html)/i.test(html.trimStart());
  const source = fullDocument ? html : `<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`;
  // Transfer nodes, not source. Parsed scripts are inert; also remove active
  // elements and navigation before insertion. The response CSP blocks inline
  // handlers and confines resource loading to data images and same-origin scripts.
  const preview = new DOMParser().parseFromString(source, "text/html");
  for (const node of preview.querySelectorAll("script, link, meta, base, iframe, frame, object, embed")) node.remove();
  for (const node of preview.querySelectorAll("[autofocus]")) node.removeAttribute("autofocus");
  for (const node of preview.querySelectorAll("a, area")) {
    node.removeAttribute("href");
    node.removeAttribute("xlink:href");
  }
  if (!fullDocument) {
    preview.documentElement.dataset.theme = theme;
    preview.head.prepend(baseStyles);
  }
  const root = preview.documentElement;
  root.style.setProperty("overflow", "hidden", "important");
  document.replaceChild(root, document.documentElement);

  const body = document.body;
  let lastHeight;
  const reportHeight = () => {
    // The root's scrollHeight includes the iframe viewport and cannot shrink it.
    const bounds = body.getBoundingClientRect();
    const margin = parseFloat(getComputedStyle(body).marginBottom);
    // Bound viewport-relative or unusually tall markup so it cannot grow the transcript indefinitely.
    const height = Math.min(16384, Math.max(1, Math.ceil(bounds.top + Math.max(bounds.height, body.scrollHeight) + margin)));
    if (height === lastHeight) return;
    lastHeight = height;
    parent.postMessage({ type: "html-preview-height", height }, event.origin);
  };
  new ResizeObserver(reportHeight).observe(body);
  window.addEventListener("resize", reportHeight);
  reportHeight();
});
