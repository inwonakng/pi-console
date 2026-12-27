# Web frontend

Browser assets for the pi-console host. No build step, external fonts, or separate
production process. A push-only service worker supports notifications; it does not
cache pages or session data for offline use.

## Enable and connect

Merge this into `${XDG_CONFIG_HOME:-~/.config}/pi-console/config.yaml`
(`config-dev.yaml` for dev):

```yaml
server:
  webui:
    enabled: true
```

Restart the matching service with `pi-console server restart` (`pi-console-dev
server restart` for dev), then open `http://HOST:8444/` for stable or
`http://HOST:8443/` for dev in a browser. Use the configured port if different;
`server status` reports candidate URLs. The page automatically
connects using the serving host's stable/dev channel and displays it as a read-only
label. The frontend is disabled by default; configuration and asset changes require
a service restart.

For an HTTPS reverse proxy, preserve the browser-facing Host and support WebSocket
upgrades. No hostname allowlist or public URL configuration is needed. Browser
origins must match that Host over HTTP or HTTPS; forwarded headers do not grant
access.

**Anyone who can reach the server port can view and control sessions as the
host user, including sessions on its registered hosts. There is no authentication
or encryption.** Use only trusted internal networks/VPNs and firewall rules.

## Listener integration

When enabled, the listener serves `/` (`index.html`), `/app.js`, `/client.js`,
`/projects.js`, `/history-tree.js`, `/style.css`, and the read-only `/v1/hosts` registry. Browser WebSockets at
`/v1/stream` and `/v1/hosts/<key>/stream` use the page's origin. The listener accepts
HTTP or HTTPS origins matching the request Host only;
connections initiated by unrelated websites are rejected. Registered streams relay
only enabled targets from the serving machine's `hosts.yaml` (`hosts-dev.yaml` for
dev), including local root profiles. Saved host identity pins and the selected
channel are validated before attachment. The browser cannot supply another endpoint
or modify registrations; manage registrations through pi-console's Hosts picker.
Existing non-browser clients remain available regardless of the web frontend
setting. Anyone with access to direct or registered-host streams can request
updates and restarts. Use the same trusted-network restrictions as session
control. Service stop remains local-IPC-only.

`client.js` uses the existing protocol-1 LF-delimited JSON records, including
binary WebSocket frames. The listener embeds its channel in the served HTML; the
browser sends that channel in `hello` and still validates the server response.
Session operations use the existing service protocol. Session links use
`/#sessions/<host-id>/<session-id>` so asset serving needs no deep-route fallback.

## Behavior

The Settings popup contains Hosts, device notifications, and diagnostics.
Update & Restart checks all enabled hosts and asks once before installing and
restarting only those that need an update. Keep the page open until it finishes.
The server serving the page restarts last. Save drafts before reloading to use
the updated web UI.

Hosts also offers Restart server and Last restart for individual servers.
Restart applies the build already installed on the selected host/channel; it does
not install updates or reload this browser page. Active work refuses normally. A
separate force confirmation authorizes interrupting owned work, preserving history
and workspaces. Saved conversations remain stopped until explicitly resumed.
The page reconnects to inspect the original request and reports completion only
when the replacement host, server instance and build match. A lost connection
never resends restart. Drafts remain in the current page; do not reload it to
reconnect. Last restart reads the latest durable outcome, including after a page
reload. If the server cannot return, inspect its private service.log and
service-restart.json on that host before retrying.

The permanent Overview tab shows open and pinned sessions of the serving host and its
registered hosts by [project](../docs/PROJECTS.md), with search and host filtering.
Sessions without a project come last, under **No project**. Project names, problems and
waiting or failed thread starts come from the hub, which need not be the host serving the page. Order and
collapse state are kept in this browser by project ID. Stopped sessions are available
only in History; resuming one requires an explicit action and confirmation.
Archived entries are read-only in this picker.

The folder button beside the host filter creates a project. Tap a project to open its
coordinator, which the hub creates or resumes if needed; the arrow beside it collapses
the project. Its **...** menu starts a thread by hand, edits the instructions, name and
color, moves it in the list, and archives it. Archived projects are at the end of the
list, and also in place while one of their threads runs. If the instructions changed on
the hub meanwhile, your text stays and the current version is shown below it. Unsaved
text survives closing the dialog, but not a page reload. Repositories, tools, the merge
setting and memories are changed in Neovim or in the project's files.

With the hub offline, the overview shows the last known projects. On connected hosts that
support projects, you can keep working in threads, move sessions between projects or start
threads by hand. Starting in a project's home directory requires a local copy on the host
running the thread. Opening coordinators and changing project definitions or instructions
require the hub.

