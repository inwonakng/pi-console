# Web app

Open the same threads you use in Neovim from a browser. Tap **Take control**
to send a prompt or answer an approval request. The host serves the app over
HTTPS. You need a connection to read or edit threads.

[Enable the app](#enable-and-connect) · [Pair a device](#pair-a-browser-or-home-screen-app) · [Set up iPhone notifications](#iphone-notifications)

## Enable and connect

Merge this into `${XDG_CONFIG_HOME:-~/.config}/ubipi/config.yaml`:

```yaml
server:
  webui:
    enabled: true
```

Restart the service with `ubipi server restart` to serve assets at
`https://HOST:8443/`. Use the configured port if different. The frontend is
disabled by default; configuration and asset changes require a service restart.

The backend generates its own TLS certificate for host-to-host pairing. For a
browser-trusted HTTPS address on your tailnet, run [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)
on the serving machine:

```sh
tailscale serve --bg https+insecure://127.0.0.1:8443
```

Substitute the service's configured port if it differs. Open the `https://<machine>.<tailnet>.ts.net/`
address printed by Serve on a device connected to the tailnet. `https+insecure`
applies only to the local loopback connection to the backend's self-signed
certificate; the phone uses Tailscale's browser-trusted certificate. Use Serve,
not Funnel. A reverse proxy must serve the WebUI at `/`, preserve the browser's
`Host` and `Origin`, and pass WebSocket upgrades. Forwarded headers do not
provide authorization. Keep mutual TLS peer connections on the service's own port.

## Pair a browser or Home Screen app

Open the HTTPS address and select **Get pairing code**. In `:UbipiHosts` on any host in
the network, choose **+ Pair browser**. Enter the
four-digit code, name the device, verify the HTTPS address shown in the confirmation, then
approve. The browser finishes automatically. The code expires after five minutes
and can be used once. Neovim asks every connected host for the code, so the host serving
the page must be connected. Each host pauses lookups for five minutes after five codes it
does not recognize, including codes meant for another host.
For iPhone notifications, add the WebUI to the Home Screen
and open it there before pairing. Safari and the Home Screen app can use separate
browser storage, so pairing in Safari might not pair the Home Screen app. If an
older Home Screen icon opens an HTTP address or a different hostname, add the
app again from the new HTTPS address.

Only approve a browser or app you control. It gets owner access to the serving
service, including thread control that can run code as the service user. Its
remote connections use the serving machine's current network membership. Host-to-host TLS pairing does not
approve a browser.

Pairing survives service and browser restarts. It applies to the exact HTTPS
origin (hostname and port), and service profile, and expires after 180
days. Pair again after clearing site data or changing the origin. Use a hostname
where you trust all HTTPS services; browser cookies are not isolated by port.
`:UbipiHosts` on any host lists the paired browsers of all connected hosts, marked
`[browser]`. Select one to remove it. Removal closes its live connections and stops new push
sends. It cannot cancel work already accepted or notifications already sent.
The terminal equivalents on the serving machine are `ubipi server pair-browser`,
`ubipi server browsers`, and `ubipi server revoke-browser --device ID`.
Use the matching `--root` for a non-default profile.

## Listener integration

When enabled, the listener serves frontend assets without a client certificate.
Browser data routes (`/v1/hosts`, `/v1/push/*`) and same-origin browser WebSockets
(`/v1/stream`, `/v1/hosts/<key>/stream`) require the enrolled browser's secure
HttpOnly cookie. Browser credentials never go upstream. `browser-devices.json`
(mode 0600) stores device names, origins, expirations and credential digests in
the service profile. Approving, listing and revoking devices requires private local IPC or
an enabled host of the network; browsers cannot do it. Browser relays only target enabled members in its
service registry. Browser relay paths use host IDs.
Service stop remains local-IPC-only.

`client.js` uses the existing protocol-2 LF-delimited JSON records, including
binary WebSocket frames. The browser validates the server's `hello` response.
Thread operations use the existing service protocol. Thread links use
`/#threads/<host-id>/<thread-id>` so asset serving needs no deep-route fallback.

## Behavior

The Settings popup contains Hosts, device notifications, and diagnostics.
Open **Network settings** to edit hosts as a form or YAML, add a waiting address, or pair and
merge with another network. Use **Receive pairing** in the browser served by the machine you want
to add. A brand-new machine is already its own hub. See [Pair hosts](../docs/USAGE.md#pair-hosts)
for the merge and Leave workflow.

Update & Restart checks all enabled hosts and asks once before installing and
restarting only those that need an update. Keep the page open until it finishes.
The server serving the page restarts last. Save drafts before reloading to use
the updated web UI.

Hosts also offers Restart server and Last restart for individual servers.
Restart applies the build already installed on the selected host; it does
not install updates or reload this browser page. Active work refuses normally. A
separate force confirmation authorizes interrupting owned work, preserving history
and workspaces. Saved threads remain stopped until explicitly resumed.
The page reconnects to inspect the original request and reports completion only
when the replacement host, server instance and build match. A lost connection
never resends restart. Drafts remain in the current page; do not reload it to
reconnect. Last restart reads the latest durable outcome, including after a page
reload. If the server cannot return, inspect its private service.log and
service-restart.json on that host before retrying.

The permanent Overview tab shows open and pinned threads of the serving host and its
registered hosts by [project](../docs/USAGE.md#projects), with search and host filtering.
Pinned threads are listed first within their project; pinned and unpinned threads are reordered separately.
Threads without a project come last, under **No project**. Project names, problems and
waiting or failed thread starts come from the hub, which need not be the host serving the page. Order and
collapse state are kept in this browser and survive renaming a project. Stopped threads are available
only in History; resuming one requires an explicit action and confirmation.
Archived entries are read-only in this picker.

The folder button beside the host filter creates a project; it only needs a name that no other project has. Tap a project to open its
coordinator, which the hub creates or resumes if needed; the arrow beside it collapses
the project. Its **...** menu starts a thread by hand, edits instructions and settings,
moves the project in the list, and archives it. Archived projects are at the end of the
list, and also in place while one of their threads runs. If the instructions changed on
the hub meanwhile, your text stays and the current version is shown below it. Unsaved
text survives closing the dialog, but not a page reload. In **Project settings**, edit the name, color, integration, review, tools and repositories or
choose **Edit as YAML**. Enter a remote URL or read the Git origin from a checkout
on a connected host. Edit memories in Neovim or in the project's files.

A thread you start from a project gets its own [workspace](../docs/USAGE.md#start-a-thread-yourself).
The agent opens the project's repositories as needed. To work with local changes,
start in your existing checkout and move the thread to the project.

If the hub disconnects, the overview shows the last known projects. You can work
on connected hosts, move threads between projects and start threads by hand.
Opening a coordinator or changing a project's settings or instructions requires the hub.

A thread's row shows its published branches and whether a check it asked for is waiting;
its **...** menu lists them in full.

In a thread, the project name in the header opens the coordinator. **Report to project
now**, **Assign to coordinator** or **Take over from coordinator**, and the project selection
are in Thread settings. **Thread board** edits persistent Markdown notes. A coordinator can't be cloned,
forked, handed off or moved.

Opening a thread creates a tab, or focuses its existing tab. Each tab retains
its attachment, control grant, prompt/answer drafts, expanded output and scroll
position when switching views. Closing a tab detaches without stopping the thread;
Stop thread under Thread settings > Thread actions terminates immediately when the WebUI has control.
Otherwise it asks for confirmation to take control and stop. History is preserved.
Tabs and drafts are not restored after page reload. The UI has no fixed tab limit;
service connection budgets still apply.

Each open thread subscribes to updates and coalesces snapshot reads rather
than implementing a second thread reducer. Threads that aren't on screen skip
snapshot reads while working and catch up when the turn ends or they are shown. After stream gaps and disconnects,
the page reconnects on its own while visible and online, with capped retry delays.
Mutations are never replayed, stopped threads are not resumed, and control is
reacquired only if nobody else has claimed it. Workspace and history changes
keep control. Refresh hosts reloads
the registry without replacing unchanged tab attachments. Internal empty system
prompt patches and hidden custom messages are omitted from the transcript.

Actions have on-screen controls. The custom keys apply to a focused Overview
thread row: Up/Down reorder it within its project, Left reveals Stop on a running
thread, and Right or Escape hides it. Use Send to submit a prompt, and Thread
settings > Thread actions to rename, stop, or create a new thread in the same
project, or outside a project in the same directory. Standard browser keyboard navigation remains
available. Settings opens a modal with host connection status and reconnection
controls; registrations for the same host share a single display entry.

The New thread dialog can set the model and thinking level. Started from a live
thread, it copies that thread's; otherwise the host's default applies. The same model
picker opens from the thread header and Thread settings.

The UI supports creation, attachment, control acquisition/takeover/release,
prompts, abort, rename, handoff, questions, approvals, and queue inspection.
**Handoff** under Thread settings > Thread actions creates a new thread with a briefing and accepts optional
instructions. The briefing runs in the source thread; use **Stop** to cancel.
Messages and thinking render as Markdown, and assistant replies can include HTML
previews; tool output stays plain text. Thinking and tool content expand. Structured
approval titles expose their scope and preview before answering.
In a thread, **History** shows the full tree or current branch. Filter by
entry type, search user and assistant turns, and select a row to preview it before
acting. Viewers can browse; changing history requires control of an idle thread.
Jumping to a user turn replaces the prompt draft. Clone opens a new thread through
the selected turn; Fork opens one just before a user turn and pre-fills its prompt.
Delete subtree and Keep active branch only ask for confirmation in the thread.

Live editor effects other than history prompt prefill, workspace editing, image
display, and offline thread access are outside this draft.

## iPhone notifications

Use an enrolled browser on a trusted HTTPS origin. On iOS 16.4 or later, add the app
to the Home Screen, open it from that icon, then turn on **Settings > Notifications
on this device** and allow the system permission prompt. A browser bookmark alone
is not enough. No Apple Developer account or native app is required.

The switch is off by default and applies only to this device/browser installation.
It persists across page and server restarts. Turning it off unregisters this
subscription and its thread selections without changing desktop delivery or
other devices. Turn on **Notify on this device** in Thread settings or the
thread's quick menu. Threads start off, including for existing subscriptions.
Needs-input, finished, and error alerts are available for local threads and
threads on enabled registered remote hosts. The backend sends them even when the phone app is closed. Clicking
an alert opens the corresponding thread, preserving drafts in an already-open
app. Stopped threads still require an explicit resume in History.

The service stores signing keys and per-device subscriptions and thread selections
in its private `web-push.json` (mode 0600). Keep it across upgrades; losing it
requires enabling notifications again. Subscriptions created before browser pairing
do not receive notifications. Pair, then turn notifications on again. Up to 32
device subscriptions are supported. The server
requires outbound HTTPS access to the browser push provider (Apple's
`*.push.apple.com` for iPhone); no public inbound push endpoint is needed. Browser
subscriptions are limited to Apple, Google, and Mozilla push providers to prevent
arbitrary server-side requests. Both subscription updates and status checks require
an enrolled device, a matching HTTPS Origin and JSON, with no cross-origin CORS access.

Notifications can show thread names, directories, and remote host aliases on the
Lock Screen. Notification payloads are encrypted in transit to the push provider.
Delivery is best-effort, with a one-hour provider TTL, a bounded in-memory delivery
queue, and no durable retry/replay of missed events. The backend must be running
and online when the event occurs. Invalid/expired subscriptions are removed after
404/410 responses. Reopen Settings to check the subscription and enable it again
if needed. Connectivity and iOS notification/Focus settings can delay or silence
alerts; actual iPhone background delivery needs device verification.
