const page = document.documentElement;
const button = document.getElementById("pair-start");
const status = document.getElementById("pair-status");
const instructions = document.getElementById("pair-instructions");
const code = document.getElementById("pair-code");
const command = document.getElementById("pair-command");
const copyStatus = document.getElementById("pair-copy-status");
let unlocked = false, reloading = false, checking;

command.textContent = `${page.dataset.piChannel === "dev" ? "pi-console-dev" : "pi-console"} server pair-browser`;
document.getElementById("pair-copy").addEventListener("click", async () => {
  copyStatus.textContent = "";
  try {
    await navigator.clipboard.writeText(command.textContent);
    copyStatus.textContent = "Copied.";
  } catch {
    getSelection()?.selectAllChildren(command);
    copyStatus.textContent = "Copy the selected command manually.";
  }
});

function lock() { page.setAttribute("data-browser-locked", ""); }
function unlock() { page.removeAttribute("data-browser-locked"); }
function requirePairing() {
  if (!unlocked || reloading) return;
  reloading = true;
  lock();
  status.textContent = "Browser access ended. Checking pairing...";
  location.reload();
}

export async function browserFetch(path, options) {
  const response = await fetch(path, { ...options, cache: "no-store", credentials: "same-origin", redirect: "error" });
  if (response.status === 401) requirePairing();
  return response;
}
function pairRequest(action, value = {}) {
  return browserFetch(`/v1/browser/${action}`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value), signal: AbortSignal.timeout(10000) });
}

export function checkBrowserAccess() {
  if (!unlocked || reloading) return;
  checking ??= pairRequest("status").then(response => response.ok, () => false).finally(() => { checking = undefined; });
  return checking;
}

function ready(message, action, label) {
  status.textContent = message;
  button.hidden = false;
  button.disabled = false;
  button.textContent = label;
  button.onclick = action;
}
async function initialize() {
  button.disabled = true;
  status.textContent = "Checking browser access...";
  try {
    const response = await pairRequest("status");
    if (response.status === 401) {
      ready("Pair this browser or Home Screen app to open pi-console.", start, "Get pairing code");
      return;
    }
    if (!response.ok) throw new Error();
    unlocked = true;
    await import("./app.js");
    if (!document.hidden && !reloading) unlock();
  } catch {
    unlocked = false;
    ready("Could not open the WebUI. Check the HTTPS address and make sure the server is running.", initialize, "Try again");
  }
}
async function start() {
  button.disabled = true;
  try {
    const response = await pairRequest("start");
    if (response.status === 409) { await initialize(); return; }
    if (response.status === 429) {
      ready("Pairing is at capacity. Wait a few minutes or revoke an unused browser on the serving machine.", start, "Get a new code");
      return;
    }
    if (!response.ok) throw new Error();
    const attempt = await response.json();
    code.textContent = attempt.code;
    copyStatus.textContent = "";
    instructions.hidden = false;
    button.hidden = true;
    status.textContent = "Waiting for approval. This code expires in five minutes.";
    await poll(attempt);
  } catch {
    ready("Could not get a code. Check the server connection and try again.", start, "Get a new code");
  }
}
async function poll(attempt) {
  while (Date.now() < attempt.expiresAt) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    let response;
    try { response = await pairRequest("claim", { claim: attempt.claim }); }
    catch { continue; }
    if (response.status === 202) continue;
    instructions.hidden = true;
    code.textContent = "";
    if (response.ok || response.status === 409) { await initialize(); return; }
    if (response.status !== 410) {
      ready("Could not finish pairing. Get a new code and approve it on the serving machine.", start, "Get a new code");
      return;
    }
    break;
  }
  instructions.hidden = true;
  code.textContent = "";
  ready("This pairing code is no longer active. Get a new code to try again.", start, "Get a new code");
}

// A restored page may contain an open transcript in memory. Recheck before showing it.
function resume() {
  if (!unlocked || reloading || document.hidden || !page.hasAttribute("data-browser-locked")) return;
  status.textContent = "Checking browser access...";
  button.hidden = true;
  void checkBrowserAccess()?.then(ok => {
    if (reloading || document.hidden) return;
    if (ok) unlock();
    else ready("Reconnect to this server to open pi-console.", resume, "Try again");
  });
}
window.addEventListener("pagehide", lock);
window.addEventListener("pageshow", resume);
window.addEventListener("online", resume);
document.addEventListener("visibilitychange", () => {
  if (unlocked && document.hidden) lock();
  else resume();
});
// Discard the old persistent copy of session names, working directories and project metadata.
try { localStorage.removeItem(`pi-console:${page.dataset.piChannel}:project-discovery`); } catch { /* Storage unavailable. */ }
void initialize();
