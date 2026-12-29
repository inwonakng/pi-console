// Push-only subagent: do not cache pages, transcripts, or thread requests.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
const threadPath = value => typeof value === "string" && /^\/#threads\/[\w-]{1,128}\/[\w-]{1,128}$/.test(value) ? value : "/";
self.addEventListener("push", event => {
  let data;
  try { data = event.data?.json(); } catch { /* Always display a visible notification. */ }
  event.waitUntil(self.registration.showNotification(typeof data?.title === "string" ? data.title : "ubipi", {
    body: typeof data?.body === "string" ? data.body : "A thread needs your attention.",
    icon: "/apple-touch-icon.png",
    ...(typeof data?.tag === "string" && { tag: data.tag }),
    data: { path: threadPath(data?.path) },
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const path = threadPath(event.notification.data?.path);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      const url = new URL(client.url);
      if (url.origin !== self.location.origin || url.pathname !== "/") continue;
      // Preserve open tabs and drafts instead of navigating/reloading the page.
      client.postMessage({ type: "ubipi-notification", path });
      await client.focus();
      return;
    }
    await self.clients.openWindow(path);
  })());
});