A thread's row shows its published branches and whether a check it asked for is waiting;
its **...** menu lists them in full.

In a thread, the project name in the header opens the coordinator. **Report to project
now** and the project selection are in Session settings. A coordinator can't be cloned,
forked, handed off or moved.

Opening a conversation creates a tab, or focuses its existing tab. Each tab retains
its attachment, control grant, prompt/answer drafts, expanded output and scroll
position when switching views. Closing a tab detaches without stopping the session;
Stop session under Session settings > Session actions terminates immediately when the WebUI has control.
Otherwise it asks for confirmation to take control and stop. History is preserved.
Tabs and drafts are not restored after page reload. The UI has no fixed tab limit;
service connection budgets still apply.

Each open conversation subscribes to updates and coalesces snapshot reads rather
than implementing a second conversation reducer. After stream gaps and disconnects,
the page reconnects on its own while visible and online, with capped retry delays.
Mutations are never replayed, stopped sessions are not resumed, and control is
reacquired only if nobody else has claimed it. Refresh hosts reloads
the registry without replacing unchanged tab attachments. Internal empty system
prompt patches and hidden custom messages are omitted from the transcript.

Actions have on-screen controls. The custom keys apply to a focused Overview
session row: Up/Down reorder it within its project, Left reveals Stop on a running
session, and Right or Escape hides it. Use Send to submit a prompt, and Session
settings > Session actions to rename, stop, or create a new session in the same
directory. Standard browser keyboard navigation remains
available. Settings opens a modal with host connection status and reconnection
controls; registrations for the same host share a single display entry.

The UI supports creation, attachment, control acquisition/takeover/release,
prompts, abort, rename, handoff, questions, approvals, and queue inspection.
**Handoff** under Session settings > Session actions creates a new session with a briefing and accepts optional
instructions. The briefing runs in the source session; use **Stop** to cancel.
Messages and thinking render as Markdown, and assistant replies can include HTML
previews; tool output stays plain text. Thinking and tool content expand. Structured
approval titles expose their scope and preview before answering.
In a conversation, **History** shows the full tree or current branch. Filter by
entry type, search user and assistant turns, and select a row to preview it before
acting. Viewers can browse; changing history requires control of an idle session.
Jumping to a user turn replaces the prompt draft. Clone opens a new session through
the selected turn; Fork opens one just before a user turn and pre-fills its prompt.
Delete subtree and Keep active branch only ask for confirmation in the conversation.

Live editor effects other than history prompt prefill, workspace editing, image
display, and offline session access are outside this draft.

## iPhone notifications

Serve the app over HTTPS through a trusted-network reverse proxy that preserves
the browser-facing Host. Do not expose this
unauthenticated service to the public internet. On iOS 16.4 or later, add the app
to the Home Screen, open it from that icon, then turn on **Settings > Notifications
on this device** and allow the system permission prompt. A browser bookmark alone
is not enough. No Apple Developer account or native app is required.

The switch is off by default and applies only to this device/browser installation.
It persists across page and server restarts. Turning it off unregisters this
subscription and its session selections without changing desktop delivery or
other devices. Turn on **Notify on this device** in Session settings or the
session's quick menu. Sessions start off, including for existing subscriptions.
Needs-input, finished, and error alerts are available for local sessions and
sessions on enabled registered remote hosts. The backend sends them even when the phone app is closed. Clicking
an alert opens the corresponding session, preserving drafts in an already-open
app. Stopped sessions still require an explicit resume in History.

The service stores signing keys, subscriptions, and session selections in its private `web-push.json`
(mode 0600). Keep this file across upgrades; losing it requires enabling
notifications again. Up to 32 device subscriptions are supported. The server
requires outbound HTTPS access to the browser push provider (Apple's
`*.push.apple.com` for iPhone); no public inbound push endpoint is needed. Browser
subscriptions are limited to Apple, Google, and Mozilla push providers to prevent
arbitrary server-side requests. Both subscription updates and status checks require
an allowed browser Origin and JSON, with no cross-origin CORS access.

Notifications can show session names, directories, and remote host aliases on the
Lock Screen. Notification payloads are encrypted in transit to the push provider.
Delivery is best-effort, with a one-hour provider TTL, a bounded in-memory delivery
queue, and no durable retry/replay of missed events. The backend must be running
and online when the event occurs. Invalid/expired subscriptions are removed after
404/410 responses. Reopen Settings to check the subscription and enable it again
if needed. Connectivity and iOS notification/Focus settings can delay or silence
alerts; actual iPhone background delivery needs device verification.
