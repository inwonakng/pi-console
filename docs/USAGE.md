# User guide

For installation, start with the [README](../README.md). For development and
releases, see [Maintaining pi-console](../MAINTAINING.md).

- [Conversation controls](#conversation-controls)
- [Sessions and dialogs](#sessions-and-dialogs)
- [Projects](#projects)
- [tmux integration](#tmux-integration)
- [Configuration](#configuration)
- [Access modes](#access-modes)
- [Project trust](#project-trust)
- [Subagents and extensions](#bundled-pi-extensions)
- [Optional dependencies](#optional-dependencies)
- [Zotero references](#zotero-references)
- [LaTeX graphics](#optional-latex-graphics-in-tmux)

## Launch and service controls

`pi-console` ensures the local service and selects the invocation directory.
The first prompt creates a session; an unused frontend creates none.
`--overview` and `--sidebar` show discovery without creating a conversation.
`--resume ID` attaches to a live service conversation or restarts a stopped one.
It does not start a replacement owner when the target is unavailable.
Legacy file-based history remains available through `pi-stable`/`pi-dev --session PATH`.

Closing Neovim detaches; work, accepted prompts and pending approvals remain owned
by the service. `:PiHosts` / `<leader>ph` manages local profiles and paired HTTPS hosts.
Select a host, then "Attach current frontend" to switch this conversation frontend to it.
`:PiCd` / `<leader>pD` chooses a directory on that host. These selections leave existing
sessions running. After [pairing](#pair-hosts), explicit remote launches accept
`--remote https://HOST:8444`; remote creation selects a directory on that host, never
this machine's cwd. The service listens on all IPv4 interfaces, port `8444` by default
(`8443` for dev). `server status` reports candidate URLs.

`server status` reports running/selected builds and restart needs. `server
stop|restart|disable` saves/stops idle conversations but refuses active work,
accepted queues, approvals and transitions. `--force` intentionally interrupts
owned work while retaining data. Installation never enables startup; use `server
enable` explicitly. Local startup discovers `pi` on PATH and requires Pi >=1.3.0;
installation itself does not require Pi. Startup PATH is captured without
shell rc files; login/logout and sleep constrain execution. See
[environment and startup](../server/README.md#service-environment-and-startup).

## Conversation controls

The prompt and transcript are Neovim buffers. Use normal editing and search
commands, and press Ctrl+Enter to send a prompt. `<leader>` means Space in
normal mode; `<leader>?` opens context-sensitive help.

### Prompts and tool output

Ask Pi for a diagram or mockup to see it inline in an assistant response. A closed
`html preview` fence displays a static preview. In Neovim, press `<CR>` on the
opening fence to switch between the preview and its HTML. In the web UI, expand
**Source** to see or copy the HTML. Plain `html` fences still display code.

Submitting a prompt while Pi is working adds it to a queue. Open the queue with
`<leader>pq` to preview, edit, or delete messages. They run in order after the
current turn finishes. In the message editor, Ctrl+Enter saves; `:q` or `:q!`
closes without submitting further changes.

Consecutive thinking, tool, skill, and permission rows form one activity whose
header summarizes changed files, failures, and steps. Press Enter on
the header to expand or collapse it, or on an individual row to inspect its
output. Activities stay collapsed unless you toggle them; a running item stays
visible below the fold until it finishes.

For workspace changes, the orange statusline shows the change totals. Open a
workspace integration result and press `d` to review its saved diff in Diffview,
even after the workspace has been cleaned up.

To stop the current run, press Escape twice in the transcript buffer.

Pi compacts model context automatically when it is nearly full. To hand off an
idle session, use `<leader>pH` or `:PiHandoff` in Neovim, or **Handoff** under
**Session settings > Session actions** in the web UI. You can add optional instructions. Writing the
briefing runs as a normal turn in the source session and can reuse its prompt cache.
While it runs, you can't submit or queue input. Use the normal Stop action to
cancel without creating a new session.

The source returns to its original branch. The request and response stay in
history on a side branch, out of the main transcript. The new session starts
with the briefing; the next agent gets that briefing and your next message, not
the old conversation or its tool results. In Neovim's instructions editor,
Ctrl+Enter submits and `:q` cancels. Handing off an active task workspace transfers its existing worktree, including
uncommitted changes, to the new session. The new session opens there and waits
for your next message. The source returns to the origin checkout; its worktree
history remains viewable. Resolve any child workspaces before handing off.

### Side conversations

Use `<leader>ps` or `:PiSide` to open the most recently used side chat for this
main session, creating one if needed. Use the same key to hide it.
It has a transcript float above an editable input float. Normal Vim editing,
including Escape and macro recording, remains available. In normal mode,
Ctrl+K focuses the transcript and Ctrl+J focuses the input. Ctrl+Enter sends.
The toggle or `:q` hides both floats without resetting the conversation or draft.

Side conversations use fixed `ask` access mode and built-in file/shell tools
plus codemode, independently of the main agent's access mode. Approvals share
the normal dialog UI and wait their turn if another request is open. The main
agent keeps working; neither side prompts nor answers enter its model context.

The first side prompt references the finalized main-history point. Follow-ups
retain that context even as the main conversation advances. In either side buffer,
normal-mode `<leader>pn` (or `:PiSideNew`) creates another side chat with fresh
main context, preserving the previous chat's history and draft. Inside either
side window, `<leader>s` (or `:PiSides`) opens the side-chat picker, with recent
message previews. Enter switches chats; Ctrl-x deletes the selected chat after
confirmation. Outside side windows, `<leader>s` still picks main sessions.

Only one side chat runs at a time. Switching or starting a new chat while it is
running asks whether to abort it and move; cancelling leaves it running.
`:PiSideAbort` stops only the side run. Abort a running chat before deleting it.
Side chats receive automatic titles using the normal title-model settings.

All side chats are saved in `<parent-session-file>.side.json` and restored on
restart, including the most recently selected chat. Existing single-chat state
and older embedded journals are migrated without rewriting the parent history.
Main-context references do not duplicate the main transcript; inherited context
is materialized only for the side agent's temporary session. Send a main prompt
first to create the saved parent session. Navigating within the parent's history
does not rewind side chats. If a chat's referenced history point is deleted,
its saved transcript remains readable, but sending requires a new side chat.
Deleting or trashing a saved parent also removes its side-state file.
A different main session has its own side chats. Stop side work before restarting.

### Restarting

Use `<leader>pr` or `:PiConsoleRestart` to restart only the frontend in the same
terminal, retaining the selection, drafts and unresolved request IDs. Execution
continues independently. Attach/reconnect automatically acquires control if unclaimed;
otherwise it stays view-only. Mutations are never replayed.
This requires launching through `pi-console`. Installed frontends restart into the
latest installed release; source checkouts reload their own files.

After an update, open installed frontends restart themselves once their host runs
the newly installed build. Unsaved regular files and workspace file edits ask
before being discarded; other unsent drafts stay available in `:PiDrafts`.

To explicitly restart the selected Pi session, use `<leader>pR` or `:PiRestart`.
To change the running service release, use `pi-console server restart`; active
work refuses unless interruption is explicitly authorized. Check frontend identity
with `:PiConsoleVersion`, and service builds with `pi-console server status`.

## Sessions and dialogs

See the [screenshots in the README](../README.md#screenshots) for examples of these views.

### Session overview

This is where I go when I've lost track of which conversation is doing what.
It lists open sessions, whether they're working, idle, done, or waiting for me,
and their directories and workspaces. `Done` means a turn finished normally while
I was elsewhere; focusing that conversation clears it to `Idle`. `Waiting` means
an outstanding question or approval still needs a response. Reopened sessions
start idle; unread status is not saved.

Sessions are listed by [project](#projects), with threads of every host together and
sessions without a project last, under `No project`. A project's row shows the status of
its coordinator. The rows below it show problems, and threads that wait for a host or
failed to start. In the overview, a session's second row also shows the branches it published.

The overview and sidebar share a local display order. Pins (``) stay within
their projects. Press `p` in the list or `<leader>pp` in the session view to pin a
saved session and keep it visible after its window closes and across restarts,
with status `Stopped`. Enter attaches here to an open session or explicitly
resumes a stopped pin on its owning host.
Unpinning a closed session hides it, without removing its history or project.

Both lists use the same controls:

| Binding | Action |
|---|---|
| `j` / `k`, arrows | Select a project, a session or a row below a project |
| `Tab` | Expand/collapse a project or a session's running subagents |
| `Enter` | Open a project's coordinator, focus/reopen a session, or show a problem or waiting start in full |
| `J` / `K` | Move a session within its project, or reorder a selected project |
| `n` or `<leader>pn` | Start a thread yourself in the selected project |
| `<leader>pN` | Overview only: new conversation with the selected session's host, directory and project |
| `<leader>gs` | Overview only: search the project's sessions, including stopped ones |
| `<leader>ga` | Move a session to a project or to none |
| `<leader>gn` | Create a project |
| `<leader>gr` / `<leader>gc` | Rename the project / change its color |
| `<leader>gi` / `<leader>ge` | Edit the project's instructions / its repositories, tools and merge setting |
| `<leader>gm` | Read one of the project's memories |
| `<leader>gx` / `<leader>gu` | Archive the project / unarchive one from a list |
| `p` | Toggle a session's pin |
| `dd` | Kill/close a session, cancel a waiting start, or dismiss a failed one |
| `H` | Show one host only |
| `<leader>?` | Show the list's keys |

Project keys act on the project of the selected row. Closing an unpinned session hides
its row but preserves its project and position for reopening. The project's color shows
on its row, as a side bar on session rows, and after the directory in the session header.

Collapsed projects show session-status icon counts. Collapsed sessions show their
running-subagent count; expanded sessions show one display-only row per running
subagent. Collapse state is independent in each viewer. These are highlight-only
lists, with the normal cursor restored in inputs and dialogs. Ordinary Neovim
scrolling is unchanged; there are no Shift-Enter or Ctrl-x list bindings.
The overview also provides `/` to filter and `c` to clear the filter. Filtering
hides projects without a match. I keep the overview
bound to `<prefix>o` so I don't have to remember where each conversation lives.

<details>
<summary>Session picker and transcript preview</summary>

When I want to pick up an older conversation, I search for it here and check
the transcript preview before opening it. Like the other pickers, this uses
[fzf-lua](https://github.com/ibhagwan/fzf-lua). Search uses ripgrep regex over
the displayed title, directory, and timestamp; `/projects/pi-console` matches that directory.
You can also select several sessions at once to archive or delete them.

</details>

<details>
<summary>Conversation tree</summary>

`<leader>h` opens the conversation history tree on the active turn. Selection
uses a line highlight, without a text cursor; search and other editors retain
the normal cursor. Assistant messages and their tool round-trips stay grouped
into turns; the lower pane previews the full text. The compact header highlights
common keys in blue; `<leader>?` shows all bindings, including preview scrolling,
summary jumps, and refresh.

- `b` toggles the full tree and the current branch. `o` cycles entry-type filters.
- `/` searches full user/assistant turn text with fuzzy matching, keeping tree
  order and dimmed ancestors for context. Enter accepts the search without
  navigating the conversation; `n` / `N` select the next/previous matching turn.
  The preview highlights matches. Use `/` and clear the query to restore the tree
  while keeping the located turn selected; Esc cancels search editing.
- Enter jumps to a turn; `S` jumps with a branch summary. Both preserve history.
  Jumping to a user turn replaces the current input with that turn's text.
  Other jumps leave the input alone.
- `f` forks just before the selected user turn and opens the new session in a
  new tmux window, with the selected turn's text in the input. The original
  stays open.
- `c` clones the path through the selected user/assistant turn, **including it**,
  into a new session in a new window. The original stays open. Cloning is blocked
  inside managed workspaces; return to the origin checkout first. This copies
  conversation history, not project files or rollback snapshots. Permission
  grants and live workspace ownership are not inherited.
- `d` deletes the selected turn and **all descendants**, including other branches
  below it. Choose **History only** to keep existing file changes (existing
  workspace cleanup rules still apply), or **History + undo work** to also roll
  back recorded changes on the active path. Undo work is offered only for turns
  on that path. Confirmations describe affected history, files, and workspaces;
  arbitrary external effects cannot be undone.
- `<C-f>` / `<C-b>` scroll the preview, `r` refreshes, and `q` closes the tree.

</details>

<details>
<summary>Tool output and reasoning trace</summary>

Tool output, reasoning traces, and skill invocations open in floating buffers
when you want a closer look.
Press `q` to close it, or use `<C-h/j/k/l>` to return to the conversation.

Codemode's internal tools stay within its parent call rather than appearing as
separate transcript entries. Its detail view shows JavaScript-highlighted source
and wrapped output, reading Pi's full saved output when available. If that
temporary file is unavailable, the view labels the truncated recorded fallback.

</details>

<details>
<summary>Question picker</summary>

When the agent asks a multiple-choice question, you can pick an answer or type
your own. Questions and approvals temporarily replace the input pane, preserving
your draft. Use Ctrl+h/j/k/l to move between the picker and transcript, including
side-by-side layouts. The picker stays visible and retains its selection while
you read the conversation. Esc leaves terminal-input mode; Ctrl+q cancels the
request. Other pickers stay unavailable until the pending request is resolved.
Freehand input uses the same pane: Ctrl+Enter or Ctrl+s submits in normal or
insert mode; Ctrl+q cancels. Answering, cancellation, or expiry restores the input
draft and pane height. Esc Esc in the transcript aborts Pi and clears its pending
action. Side-conversation requests use the side input pane; its windows stay open
until you answer, cancel, or abort side work. `:PiPending` focuses the action, or
shows an inspect-only view for viewers.
This presentation also works for
standard dialogs from other extensions. The question tool itself is supplied by a
separately installed extension.

</details>

## Projects

A project keeps related sessions together, across directories and hosts. It has
instructions, repositories, settings and a memory that its sessions share.

- A **thread** is an ordinary session that belongs to a project. It works in one
  directory on one host. You can open any thread and talk to it.
- The **coordinator** is one special session per project. Tell it what you want done: it
  starts threads for the work, reads their reports and keeps the memory. It has no file,
  shell or web tools.
- The **hub** is the one host that stores the projects and runs their coordinators.

Projects are optional. If you haven't set up a hub, sessions are listed under `No project`.
[PROJECTS.md](PROJECTS.md) explains the design, and the
[service reference](../server/README.md#projects) has the files, limits and exact rules.
For the browser, see the [web UI](../web/README.md#behavior).

### Set up the hub

Choose one machine that is usually on. In `:PiHosts` on that machine, select the built-in
local host, choose **Make project hub**, then **Restart server**. Or edit its
[hosts file](#configuration) (`hosts-dev.yaml` for dev, `hosts.yaml` for stable):

```yaml
version: 1
hosts:
  - alias: desktop
    hub: true
  - alias: laptop
    remote: https://laptop:8444
```

Set `hub: true` on the entry without `remote` or `root`. If one exists, edit it rather than
adding another. Restart with `pi-console-dev server restart` (stable: `pi-console server restart`).
Remove any old `server.projects` section from the general settings file.

On other machines, register the hub as a remote host and [pair](#pair-hosts). They discover
its role when they connect. Aliases can differ. Keep each machine's hosts file local;
the general settings file can be shared. The hub sends project settings, instructions
and memory to its connected execution hosts. Grant the hub sessions and projects on
those hosts.

### Create a project

Press `<leader>gn` in the overview and enter a name and an ID. The ID is used in file and
branch names and can't be changed later. Then press `<leader>ge` to add repositories:

```yaml
merge: ask
tools: []
repos:
  - remote: git@github.com:me/app.git
    paths:
      <host ID>: /home/me/app
    host: <host ID>
    checks: <host ID>
```

- `paths` has the checkout on each host. The IDs of your hosts are listed at the top of the text.
- `host` is where the coordinator starts threads for this repository unless you name
  another host. Without it, that is the hub.
- `checks` is the host for [checks](#check-on-another-host). Both are optional.
- `merge` is the integration mode of threads that the coordinator starts: `ask`, `allowed`,
  or `allowed-push` to also commit and push.
- An empty `tools` list keeps your defaults. A plain list selects tools by name or `*`
  pattern; listing `workspace` also selects `check_on_host` for ordinary project threads.
  A list of `+name` and `-name` entries changes the defaults instead. For example,
  `[+workspace]` turns on the [workspace tool](#bundled-pi-extensions) for this project.

A project needs no repository. Its threads then start in a directory that pi-console keeps
for the project on each host.

Here and in the instructions, `:w` saves to the hub. If someone changed the same text
there meanwhile, yours is kept and the current version opens beside it: merge, then `:w`
again. `:w FILE` only writes a copy. Unsaved text survives closing the pane and is offered
the next time.

`<leader>gx` archives a project. It is hidden except while one of its threads is running,
and its reports wait until you unarchive it with `<leader>gu`.

### Talk to the coordinator

Press Enter on a project, or `<leader>gg` in one of its threads. The first time, this
creates the coordinator. Describe the work as you would to any session. You can name a
host, ask how a thread is doing, or have it send a thread a follow-up.

Threads that it starts appear in the project and can edit files in their workspace. Each one
reports back when it is done, which starts a turn in the coordinator. Messages between them
never count as your approval, so permission questions still come to you. The coordinator can't
stop a running thread; open the thread and stop it there.

A coordinator can't be cloned, forked, handed off or moved, and has no side chat or workspace.

### Start a thread yourself

Press `n` on a project, or `<leader>pn` in its coordinator. Choose a host, then one of the
project's checkouts there or another directory. In a thread, `<leader>pN` opens a new one
with the same host, directory and project.

`<leader>ga` moves an existing session to a project or to none. Wait until the session is
idle and has answered any coordinator work already accepted on its host. Ordinary messages
still waiting for the host are refused if their project membership changed. Check results
still go to the thread that asked for them.

The new coordinator cannot read replies or receive summaries of entries from before the
move, even if you switch to an older history branch. Cloning, forking or handing off a thread
also keeps the copied conversation out of its new reports. If you delete the history entry
that marks when a thread joined, the host withholds live replies and summaries for that
membership.

### Instructions and memory

Instructions are yours: what every session of the project should know or do. Edit them with
`<leader>gi`. The coordinator can propose a change, but you always decide.

Memory is the coordinator's: short notes about decisions and results. Every session sees the
first line of each note and can read the rest. Ask the coordinator to add, correct or delete
one. `<leader>gm` shows a note.

Changes reach a session with its next turn.

### Reports

A thread that works for the coordinator reports by itself when it is done, including its
subagents and background commands. What you discuss with a thread yourself is summarized for
the coordinator after the thread was idle for an hour. Press `<leader>gp` in the thread to
report now. If there is nothing new or nothing worth keeping, no report is made.

The summary is written by a model of the provider that the thread used last, by default the
cheapest one. Set `thread-report.provider-models` on the thread's host to choose another; see the
[example configuration](../pi/pi-console-config.example.yaml).

### Threads on other hosts

If the coordinator starts a thread on a host that is offline, the start waits. The project
shows it as `Waiting for <host>`, and it runs when the host returns, never on another host.
`dd` cancels a waiting start or dismisses a failed one, and Enter shows why it failed.

If the hub is offline, the last known projects are marked `offline`. You can keep working,
move sessions between projects or start threads by hand on connected hosts that support
projects, using the last known project list. Starting in a project's home directory requires
that host's local copy of the project. Opening coordinators and changing project definitions
or instructions require the hub.

### Publish a branch

When another host needs unfinished work, a thread can push its active workspace to a branch
of its own, `pi/<project>/<thread-name>-<short-id>`. Ask for it, or let the agent use
`workspace action=publish`. This integrates nothing and leaves your checkout alone. The
remote must belong to one of the project's repositories, and a branch that someone else
changed is not overwritten.

- **Your uncommitted edits** are not published. Where the thread changed the same lines,
  nothing is pushed and the conflict is reported. One case can't be told apart: if the thread
  copies uncommitted text of yours to another place, or moves an untracked file of yours and
  rewrites most of it, that text counts as the thread's work and is published.
- **Your commits** that the remote does not have are shown to you first, in every access mode.
- **Access modes:** otherwise `edit`, `auto` and `full` publish without asking, `ask` asks,
  and `readonly` refuses.

The remote branch is deleted once all its work is integrated, committed and pushed. If you
push later, it goes the next time a thread enters or integrates a workspace in that
checkout. It stays when its work is not merged, was undone or reverted, or when someone else
changed it. An integration that you committed yourself is not recognized; delete that branch
yourself. Archiving or deleting the thread keeps the branch. Discarding a workspace asks
about it, and keeps it when no question is shown, as in integration mode `allowed`.

Undo and revert do not bring back a deleted branch. Its last commit stays in your checkout
for at least 7 days, in `refs/pi/workspaces/<id>/thread-branch`.

### Check on another host

A thread can have something checked on another host, for example a test that only runs on a
Mac. Ask for it; the agent uses `check_on_host`. This publishes the active workspace as above,
and a separate thread on that host runs the check at exactly that commit. The result comes
back as a message. If the host is offline, the check waits for it. Without a named host, the
repository's `checks` host is used.

The check has its own worktree with edit access, without your ignored files or installed
dependencies. It uses the project's tool selection with `workspace` and `check_on_host`
excluded. If a command needs approval, such as for network access, that thread waits for you.
Its edits are never integrated. When it is done and nobody has it open, its worktree is
removed and the thread is archived. If the branch was deleted or restarted before the check
began, nothing is run and the thread that asked is told so.

## tmux integration

Run this once to enable the installed release's shortcuts:

```sh
pi-console tmux setup
```

For a development checkout, use `pi-console-dev tmux setup` instead. Running
either command selects that version for the shortcuts; installing or updating
alone does not switch between release and development.

Setup backs up changed configuration and adds a managed block to `~/.tmux.conf`
(or the existing `$XDG_CONFIG_HOME/tmux/tmux.conf`). It preserves symlinks and
unrelated settings, and applies the bindings to the current/default running
server. If no server is running, they take effect next startup. A custom
`tmux -f` configuration must source this main configuration.

| Key | Action |
|---|---|
| `<prefix>g` | Toggle the conversation popup |
| `<prefix>G` | Start a conversation in the agents session, using the current pane's directory |
| `<prefix>o` | Open or focus the overview; close the popup if already focused |
| `<prefix> C-o` | Toggle the sidebar in the current window |

The popup uses a modal pane on servers that support it. Closing it leaves the
conversations running. Release and development builds use separate central popup
sessions, but their overview lists can show conversations from both and from any
other session on the same tmux server.

For independent terminal windows, create a separate tmux session in each and run
`pi-console` or `pi-console-dev` there. `<leader>pN` opens a new conversation tab
in that same tmux session, inheriting the current host, workspace directory and project.
Its worker starts immediately; closing it before any work is accepted removes the unused session. `<prefix>G` always
creates in the channel's central agents session and opens its popup when invoked
from another session; `<prefix>g` toggles access to that popup.
The overview stays global: selecting a running conversation visits its existing
location; reopening a stopped conversation creates a tab in the overview's own
session. Enter in the overview/sidebar carries the sending tmux client's identity,
so a cross-session jump switches only that terminal or popup, even when several
clients display the overview. Clients attached to the same tmux session still
share that session's selected window; use separate sessions for independent tabs.
The client bridge is installed automatically when either list opens and preserves
any existing root Enter binding outside an active overview/sidebar list.

Focus the sidebar with normal tmux pane navigation, then use the
[overview controls](#session-overview). Press `o` for the full overview or `q`
to close the sidebar. It needs at least 20 columns of available space and stays
in the window where you opened it.

Each window displays its label followed by one status icon per conversation
pane, ordered by numeric pane ID. Icons show activity independently: blue for
working, yellow for waiting for you, green for a completed unread turn, and red
for an error. Focusing a completed conversation clears its unread indicator.
Icons follow panes when moved, disappear when their frontend exits, and do not
become part of the actual window name.

A single conversation in an automatically named window uses its short Pi slug;
launcher-created tabs do too. The title model generates both the full title and a
1–4-word lowercase, dash-joined slug (for example, `zotero-tag-cleanup`) in one
request. The overview and history picker keep the full title. Both labels are
saved with the conversation and restored on reopen.

Existing sessions without a slug keep the truncated-title fallback; reopening
one does not request a model call. Use `/pi-retitle` to regenerate both labels.
An explicit Pi rename (`/pi-title` or `/pi-rename`) clears the previous slug and
uses the new title until regenerated. Failed generation keeps the existing
labels, or uses the deterministic title fallback for an untitled conversation.

Manually named tmux windows retain their label, and renaming a window overrides
only the label, not the icons. Multi-pane windows
keep their existing label instead of choosing between conversation titles.
Standard tab formats display labels up to 40 characters; themes with their own
name expression keep their formatting. The full window name and overview title
remain available.
When the last conversation leaves, the previous tab display format is restored.

Rerun setup after updates to pick up changed bindings, and close and relaunch
frontends to use the new release. When enabling focus reporting for the first
time, detach and reattach existing tmux clients. Graphics need the
[separate setup below](#optional-latex-graphics-in-tmux).

## Configuration

Machine-specific hosts are saved in `${XDG_CONFIG_HOME:-~/.config}/pi-console/hosts.yaml`.
Dev uses `hosts-dev.yaml` in the same directory. Add hosts directly in the file
or use `:PiHosts` to manage connections. Connection changes are picked up automatically. Changing the [hub role](#set-up-the-hub) requires a server restart:

```yaml
version: 1
hosts:
  - alias: workstation
    remote: https://workstation:8444
    permissions: {sessions: true, projects: true, bash: false, browserPairing: false}
```

Use `remote` for an HTTPS origin or `root` for an absolute local service directory.
`alias` defaults to the endpoint. `enabled: false` suspends remote access in both
directions on this machine, without deleting its pairing. An entry without an endpoint
configures the built-in local source. Duplicate endpoints and remote identities are rejected.

Permissions on a remote entry describe **what that peer may do on this machine**.
Edit the receiving machine's YAML or select **Edit incoming permissions** in `:PiHosts`.
`sessions` allows ordinary session operations, subscriptions, restart and updates.
Session control can run code as the server user. `projects` governs project and thread
RPCs; those can start project work and are also for trusted peers. Direct Bash access
requires `bash: true`; `bash: false` does not sandbox session or project control.
With `sessions`, `browserPairing` lets the peer grant browsers owner access to this
machine. Turning it off does not revoke previously approved browsers.
Registration and pairing save the defaults shown above without overwriting explicit grants.
Changed grants disconnect live peer streams; peers must reconnect.

### Pair hosts

Start both servers on the same channel. In `:PiHosts`, add the other machine as an
**HTTPS peer** on each machine (or select an existing entry and choose **Pair host**).
In the pairing float, press `r` (**Receive pairing**) on one machine, then `s` (**Start pairing**)
on the other. Compare the codes aloud or through another channel you trust. On each machine,
press `gY` and enter the code shown on the other machine. If the codes differ, press `q` or
`Esc` to cancel. Attempts expire after two minutes.
Each machine can then connect to the other, subject to the other machine's permissions.

**Revoke pairing** ends incoming and outgoing trust on this machine and keeps the
registered entry. **Forget** also removes the entry. Neither changes the other
machine. If you intentionally replaced a peer's certificate, revoke it before pairing
again. If its service ID also changed, use **Reset peer identity** before pairing.
Legacy `http://` entries keep their host and port and are always dialed over TLS.
Old service ID pins are still checked. Upgrade and restart both servers before pairing;
there is no plaintext fallback.

For headless hosts, register the entries in YAML and run `pi-console server receive-pair
--peer https://OTHER:8444` on one machine and `pi-console server pair --peer https://OTHER:8444`
on the other (use `pi-console-dev` and the dev port for dev). Compare and type the displayed
code on both terminals. `server peer-status`, `revoke-peer`, and `reset-peer` take the same
`--peer` option.

### Run Bash on a paired host

Ask Pi to run the command on the host by its exact, case-sensitive alias. For example,
`bash({host: "workstation", command: "pwd", timeout: 10})` runs on `workstation`.
Omit `host` for the usual local Bash tool. A missing match, offline host, or denied
request never falls back to local Bash.

Remote Bash requires a service-managed session in `full` mode and an explicit
incoming `permissions.bash: true` grant **on the destination**, on the entry for the
source service. Standalone Pi, subagents, checks, and project coordinators cannot use it.
It runs in the destination service account's home with that account's access. Use only
foreground commands and leave out local sandbox options and `background`. The timeout
defaults to 60 seconds (0.01–300 seconds); combined output is capped at 48 KiB or 2,000
lines. The transcript labels the target host, including in folded activity.

Interrupting the call, losing the service connection, or revoking the grant stops the
managed process group. Side effects already made are not undone. If a result is
unconfirmed, check the destination before trying again.

### General settings

Copy [the example configuration](../pi/pi-console-config.example.yaml) to
`${XDG_CONFIG_HOME:-~/.config}/pi-console/config.yaml` for stable or `config-dev.yaml`
in the same directory for dev, and change only the settings you need. Dev does not
fall back to the stable file. Existing `~/.pi/agent/pi-console-config.yaml` files are no longer read;
move your settings to the new location manually. Pi-owned settings remain in Pi's
agent directory. Access and integration settings apply on the execution host.
The main defaults are:

```yaml
notifications:
  default: enabled
integration-mode:
  default: ask
access-mode:
  default: ask
  read-paths: ["/"]
  write-paths: ["/tmp"]
  macos-denial-monitor: false
```

- Desktop notifications accept `enabled` or `disabled`. In Neovim, `<leader>n`
  overrides the local service's default for the selected session. WebUI device
  and session opt-ins are separate.
- Integration mode `ask` requests confirmation before integrating or discarding
  workspaces. `allowed` skips that confirmation. Choose with `<leader>I`.
- Access mode controls file and shell permissions, as described below.

Saved choices in a conversation take precedence over the execution defaults. Changing a
default does not immediately change the active session. Read/write path changes
apply to subsequent tool calls.

Path lists accept absolute or `~/` paths, include descendants, and do not accept
wildcards. They add to the workspace/system access built into each mode.
`read-paths: []` removes the default permission to read everything;
`write-paths: []` removes automatic writes to `/tmp`.

Every Pi process also has a writable scratch directory, exposed to Bash as
`$TMPDIR` and removed on shutdown. The example config includes an optional
`temp-dir-prefix` for changing its location.

## Background commands

The agent can explicitly launch `bash` with `background: true` and use
`bash_control` to list, inspect, or stop its jobs. Inspection returns status and
bounded stdout/stderr together; `wait: true` waits for completion. Reading a
finished result consumes its pending notification, without a separate join or
acknowledgment. Otherwise completion automatically notifies the agent once.
Foreground Bash is unchanged. Jobs have independent stdout/stderr logs, survive replies and frontend
detach, and stop when their owning runtime ends. No interactive stdin or PTY is
provided. Permission-mode changes affect subsequent admissions, not running jobs.

In Neovim, use `:PiJobs` or `<leader>pj`. Select a job for details:

- `j`: wait for completion; `s`: stop (also works while waiting).
- `c`: cancel only the join wait, leaving the command running.
- `o` / `e`: stdout / stderr. Output is read remotely in bounded pages:
  `n` next, `p` first, `r` refresh from the beginning, `q` close.
- `r`: refresh details; `l`: return to the list; `q` / Escape: close.

Job controls require session control (`:PiControl`). Running commands have their
own count in the statusline and overview/session list, separate from subagents.
Unresolved cleanup is shown separately and continues to block destructive actions.
Viewing and UI/native waits do not consume an agent notification. Explicit stops
cancel automatic notification, including when the caller cancels its wait for
cleanup. The agent's inspection of a finished job consumes its notification.

Native Pi offers `/pi-jobs list [offset]`, `status <jobId>`,
`output <jobId> [stdout|stderr] [byteOffset]`, `join <jobId>`, `stop <jobId>`, and
`cancel-wait <waitId>` (all prefixed with `/pi-jobs`). Join prints its wait ID and
leaves commands available. These commands use notifications, not transcript entries.

Interrupt stops the agent before asking whether to stop its background commands.
No/dismissal leaves jobs running; headless operation does not wait for an answer.
Interrupt permanently cancels automatic continuations for jobs already started,
including notifications that are pending or whose jobs finish later. New user
input does not re-enable them; newly launched jobs notify normally. Jobs, output,
and live counts remain inspectable. A job with `completion: suppressed` has its
notification cancelled, not necessarily its process stopped: its execution state
still reports whether it is running or finished. Logs and metadata remain
inspectable after resume without restarting commands, adopting old PIDs, or
replaying notifications. A retained side job's output is authorized through its
parent session and immutable owner manifest; it is not a cross-owner live control.

Rollback checkpoints enroll only explicit `edit`/`write` paths within the task
workspace, including no-diff edits. Bash-only paths are not enrolled. Checkpoints
restore whole files: later changes by another actor to an enrolled file may be
captured and restored too. Existing after-state conflict checks still apply. Active
or unresolved jobs block rollback and destructive workspace/runtime transitions;
terminal unread results do not.

## Access modes

**Reads are unrestricted by default, including credentials and private files.**
The shell also inherits its normal environment. Choose a mode with `<leader>A`.

| Mode | File access | Shell network access |
|---|---|---|
| `readonly` | Configured reads; writes only to scratch space | Denied |
| `ask` (default) | Configured reads/writes and scratch space; approval for additional access | Approval required |
| `edit` | Same as `ask`, plus workspace writes | Approval required |
| `auto` | Same as `edit`; a classifier model reviews requests for additional access | Classifier review |
| `full` | Unrestricted host-user access | Unrestricted |

Existing grants can also allow access. In `readonly`, grants and configured write
paths cannot enable writes outside scratch space. Outside `full`, a wider write
permission never covers `edit` or `write` on a repository's Git configuration, hooks
or `.git` file: each file needs its own approval, because Git can run commands from it.

The console's own Git commands, such as those that create or integrate a workspace, also
run in a sandbox in every mode: hooks, filters and merge drivers get no network and
can write only what the operation needs. A hook that installs packages, or Git LFS files that
are not downloaded yet, can therefore make an operation fail; run `git lfs fetch` or
the installation yourself. Fetch, push and commit signing run outside the sandbox and are
refused if repository settings come from a file other than the repository's main
`.git/config`, or if Bash or a subagent could write to its Git directory, unless the
session started in that checkout. If the sandbox cannot start, these operations stop with
an error, except in `full`, where they run without it.

These operations also do not run a `reference-transaction` hook, and fail in a partial clone
when they need an object that is not there yet. Repositories in the reftable format, or
where `.git`, `.git/objects`, `.git/refs` or `.git/HEAD` is a symbolic link, are refused. If Pi
is killed while it changes your checkout, Git stops halfway: some files may be missing, and
`.git/index.lock` may be left behind. Git's snapshot under `refs/pi/workspaces/` keeps the content.

### Auto mode

In `auto`, a classifier model answers requests that `edit` would show you:

- **Allow** covers that one request and is not recorded in the transcript.
- **Deny** returns the reason to the agent and is recorded in the transcript.
- **Ask** opens the normal approval dialog, as does a request that no classifier
  model could answer.

The classifier can allow unsandboxed commands, which have unrestricted host
access. It sees your messages, the agent's tool calls and the pending request,
but not tool output or the agent's messages. It does not review commands the
sandbox already allows, including deletes inside the workspace. It can make
mistakes; use `edit` when you want to approve each request yourself. Entering an
external project still asks you, and integration follows its own setting.

Set the classifier for each model provider you use; there is no default model.
A list is tried in order:

```yaml
auto-permission:
  provider-models:
    provider-id: [first-model-id, fallback-model-id]
```

With a classifier configured, `auto` takes effect immediately. Pi checks the
classifier in the background when you enter `auto`, switch providers, or reopen
an `auto` conversation. If the check fails, Pi notifies you and switches to
`edit` for manual approval. `<leader>a` skips `auto` when the current provider
has no available classifier model.

Subagents do not use `auto` themselves. In an `auto` conversation, the classifier
also reviews their requests after the orchestrator approves them.

### Responding to approval requests

Check the requested access scope as well as the command's working directory.
Approving a directory includes its descendants.

- File access can be allowed once or for the session.
- Shell network access can be allowed once or with **Allow network for this
  session**. The session choice permits subsequent commands to reach any host,
  including after resuming this conversation, without changing the access mode
  or lifting filesystem restrictions. Commands can send any data they can read,
  including environment values. Sandbox network safeguards still apply, and
  `readonly` mode still blocks shell network access. Existing saved host-specific
  grants also apply.
- An **unsandboxed** command has unrestricted host access, including its child
  processes and future edits to scripts it runs. Choose **Allow once**, **Deny**,
  or one of three session scopes:
  - **Allow this command outside the sandbox for this session**: only the exact
    command text and canonical working directory.
  - **Allow any command outside the sandbox from this working directory for this
    session**: any command starting in that exact canonical directory, not its
    descendants.
  - **Allow any command outside the sandbox for this session**: any command,
    regardless of its working directory.
  A working-directory scope controls which executions qualify, not what they can
  access: commands can still change directories, access other files, spawn child
  processes, and use the network. These grants do not change the access mode or
  move normally sandboxed commands outside the sandbox.
- On macOS, Unix-socket approval grants access to the named socket paths, which
  may expose local services. It does not grant file writes or network access.
  Path-scoped socket grants are unavailable on Linux.

Unsandboxed and socket approvals expire on session/branch replacement or process
exit. Saved file and network grants survive resume. Grants are not inherited by
new conversations, forks, or subagents.

A sandbox error can occur after a command has partly run. Check what changed
before approving another attempt; the console does not automatically rerun it.

On macOS, the diagnostic log reader is off by default to avoid continuous idle
CPU use. Sandbox restrictions and approval rules remain enforced. Command output
and exit status are retained, and directly recorded proxy denials still produce
blocked-command reports. A program that suppresses a filesystem or socket denial
and exits successfully may therefore appear to succeed.

For troubleshooting, set `access-mode.macos-denial-monitor: true` in the config
and start a new Pi session. This restores the existing best-effort OS-log
collection, including reports for some commands that exit zero. The reader runs
continuously until session shutdown, including while idle. Set it back to
`false` and start a new session when finished. Linux monitoring is unchanged.

## Project trust

Project trust controls loading project configuration and executable resources.
It is separate from the access modes above; `AGENTS.md` alone does not require
trust approval. "Project" here means the directory Pi works in, not one of your
[projects](#projects).

When a project needs a decision, agent work waits for you to trust the project,
trust its parent folder, trust it for this conversation, or decline. The dialog
uses the input pane; Ctrl+h/j/k/l moves between it and the transcript. Ctrl+q
declines for the conversation.

A conversation-only choice survives restarts but does not apply to unrelated
projects or new conversations. Managed workspaces inherit their originating
project's decision. Trust setup errors leave agent work blocked.

## Bundled Pi extensions

The console includes access controls, session history and branching, automatic
titles, and notifications. It also includes subagent and workspace tools, which
are disabled by default.

To enable them, merge this into `~/.pi/agent/settings.json` and restart:

```json
{
  "defaultTools": ["+spawn", "+spawn_control", "+workspace"]
}
```

Preserve any existing tool choices. A trusted project's `.pi/settings.json` can
disable these tools with `-spawn`, `-spawn_control`, and `-workspace`.
Tool selection is separate from permissions.

Workers are sessions under their orchestrator, not separate threads or pins.
Expand the orchestrator in the overview and open a worker to see its own
conversation. In Neovim, `<leader>pS` lists workers with session, board, join and
stop actions; in a worker it returns to the parent.
Open the team board with `b` in the overview or `<leader>pB` in a session.
The board starts filtered to the selected worker; use `f` to change the filter
and `/` to search. On the web, select **Team**.

Take control of a live worker and type in its prompt to message it, like any
session. Only the worker sees your message; a busy worker reads it between tool
calls and an idle worker starts a turn. Messages do not grant permissions and
never start new assignments. The `team` tool lets teammates message each other
and the orchestrator the same way. Closed workers, and writers stopped for
review, remain readable but cannot receive messages.

For ignored files, `workspace action=enter ignoredFiles=[...]` copies existing
ignored files into the worktree or reserves paths that do not exist yet. Newly
created ignored files can instead be selected with `ignoredFiles` on
`action=integrate`. Paths are relative to the original working directory. Keep
these files in the worktree: integration applies the Git patch first, then copies
the selected ignored files separately, without committing them. It refuses to
overwrite independently created destination files.

`workspace action=status` (or `/pi-workspace status`) includes host-side Git
status for the worktree and origin after this session's sandbox commands finish
cleanup. Use it to check unexpected files reported by sandboxed `git status`:
Linux sandbox protection placeholders can appear only in the command's view.

In a project's thread, the agent can also [publish its work to a branch](#publish-a-branch)
and [have it checked on another host](#check-on-another-host). Both need the workspace tool.

The bundled `researcher`, `reviewer`, and `verifier` profiles start with
read-only access. The orchestrator can raise a live worker to edit access, or
change its model or thinking level, with `spawn_control action=configure`.
`worker` edits in an isolated child worktree. Custom profiles go in
`~/.pi/agent/agents/` or a trusted project's `.pi/agents/`; project profiles
override user profiles, which override bundled profiles with the same name.

The package also includes the `orchestration` skill for single delegations and
approved tasks. Discover role/model defaults with `spawn_control action=models`.
See [orchestration and role models](ORCHESTRATION.md) for the YAML schema,
selection precedence, sequential writing/review, and personal-skill migration.

The matching bundle loads through `pi-console`, `pi-console-dev`, `pi-stable`,
or `pi-dev`, not plain `pi`. Do not register another copy globally: duplicate
tool registrations can conflict.

Question, todo, web-search, and LiteLLM extensions must be installed separately
through Pi. The console can display standard dialogs from other extensions.
For older web-search setups, move `web-search.providers` out of the console YAML
and into `webSearch.providers` in Pi's `settings.json`.

## Optional dependencies

| Feature | Additional setup |
|---|---|
| Desktop notifications | `alerter` (macOS) or `notify-send` (Linux), installed on the machine that displays alerts, with access to its desktop notification service |
| Workspace diff review | `diffview.nvim` in your regular Neovim configuration |
| Faster file completion | `fd` or `fdfind` |
| Send deleted sessions to the OS trash | `trash` or `gio trash`; otherwise deletion is permanent |
| Zotero completion | [`zotero-tools`](https://github.com/inwonakng/zotero-tools) on `PATH`, logged in with `/zotero-login` |
| Equation rendering | Tools and terminal support described below |

## Zotero references

Install `zotero-tools` on the machine running the frontend and run
`/zotero-login` there once. It saves a Zotero web API key that completion and
the agent's Zotero skill share.

In the prompt buffer, type `@z:paper:`, `@z:collection:`, or `@z:tag:` followed
by a search. Queries can contain spaces. Paper searches match titles, citation
keys, authors, and tags; select a result with the regular completion keys.

Completion runs `zotero-tools completions` in the background and inserts a
link. Cached suggestions appear immediately and refresh at most once a minute;
they remain available offline. It does not read PDFs or notes or change your
library. zotero-tools also provides the agent's Zotero skill and Pi's terminal
UI completion.

## Optional LaTeX graphics in tmux

Display equations use the Kitty graphics protocol through
[nvim-extras](https://github.com/inwonakng/nvim-extras). You need a compatible
terminal such as Kitty or Ghostty, `pdflatex`, ImageMagick, and the TeX packages
in the [renderer documentation](https://github.com/inwonakng/nvim-extras/blob/main/lua/latex_renderer/README.md).
Inline equations use `utftex`.

If your tmux configuration does not already handle graphics passthrough, add:

```tmux
# Adjust this path for a custom installation or development checkout.
source-file "$HOME/.local/share/pi-console/current/tmux/graphics.conf"
```

Reload your main tmux configuration and reopen the popup. This optional file
enables passthrough and installs hooks for nested tmux clients. Its settings
affect every application on that server. Use your own graphics hooks or this
file, not both.

`pi-console tmux setup` does not enable graphics or remove hooks left by older
installations. After removing old hooks from your configuration, they remain
active until removed from the running server or the server exits.
