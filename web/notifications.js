import { browserFetch } from "./browser-access.js";

async function pushRequest(path, method = "GET", value) {
  const response = await browserFetch(path, { method,
    ...(value && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) }) });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `Notification settings unavailable (${response.status}).`);
  }
  return response.json();
}
function applicationKey(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), char => char.charCodeAt(0));
}

export function setupNotifications(toggle, status) {
  let registration, enabled = false, busy = false, endpoint;
  let threads = new Set(), deviceMessage = "", threadError, threadSignature = "";
  const changes = new EventTarget();
  const keyOf = thread => thread && thread.hostId + ":" + thread.threadId;
  const unsupported = !window.isSecureContext ? "Open this app over HTTPS to enable notifications."
    : !("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)
      ? "On iPhone (iOS 16.4+), add this app to your Home Screen and open it there to enable notifications. This browser does not support Web Push."
      : "";
  const blocked = "Notifications are blocked. Allow them in your device's notification settings, then reopen this app.";
  const render = (message = deviceMessage) => {
    deviceMessage = message;
    toggle.setAttribute("aria-checked", String(enabled));
    toggle.disabled = !!unsupported || busy || !registration || !enabled && Notification.permission === "denied";
    status.textContent = message || unsupported || (enabled
      ? "On for this device. Choose which threads notify you in their menus."
      : Notification.permission === "denied" ? blocked
        : "Off for this device. Turning on notifications for a thread also turns this on.");
    changes.dispatchEvent(new Event("change"));
    const signature = endpoint ? [endpoint, ...threads].join("\n") : "";
    if (signature !== threadSignature) { threadSignature = signature; changes.dispatchEvent(new Event("threads")); }
  };
  function applyStatus(current, result) {
    enabled = result.enabled === true;
    endpoint = enabled ? current : undefined;
    threads = new Set(enabled ? result.threads : []);
  }
  const ready = unsupported ? Promise.resolve() : navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" })
    .then(() => navigator.serviceWorker.ready).then(value => { registration = value; });
  // Install/registration errors are surfaced by refresh, not as unhandled rejections.
  void ready.catch(() => {});
  async function refresh() {
    if (unsupported || busy) return;
    busy = true; render("Checking notification settings...");
    try {
      await ready;
      const current = await registration.pushManager.getSubscription();
      // Allow revocation even if checking the server registration fails.
      enabled = !!current;
      endpoint = undefined;
      applyStatus(current?.endpoint, current ? await pushRequest("/v1/push/status", "POST", { endpoint: current.endpoint }) : {});
      threadError = undefined;
      deviceMessage = "";
    } catch (error) {
      deviceMessage = `Could not check notifications: ${error.message}${enabled ? " You can still turn this device off." : ""}`;
    } finally {
      busy = false; render();
    }
  }
  // iOS requires permission to be requested directly in the tap handler,
  // before awaiting a network request or service-worker operation.
  const requestPermission = () => Notification.permission === "granted" ? Promise.resolve("granted") : Notification.requestPermission();
  async function subscribeDevice(permission) {
    if (await permission !== "granted") throw new Error("Notifications were not allowed. You can change permission in your device's notification settings.");
    let created;
    try {
      const config = await pushRequest("/v1/push");
      const key = applicationKey(config.publicKey);
      let current = await registration.pushManager.getSubscription();
      const previousKey = current?.options.applicationServerKey;
      if (current && (!previousKey || String(new Uint8Array(previousKey)) !== String(key))) {
        await current.unsubscribe();
        current = null;
      }
      if (!current) created = current = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      applyStatus(current.endpoint, await pushRequest("/v1/push/subscription", "POST", { subscription: current.toJSON() }));
    } catch (error) {
      if (created) {
        try { await created.unsubscribe(); }
        catch { enabled = true; } // An ambiguous save may have reached the server.
      }
      throw error;
    }
  }
  toggle.addEventListener("click", async () => {
    if (busy || unsupported || !registration) return;
    busy = true;
    try {
      const permission = enabled ? null : requestPermission();
      render(enabled ? "Turning notifications off..." : "Enabling notifications...");
      if (enabled) {
        const current = await registration.pushManager.getSubscription();
        if (current) {
          let serverError;
          try { await pushRequest("/v1/push/subscription", "DELETE", { endpoint: current.endpoint }); }
          catch (error) { serverError = error; }
          // Revoking in the browser also works if the Pi server is unreachable.
          try { await current.unsubscribe(); } catch (error) { if (serverError) throw serverError; }
        }
        applyStatus(undefined, {});
      } else await subscribeDevice(permission);
      threadError = undefined;
      deviceMessage = "";
    } catch (error) {
      deviceMessage = error.message;
    } finally {
      busy = false; render();
    }
  });
  function bindThread(control, hint, target) {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const renderThread = () => {
      const key = keyOf(target());
      control.setAttribute("aria-checked", String(!!endpoint && threads.has(key)));
      control.disabled = !key || busy || !!unsupported || !registration || !endpoint && Notification.permission === "denied";
      hint.textContent = threadError && threadError.key === key ? threadError.message
        : unsupported || (!endpoint && Notification.permission === "denied" ? blocked : "");
    };
    changes.addEventListener("change", renderThread, options);
    control.addEventListener("click", async () => {
      const thread = target(), key = keyOf(thread);
      if (!key || busy || unsupported || !registration) return;
      // Turning on a thread subscribes this device first when needed.
      const permission = endpoint ? null : requestPermission();
      const enable = !(endpoint && threads.has(key));
      busy = true; threadError = undefined; render();
      try {
        if (!endpoint) { await subscribeDevice(permission); deviceMessage = ""; }
        applyStatus(endpoint, await pushRequest("/v1/push/thread", "PUT", { endpoint, ...thread, enabled: enable }));
      } catch (error) { threadError = { key, message: error.message }; }
      finally { busy = false; render(); }
    }, options);
    renderThread();
    return { render: renderThread, dispose: () => listeners.abort() };
  }
  render(unsupported || "Checking notification settings...");
  void refresh();
  const enabledFor = thread => !!endpoint && threads.has(keyOf(thread));
  const onThreadsChange = listener => changes.addEventListener("threads", listener);
  return { refresh, bindThread, enabledFor, onThreadsChange };
}
