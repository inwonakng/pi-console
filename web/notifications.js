async function pushRequest(path, method = "GET", value) {
  const response = await fetch(path, { method, cache: "no-store", credentials: "same-origin",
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
  let sessions = new Set(), deviceMessage = "", sessionError, sessionSignature = "";
  const changes = new EventTarget();
  const keyOf = session => session && session.hostId + ":" + session.sessionId;
  const unsupported = !window.isSecureContext ? "Open this app over HTTPS to enable notifications."
    : !("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)
      ? "On iPhone (iOS 16.4+), add this app to your Home Screen and open it there to enable notifications. This browser does not support Web Push."
      : "";
  const render = (message = deviceMessage) => {
    deviceMessage = message;
    toggle.setAttribute("aria-checked", String(enabled));
    toggle.disabled = !!unsupported || busy || !registration || !enabled && Notification.permission === "denied";
    status.textContent = message || unsupported || (enabled
      ? "On for this device. Choose which sessions notify you in their menus."
      : Notification.permission === "denied" ? "Notifications are blocked. Allow them in your device's notification settings, then reopen this app."
        : "Off for this device. Enable this switch before choosing sessions.");
    changes.dispatchEvent(new Event("change"));
    const signature = endpoint ? [endpoint, ...sessions].join("\n") : "";
    if (signature !== sessionSignature) { sessionSignature = signature; changes.dispatchEvent(new Event("sessions")); }
  };
  function applyStatus(current, result) {
    enabled = result.enabled === true;
    endpoint = enabled ? current : undefined;
    sessions = new Set(enabled ? result.sessions : []);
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
      sessionError = undefined;
      deviceMessage = "";
    } catch (error) {
      deviceMessage = `Could not check notifications: ${error.message}${enabled ? " You can still turn this device off." : ""}`;
    } finally {
      busy = false; render();
    }
  }
  toggle.addEventListener("click", async () => {
    if (busy || unsupported || !registration) return;
    busy = true;
    let created;
    try {
      // iOS requires permission to be requested directly in the tap handler,
      // before awaiting a network request or service-worker operation.
      const permission = !enabled && Notification.permission !== "granted" ? Notification.requestPermission() : Promise.resolve(Notification.permission);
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
      } else {
        if (await permission !== "granted") throw new Error("Notifications were not allowed. You can change permission in your device's notification settings.");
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
      }
      sessionError = undefined;
      deviceMessage = "";
    } catch (error) {
      if (created) {
        try { await created.unsubscribe(); }
        catch { enabled = true; } // An ambiguous save may have reached the server.
      }
      deviceMessage = error.message;
    } finally {
      busy = false; render();
    }
  });
  function bindSession(control, hint, target) {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const renderSession = () => {
      const key = keyOf(target());
      control.setAttribute("aria-checked", String(!!endpoint && sessions.has(key)));
      control.disabled = !key || !endpoint || busy;
      hint.textContent = sessionError && sessionError.key === key ? sessionError.message : unsupported
        || (endpoint ? "" : busy ? "Checking device notifications..."
          : enabled ? "Device registration could not be checked. Reopen Settings to retry."
            : "Enable notifications on this device in Settings first.");
    };
    changes.addEventListener("change", renderSession, options);
    control.addEventListener("click", async () => {
      const session = target(), key = keyOf(session);
      if (!key || !endpoint || busy) return;
      busy = true; sessionError = undefined; render();
      try {
        const result = await pushRequest("/v1/push/session", "PUT", { endpoint, ...session, enabled: !sessions.has(key) });
        applyStatus(endpoint, result);
        if (!enabled) deviceMessage = "";
      } catch (error) { sessionError = { key, message: error.message }; }
      finally { busy = false; render(); }
    }, options);
    renderSession();
    return { render: renderSession, dispose: () => listeners.abort() };
  }
  render(unsupported || "Checking notification settings...");
  void refresh();
  const enabledFor = session => !!endpoint && sessions.has(keyOf(session));
  const onSessionsChange = listener => changes.addEventListener("sessions", listener);
  return { refresh, bindSession, enabledFor, onSessionsChange };
}
