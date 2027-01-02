# User guide

For installation, start with the [README](../README.md). For development and
releases, see [Maintaining ubipi](../MAINTAINING.md).

- [Requirements](#requirements)
- [Launch and service controls](#launch-and-service-controls)
- [Web setup and browser pairing](../web/README.md#enable-and-connect)
- [Thread controls](#thread-controls)
- [Threads and dialogs](#threads-and-dialogs)
- [Projects](#projects)
- [tmux integration](#tmux-integration) and [Rex integration](#rex-integration)
- [Configuration](#configuration)
- [Access modes](#access-modes)
- [Project trust](#project-trust)
- [Subagents and extensions](#bundled-pi-extensions)
- [Optional dependencies](#optional-dependencies)
- [Zotero references](#zotero-references)
- [LaTeX graphics](#optional-latex-graphics-in-tmux)

## Requirements

The installer checks these dependencies:

- Node.js >=22.19.0, Git >=2.45.0, Bash, curl, tar, npm, `openssl`, `realpath`, and `ripgrep`.
  Git must support `merge-tree --write-tree --merge-base` with raw tree operands.
- For a full client: Neovim >=0.12.0 with `vim.pack.add` and Tree-sitter runtime ABI >=13,
  tmux >=3.4 or Rex, `fzf`, `unzip`, Rust/Cargo, a C compiler, and Tree-sitter CLI >=0.26.1
  (`tree-sitter generate` and `tree-sitter build`; install through a package manager, not npm).
- On Linux, `bubblewrap` and `socat` for command sandboxing.

Pi >=1.3.0 is required only to start a local server.
Both install modes include the server components without requiring Pi. Install Pi
later without reinstalling ubipi. Pairing requires a local server on both
machines. Server startup discovers `pi` on PATH and fails if it is missing or too old.

Initial setup downloads packages, plugins, and parsers, so it needs network
access. A Nerd Font and true-color terminal are recommended.

Neovim HTML previews require a terminal with Kitty graphics and Unicode image
placeholders (such as Kitty or Ghostty). In tmux, enable passthrough with
[`tmux/graphics.conf`](../tmux/graphics.conf). Full installs try to download Chrome
Headless Shell on supported platforms. A compatible Chrome or Chromium on `PATH`
works if the bundle is absent. On Linux the browser needs its system libraries
(including NSS, NSPR and ALSA) and a working Chromium sandbox. Otherwise HTML
stays visible as code.

## Launch and service controls

Run `ubipi` in the directory where you want to work. It starts the local service
if needed and opens a thread while you compose your first prompt. Closing the
window before the service accepts any work removes the empty thread.
Use `ubipi --overview` or `ubipi --sidebar` to list threads without starting one.
`ubipi --resume ID` attaches to a live thread or restarts a stopped one.

Your regular `pi` command shares settings, credentials and history with ubipi.
Avoid editing the same thread in a separate Pi process.

Closing Neovim leaves work running. The service keeps queued prompts and pending
approvals. Open `:UbipiHosts` with `<leader>uh` to manage the network.
Select a host, then "Attach current frontend" to switch this thread frontend to it.
`:UbipiCd` / `<leader>uD` chooses a directory on that host. These selections leave existing
threads running. After [pairing](#pair-hosts), explicit remote launches accept
`--remote https://HOST:8443`; remote creation selects a directory on that host, never
this machine's cwd. The service listens on all IPv4 interfaces, port `8443` by default.
`ubipi server status` reports candidate URLs.

To change the port, pass `--port PORT` to `ubipi server start`, `restart` or `enable`.
Use [browser pairing](../web/README.md#pair-a-browser-or-home-screen-app) to
connect a phone. You can approve the browser in `:UbipiHosts` on any connected host.

### Headless execution host

```sh
curl -fsSL https://raw.githubusercontent.com/inwonakng/ubipi/main/scripts/install.sh | bash -s -- --server-only
ubipi server start
```

Server-only mode needs no Neovim, tmux, fzf, Cargo or Tree-sitter tooling. It includes
the service, bridge and bundled extensions.
Updates without a mode flag preserve the selected mode; use `--full` to switch back.
A full client can open a service thread with `ubipi --resume ID`. See
[service usage](../server/README.md) for private profiles and remote setup.

### Service management

`ubipi update` checks all enabled hosts and skips those it can't reach. Review
the list before confirming: ubipi installs updates and restarts the services
on the listed hosts. It saves and reopens idle threads without interrupting active work.

To update only this machine, rerun the [installer](../README.md#getting-started).
New frontends use the new build. The service keeps its previous build until you
run `ubipi server restart`. Compare the builds with `ubipi server status`.

Installation does not enable automatic startup. Use `enable` for macOS launchd
or Linux user-systemd:

```sh
ubipi server enable
ubipi server status
ubipi server restart
ubipi server disable
```

Stop, restart and disable refuse to interrupt active work, queued prompts or
pending approvals. Use `--force` only if you want to interrupt that work. The
service saves and stops idle threads, and reopens them the next time it starts. Disabling startup preserves histories,
workspaces and credentials.
Startup captures PATH and the discovered Pi path, and finds Node through that saved
PATH without shell initialization.
LaunchAgents require login; Linux execution after logout requires user lingering.
Sleep suspends execution. See [service environment and startup](../server/README.md#service-environment-and-startup).

## Thread controls

The prompt and transcript are Neovim buffers. Use normal editing and search
commands, and press Ctrl+Enter to send a prompt. `<leader>` means Space in
normal mode; `<leader>?` opens context-sensitive help.

| Key | Action |
| --- | --- |
| `<leader>s` | Resume a saved thread |
| `<leader>h` | Open the thread tree |
| `<leader>M` / `<leader>t` | Choose the model / thinking level |
| `<leader>m` | Toggle merge mode between ask and auto |
| `<leader>ua` / `<leader>uA` | Set access and merge to auto / ask, with auto review |
| `<leader>uq` | Review queued prompts |

Inside a fenced code block in any Markdown buffer, `ic` selects its contents and
`ac` also includes the fences. Use them with any operator or in visual mode: `yic`
copies the code and `vac` selects the whole block.

### Prompts and tool output

Ask Pi for a diagram or mockup to see it inline in an assistant response. A closed
`html preview` fence displays a static preview. In Neovim, press `<CR>` on the
opening fence to switch between the preview and its HTML. In the web UI, expand
**Source** to see or copy the HTML. Plain `html` fences still display code.

Submitting a prompt while Pi is working adds it to a queue. Open the queue with
`<leader>uq` to preview, edit, or delete messages. They run in order after the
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
idle thread, use `<leader>uH` or `:UbipiHandoff` in Neovim, or **Handoff** under
**Thread settings > Thread actions** in the web UI. You can add optional instructions. Writing the
briefing runs as a normal turn in the source thread and can reuse its prompt cache.
While it runs, you can't submit or queue input. Use the normal Stop action to
cancel without creating a new thread.

The source returns to its original branch. The request and response stay in
history on a side branch, out of the main transcript. The new thread starts
with the briefing; the next agent gets that briefing and your next message, not
the old thread or its tool results. In Neovim's instructions editor,
Ctrl+Enter submits and `:q` cancels. Handing off an active task workspace transfers its existing worktree, including
uncommitted changes, to the new thread. The new thread opens there and waits
for your next message. The source returns to the origin checkout; its worktree
history remains viewable. Resolve any child workspaces before handing off.

### Side chats

Use `<leader>us` or `:UbipiSide` to open the most recently used side chat for this
main thread, creating one if needed. Use the same key to hide it.
It has a transcript float above an editable input float. Normal Vim editing,
including Escape and macro recording, remains available. In normal mode,
Ctrl+K focuses the transcript and Ctrl+J focuses the input. Ctrl+Enter sends.
The toggle or `:q` hides both floats without resetting the thread or draft.

Side chats use fixed `ask` access mode and built-in file/shell tools
plus codemode, independently of the main agent's access mode. Approvals share
the normal dialog UI and wait their turn if another request is open. The main
agent keeps working; neither side prompts nor answers enter its model context.

The first side prompt references the finalized main-history point. Follow-ups
retain that context even as the main conversation advances. In either side buffer,
normal-mode `<leader>un` (or `:UbipiSideNew`) creates another side chat with fresh
main context, preserving the previous chat's history and draft. Inside either
side window, `<leader>s` (or `:UbipiSides`) opens the side-chat picker, with recent
message previews. Enter switches chats; Ctrl-x deletes the selected chat after
confirmation. Outside side windows, `<leader>s` still picks main threads.

Only one side chat runs at a time. Switching or starting a new chat while it is
running asks whether to abort it and move; cancelling leaves it running.
`:UbipiSideAbort` stops only the side run. Abort a running chat before deleting it.
Side chats receive automatic titles using the normal title-model settings.

All side chats are saved in `<parent-thread-file>.side.json` and restored on
restart, including the most recently selected chat. Existing single-chat state
and older embedded journals are migrated without rewriting the parent history.
Main-context references do not duplicate the main transcript; inherited context
is materialized only for the side agent's temporary thread. Send a main prompt
first to create the saved parent thread. Navigating within the parent's history
does not rewind side chats. If a chat's referenced history point is deleted,
its saved transcript remains readable, but sending requires a new side chat.
Deleting or trashing a saved parent also removes its side-state file.
A different main thread has its own side chats. Stop side work before restarting.

### Restarting

Use `<leader>ur` or `:UbipiRestart` to restart only the frontend in the same
terminal, retaining the selection, drafts and unresolved request IDs. Execution
continues independently. Attach/reconnect automatically acquires control if unclaimed;
otherwise it stays view-only. Mutations are never replayed.
This requires launching through `ubipi`. Installed frontends restart into the
latest installed release; source checkouts reload their own files.

After an update, open installed frontends restart themselves once their host runs
the newly installed build. Unsaved regular files and workspace file edits ask
before being discarded; other unsent drafts stay available in `:UbipiDrafts`.

To explicitly restart the selected Pi session, use `<leader>uR` or `:UbipiRestartThread`.
To restart the servers on all enabled hosts without updating, use `<leader>uR` in the
overview. It skips hosts it can't reach and asks once. Hosts with active work report an error
and keep running. Each server starts the build installed on its host.
To change the running service release, use `ubipi server restart`; active
work refuses unless interruption is explicitly authorized. Check frontend identity
with `:UbipiVersion`, and service builds with `ubipi server status`.

## Threads and dialogs

See the [screenshots in the README](../README.md#screenshots) for examples of these views.

### Thread overview

This is where I go when I've lost track of which thread is doing what.
It lists open threads, whether they're working, idle, done, or waiting for me,
and their directories and workspaces. `Done` means a turn finished normally while
I was elsewhere; focusing that thread clears it to `Idle`. `Waiting` means
an outstanding question or approval still needs a response. Reopened threads
start idle; unread status is not saved.

Threads are listed by [project](#projects), with threads of every host together and
threads without a project last, under `No project`. A project's row shows the status of
its coordinator. The rows below it show problems, and threads that wait for a host or
failed to start. In the overview, a thread's second row also shows the branches it published.
Both lists show the model of running threads and subagents.

The overview and sidebar share a local display order. Pinned threads (``) are
listed first within their project, and `J` / `K` order pinned and unpinned threads
separately. Press `p` in the list or `<leader>up` in the thread view to pin a
saved thread and keep it visible after its window closes and across restarts,
with status `Stopped`. Enter attaches here to an open thread or explicitly
resumes a stopped pin on its owning host.
Unpinning a closed thread hides it, without removing its history or project.

Both lists use the same controls:

| Binding | Action |
|---|---|
| `j` / `k`, arrows | Select a project, a thread or a row below a project |
| `Tab` | Expand or collapse a project or a thread's subagents |
| `Enter` | Open the coordinator, thread or subagent, or read details of a problem or waiting start |
| `J` / `K` | Move a thread within its project, or reorder a selected project |
| `n` or `<leader>un` | Start a thread yourself in the selected project |
| `N` or `<leader>uN` | New thread with the selected thread's host, project, model and thinking level, and outside a project its directory |
| `<leader>ps` | Overview only: search the project's threads, including stopped ones |
| `<leader>pd` | Overview only: measure the project's storage on each host |
| `<leader>pa` | Move a thread to a project or to none |
| `<leader>pn` | Create a project |
| `<leader>pi` / `<leader>pe` | Edit the project's instructions / its settings |
| `<leader>pm` | Read one of the project's memories |
| `<leader>px` / `<leader>pu` | Archive the project / unarchive one from a list |
| `p` | Toggle a thread's pin |
| `dd` | Kill/close a thread, cancel a waiting start, or dismiss a failed one |
| `H` | Show one host only |
| `<leader>?` | Show the list's keys |

Project keys act on the project of the selected row. Closing an unpinned thread hides
its row but preserves its project and position for reopening. The project's color shows
on its row, as a side bar on thread rows, and after the directory in the thread header.

Collapsed projects show thread-status icon counts. Collapsed threads show their
running-subagent count; expand a thread to inspect its subagents. Select one and press Enter
to open its thread. Collapse state is independent in each viewer. These are highlight-only
lists, with the normal cursor restored in inputs and dialogs. Ordinary Neovim
scrolling is unchanged; there are no Shift-Enter or Ctrl-x list bindings.
The overview also provides `/` to filter and `c` to clear the filter. Filtering
hides projects without a match. I keep the overview
bound to `<prefix>o` so I don't have to remember where each thread lives.

<details>
<summary>Thread picker and transcript preview</summary>

When I want to pick up an older thread, I search for it here and check
the transcript preview before opening it. Like the other pickers, this uses
[fzf-lua](https://github.com/ibhagwan/fzf-lua). Search uses ripgrep regex over
the displayed title, directory, and timestamp; `/projects/ubipi` matches that directory.
You can also select several threads at once to archive or delete them.

</details>

<details>
<summary>Thread tree</summary>

`<leader>h` opens the thread history tree on the active turn. Selection
uses a line highlight, without a text cursor; search and other editors retain
the normal cursor. Assistant messages and their tool round-trips stay grouped
into turns; the lower pane previews the full text. The compact header highlights
common keys in blue; `<leader>?` shows all bindings, including preview scrolling,
summary jumps, and refresh.

- `b` toggles the full tree and the current branch. `o` cycles entry-type filters.
- `/` searches full user/assistant turn text with fuzzy matching, keeping tree
  order and dimmed ancestors for context. Enter accepts the search without
  navigating the thread; `n` / `N` select the next/previous matching turn.
  The preview highlights matches. Use `/` and clear the query to restore the tree
  while keeping the located turn selected; Esc cancels search editing.
- Enter jumps to a turn; `S` jumps with a branch summary. Both preserve history.
  Jumping to a user turn replaces the current input with that turn's text.
  Other jumps leave the input alone.
- `f` forks just before the selected user turn and opens the new thread in a
  new tmux window, with the selected turn's text in the input. The original
  stays open.
- `c` clones the path through the selected user/assistant turn, **including it**,
  into a new thread in a new window. The original stays open. Cloning is blocked
  inside managed workspaces; return to the origin checkout first. This copies
  thread history, not project files or rollback snapshots. Permission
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
Press `q` to close it, or use `<C-h/j/k/l>` to return to the thread.

Codemode's internal tools stay within its parent call rather than appearing as
separate transcript entries. Its detail view shows JavaScript-highlighted source
and wrapped output, reading Pi's full saved output when available. If that
temporary file is unavailable, the view labels the truncated recorded fallback.

</details>

<details>
<summary>Question picker</summary>

![Inline choices to resume, fork or clone a thread](../assets/question-picker.png)

When the agent asks a multiple-choice question, you can pick an answer or type
your own. Questions and approvals temporarily replace the input pane, preserving
your draft. Use Ctrl+h/j/k/l to move between the picker and transcript, including
side-by-side layouts. The picker stays visible and retains its selection while
you read the thread. Esc leaves terminal-input mode; Ctrl+q cancels the
request. Other pickers stay unavailable until the pending request is resolved.
Freehand input uses the same pane: Ctrl+Enter or Ctrl+s submits in normal or
insert mode; Ctrl+q cancels. Answering, cancellation, or expiry restores the input
draft and pane height. Esc Esc in the transcript aborts Pi and clears its pending
action. Side-chat requests use the side input pane; its windows stay open
until you answer, cancel, or abort side work. `:UbipiPending` focuses the action, or
shows an inspect-only view for viewers.
This presentation also works for
standard dialogs from other extensions. The question tool itself is supplied by a
separately installed extension.

</details>

## Projects

A project keeps related threads together, across directories and hosts. It has
instructions, repositories, settings and a memory that its threads share.

- Its **threads** each work in one directory on one host. You can open any of them and
  talk to it.
- The **coordinator** is one special thread per project. Tell it what you want done: it
  starts threads for the work, reads their reports and keeps the memory. It has no file,
  shell or web tools.
- The **hub** is the one host that stores the projects and runs their coordinators.

Projects are optional. Each service starts as the hub of its own network, so projects work
before you add any other machines.
[PROJECTS.md](PROJECTS.md) explains the design, and the
[service reference](../server/README.md#projects) has the files, limits and exact rules.
For the browser, see the [web UI](../web/README.md#behavior).

### Move or recover the hub

In **Hosts**, use **Set as hub** on another enabled host with replication on. Stop the
coordinators first and keep both machines online until the new hub takes over. Worker
threads and repositories stay on their original machines.

If the hub is lost, open Hosts on a member with a complete copy and use **Recover hub from
local replica**. Changes the old hub had not synced are missing from that copy. If the old
hub returns, it backs up its data and steps down. Recover on only one machine.

### Create a project

Press `<leader>pn` in the overview and enter a name. Each project needs its own name,
also among archived ones; upper and lower case count as the same. You can change the name
later. Then press `<leader>pe` to edit its settings as YAML:

```yaml
name: app
color: "#81c8be"
merge: ask
review: auto
delivery: ask
tools: []
repos:
  - name: app
    url: git@github.com:me/app.git
    description: Application and service code.
  - ~/projects/docs
```

A tinted band above the field under the cursor shows what it is for and what `<leader>ca` does
there. Completion offers missing fields and allowed values, and mistakes are marked before you
save. `<leader>ca` acts on the field under the cursor:

- `color`: pick a palette color or enter a custom hex color. A swatch beside the value shows the current one.
- `merge`, `review` or `delivery`: pick a value.
- A repository's `url`: pick a local checkout.
- A repository's `description`: draft one from a local checkout.
- `repos`: add a repository from a local checkout.


- `repos` lists repositories by `name`, `url` and `description`. Agents see all three, choose
  by description and can open a repository by name. Names must be unique in the project.
  A bare URL or path is enough: `:w` fills in the name from the URL.
- Drafting a description asks first, then sends the checkout's committed `README.md`,
  `AGENTS.md`, `package.json` and top-level file names to the model that titles threads. The
  draft goes into the buffer for you to edit; nothing is saved until `:w`.
- `url` takes a Git remote URL or the path of a local checkout. Directories complete as you
  type. `:w` replaces a path with the checkout's `origin` URL, read on the machine that runs
  Neovim. Only the URL is saved. Each host clones it with its own Git access, and every
  thread that opens it gets a private checkout of the remote's default branch.
- `merge` sets `ask` or `auto` for coordinator-started threads. The coordinator uses `delivery` for the combined PR.
- `review` is the review mode of threads that the coordinator starts: `off`, `auto` or `required`.
- `delivery` says how [published work lands](#land-published-work) on a repository's default
  branch: `manual`, `ask` or `auto`.
- An empty `tools` list keeps your defaults. A plain list selects tools by name or `*`
  pattern; listing `workspace` also selects `check_on_host` for ordinary project threads.
  A list of `+name` and `-name` entries changes the defaults instead. Project threads
  always have the [workspace tool](#bundled-pi-extensions), which opens the repositories,
  unless you remove it with `-workspace` or a plain list leaves it out.

A project needs no repository.

Here and in the instructions, `:w` saves to the hub. If someone changed the same text
there meanwhile, yours is kept and the current version opens beside it: merge, then `:w`
again. `:w FILE` only writes a copy. Unsaved text survives closing the pane and is offered
the next time.

`<leader>px` archives a project. It is hidden except while one of its threads is running,
and its reports wait until you unarchive it with `<leader>pu`.

### Talk to the coordinator

Press Enter on a project, or `<leader>pp` in one of its threads. The first time, this
creates the coordinator. Describe the work as you would to any thread. You can name a
host, ask how a thread is doing, or have it send a thread a follow-up.

Threads that it starts appear in the project and can edit files in their workspace. Each one
reports back when it is done, which starts a turn in the coordinator. Messages between them
never count as your approval, so permission questions still come to you. The coordinator can
stop threads that it started, also while they work, but not threads that you started, pinned,
or have open or had open within the last minute. A stopped thread keeps its history and
worktree, and continues when you or the coordinator send it a message.

If a thread stops at a usage limit, tell the coordinator to continue it with another model.
It can change the model and thinking level of an idle thread that it started, and retry
the failed turn where it stopped.

A coordinator can't be cloned, forked, handed off or moved, and has no side chat or workspace.

### Land published work

Threads publish their work on branches of their own. The coordinator arranges reviews, combines the
published commits on the current default branch, and has a separate thread check the result.
What happens then depends on the project's `delivery` setting:

- `manual`: nothing. The coordinator tells you which commits are ready.
- `ask` (default): you see the commits, the check results and the combined diff, and the
  change is pushed only if you choose **Allow once**. You are asked in every access mode.
- `auto`: it is pushed when the check passes.

A change whose check failed or did not finish never lands this way. If the default branch, one of the
published branches or the setting changes in the meantime, your approval no longer counts and the
coordinator starts over with the current state. A diff over 256 KiB is cut; the question says so and
shows the command to see all of it.

Afterwards the landed branches are marked as merged on the project board and deleted, except those of
threads you started and of threads that are offline or still in use. Finished threads whose work
landed are stopped and keep their history. The branch lists of threads outside
the board show what the thread's own host recorded, so a landed branch may not be marked there.

Checks run like any other thread, on the hub unless the coordinator names another host. One
that needs network access or another permission waits for you, with `auto` too.

### Start a thread yourself

Press `n` on a project, or `<leader>un` in its coordinator, and choose a host. The thread
starts in its own empty project workspace, a directory that no other thread shares. Describe
the work, and the agent opens the repositories it needs with `workspace action=enter repo=...`.
ubipi prepares a private checkout of each one, without asking you, from the remote's default
branch. Uncommitted and unpushed changes in your own checkout are not in it: to work on those,
start a thread in that directory and move it to the project with `<leader>pa`. In readonly mode
the agent can only read the checkout. ubipi does not delete these directories.

ubipi shows such a directory as `project` or `project/repository` instead of its path. Inspect
the state in `:UbipiWorkspace` to see the path.

In a thread, `<leader>uN` opens a new one with the same host, project, model and thinking
level, and outside a project also the same directory. `N` does this for the
thread selected in the overview or sidebar. Access and merge modes are not copied. A
stopped thread's model is unknown, so its copy starts with the host's default.

`<leader>pa` moves an existing thread to a project or to none. Wait until the thread is
idle and has answered any coordinator work already accepted on its host. Ordinary messages
still waiting for the host are refused if their project membership changed. Check results
still go to the thread that asked for them.

The new coordinator cannot read replies or receive summaries of entries from before the
move, even if you switch to an older history branch. Cloning, forking or handing off a thread
also keeps the copied thread out of its new reports. If you delete the history entry
that marks when a thread joined, the host withholds live replies and summaries for that
membership.

### Instructions and memory

Instructions are yours: what every thread of the project should know or do. Edit them with
`<leader>pi`. The coordinator can propose a change, but you always decide.

Memory is for durable information useful across unrelated tasks. Every thread sees the
first line of each note and can read the rest. Ask the coordinator to add, correct or delete
one. `<leader>pm` shows a note.

Changes reach a thread with its next turn.

### Reports

Use `:UbipiAssign` (`<leader>pA`) to give the coordinator responsibility for an idle project
thread. Include optional instructions. Use `:UbipiTakeOver` (`<leader>pt`) to return it to
independent work without stopping the current turn. Hosts are on `<leader>uh`.

The coordinator can inspect threads on demand. Only assignments and blockers on managed
threads report automatically. Press `<leader>pr` to explicitly summarize your conversation.

Use `:UbipiThreadBoard` (`<leader>ub`) to edit Markdown notes and tasks in ordinary threads,
including those outside projects. Save with `:w`. The optional todowrite tool updates the
`## Tasks` checklist. Handoff carries the board forward; older sessions remain in History.

The summary is written by a model of the provider that the thread used last, by default the
cheapest one. Set `thread-report.provider-models` on the thread's host to choose another; see the
[example configuration](../pi/config.example.yaml).

### Threads on other hosts

If the coordinator starts a thread on a host that is offline, the start waits. The project
shows it as `Waiting for <host>`, and it runs when the host returns, never on another host.
`dd` cancels a waiting start or dismisses a failed one, and Enter shows why it failed.

If the hub is offline, the last known projects are marked `offline`. You can keep working,
move threads between projects or start threads by hand on connected hosts that support
projects, using the last known project list. Starting a thread requires
that host's local copy of the project. Opening coordinators and changing project definitions
or instructions require the hub.

### GitHub pull requests

Ordinary threads deliver GitHub changes through a PR, including private project branches without upstreams.
Install GitHub CLI (`gh`) and sign in on the thread's host. The repository must allow merge commits.
For an external checkout, ubipi uses the upstream, then `origin`, then a sole remote. Secondary
mirrors do not determine the workflow. The checkout need not be in the project repository list.
A thread can undo its own recorded local integration from another directory with confirmation.

- `workspace action=open_pr` publishes the active task and opens a PR against the remote default branch.
  The commit message supplies its title and body. Repeat after corrections to update the same branch.
- Review the published PR according to review mode. Once independent review starts, merging needs a pass for the current head and base, even if the reviewer fails or stops.
- `workspace action=merge_pr` shows the diff for approval in `ask` mode. `auto` merges after verification and required review. Readonly access blocks both actions.
  If the base moves, recheck the changes and use `open_pr` again. Retry `merge_pr` after an interrupted response.
- A confirmed merge finishes the workspace. A clean checkout on the default branch can fast-forward;
  other checkouts keep their files and index.

Local integration is only available for non-GitHub repositories. Ignored changes cannot be included in a PR.
ubipi checks the host in the Git remote URL. Use `github.com` rather than an SSH
alias that hides the host, or the rule can miss the repository. For a custom GitHub Enterprise
host, set `GH_HOST` or sign in with `gh`.

For coordinator-managed work, workers publish and the coordinator handles [delivery](PROJECTS.md#delivery).

### Publish a branch

A project thread can push its active workspace to a branch of its own,
`<thread-name>-<short-id>`, with `workspace action=publish`. To share finished
work for review, supply `commitMessage` with a descriptive title, a blank line, and a body
explaining what changed and why. For an intermediate snapshot, supply `checkpoint=true`
instead; this uses a "Work in progress" title. Publishing leaves
your own checkout alone. In a checkout that ubipi made for the thread, it also puts the same
commit on the local branch, which has the same name. The remote must belong to one of the project's repositories, and a
branch that someone else changed is not overwritten. The branch keeps its name if you rename
the project or the thread later. Branches under `ubipi/` from earlier versions keep working.

- **Your uncommitted edits** are not published. Where the thread changed the same lines,
  nothing is pushed and the conflict is reported. One case can't be told apart: if the thread
  copies uncommitted text of yours to another place, or moves an untracked file of yours and
  rewrites most of it, that text counts as the thread's work and is published.
- **Your commits** that the remote does not have are shown to you first, in every access mode.
- **Access modes:** otherwise `edit`, `auto` and `full` publish without asking, `ask` asks,
  and `readonly` refuses.

The remote branch is deleted once all its work is on the remote's default branch, or is
integrated in your checkout, committed and pushed to that branch's upstream. If you push or fetch later, it goes the next time a thread enters or integrates a workspace in that
checkout. It stays when its work is not merged, was undone or reverted, or when someone else
changed it. Work that you committed yourself, squashed or rebased is not recognized; delete that branch
yourself. Archiving or deleting the thread keeps the branch. Discarding a workspace asks
about it, and keeps it when no question is shown, as in merge mode `auto`. In a checkout
that ubipi made, commits that were already published stay on the local branch.

Undo and revert do not bring back a deleted branch. Its last commit stays in your checkout
for at least 7 days, in `refs/ubipi/workspaces/<id>/thread-branch`.

### Check on another host

A thread can have something checked on another host, for example a test that only runs on a
Mac. Ask for it; the agent uses `check_on_host`. This automatically publishes a checkpoint,
and a separate thread on that host runs the check at exactly that commit. The result comes
back as a message. If the host is offline, the check waits for it. The check request must name a host.

The check has its own worktree with edit access, without your ignored files or installed
dependencies. It uses the project's tool selection with `workspace` and `check_on_host`
excluded. If a command needs approval, such as for network access, that thread waits for you.
Its edits are never integrated. When it is done and nobody has it open, its worktree is
removed and the thread is archived. If the branch was deleted or restarted before the check
began, nothing is run and the thread that asked is told so.

## tmux integration

Run this once to enable the shortcuts:

```sh
ubipi tmux setup
```

Setup backs up changed configuration and adds a managed block to `~/.tmux.conf`
(or the existing `$XDG_CONFIG_HOME/tmux/tmux.conf`). It preserves symlinks and
unrelated settings, and applies the bindings to the current/default running
server. If no server is running, they take effect next startup. A custom
`tmux -f` configuration must source this main configuration.

| Key | Action |
|---|---|
| `<prefix>g` | Toggle the thread popup |
| `<prefix>G` | Start a thread in the `ubipi` session, using the current pane's directory |
| `<prefix>o` | Open or focus the overview; close the popup if already focused |
| `<prefix> C-o` | Toggle the sidebar in the current window |

On tmux 3.8+, destroying the session currently viewed in a popup closes that
popup. Intentional session switches keep it open, and normal clients retain
your `detach-on-destroy` policy. Older servers still support launching popups,
but do not automatically close their attachments after session destruction.

The popup uses a modal pane on servers that support it. Closing it leaves the
threads running. The overview lists threads from any session on the
same tmux server.

For independent terminal windows, create a separate tmux session in each and run
`ubipi` there. `<leader>uN` opens a new thread tab
in that same tmux session, inheriting the current host, project (or directory), model and
thinking level, but not the access or merge mode.
Its process starts immediately; closing it before any work is accepted removes the unused thread. `<prefix>G` always
creates in the central `ubipi` session and opens its popup when invoked
from another session; `<prefix>g` toggles access to that popup.
The overview stays global: selecting a running thread visits its existing
location; reopening a stopped thread creates a tab in the overview's own
session. Enter in the overview/sidebar carries the sending tmux client's identity,
so a cross-session jump switches only that terminal or popup, even when several
clients display the overview. Clients attached to the same tmux session still
share that session's selected window; use separate sessions for independent tabs.
The client bridge is installed automatically when either list opens and preserves
any existing root Enter binding outside an active overview/sidebar list.

Focus the sidebar with normal tmux pane navigation, then use the
[overview controls](#thread-overview). Press `o` for the full overview or `q`
to close the sidebar. It needs at least 20 columns of available space and stays
in the window where you opened it.

Each window displays its label followed by one status icon per thread
pane, ordered by numeric pane ID. Icons show activity independently: blue for
working, yellow for waiting for you, green for a completed unread turn, and red
for an error. Focusing a completed thread clears its unread indicator.
Icons follow panes when moved, disappear when their frontend exits, and do not
become part of the actual window name.

A single thread in an automatically named window uses its short Pi slug;
launcher-created tabs do too. The title model generates both the full title and a
1–4-word lowercase, dash-joined slug (for example, `zotero-tag-cleanup`) in one
request. The overview and history picker keep the full title. Both labels are
saved with the thread and restored on reopen.

Existing sessions without a slug keep the truncated-title fallback; reopening
one does not request a model call. Use `/ubipi-retitle` to regenerate both labels.
An explicit Pi rename (`/ubipi-title` or `/ubipi-rename`) clears the previous slug and
uses the new title until regenerated. Failed generation keeps the existing
labels, or uses the deterministic title fallback for an untitled thread.

Manually named tmux windows retain their label, and renaming a window overrides
only the label, not the icons. Multi-pane windows
keep their existing label instead of choosing between thread titles.
Standard tab formats display labels up to 40 characters; themes with their own
name expression keep their formatting. The full window name and overview title
remain available.
When the last thread leaves, the previous tab display format is restored.

Rerun setup after updates to pick up changed bindings, and close and relaunch
frontends to use the new release. When enabling focus reporting for the first
time, detach and reattach existing tmux clients. Graphics need the
[separate setup below](#optional-latex-graphics-in-tmux).

## Rex integration

With a local Rex server running, enable Remote Control in Rex.app and define a
`leader` key mode in your Rex config. Then run:

```sh
ubipi rex setup
```

This adds a block to `~/.config/rex/init.lua` (or under `$XDG_CONFIG_HOME`) that
loads the bindings and restore rules from this machine's install, and reloads the
running server. The install path is kept in `~/.local/state/ubipi/rex.lua`,
so the same `init.lua` can be shared with machines that use another install or
none. The same install works with both multiplexers; ubipi uses tmux when
nested inside it.

| Key | Action |
| --- | --- |
| `leader g` | Switch to the `ubipi` session, or go back from it |
| `leader G` | Start a thread in the `ubipi` session at the current terminal's directory |
| `leader o` | Open or focus the overview, or go back if already on it |
| `leader Ctrl+O` | Toggle a companion sidebar in the current window |

Turn off **Autobalance splits** in Rex.app under **Settings > Interface > Panes**. Otherwise, Rex evens out the sidebar split and ubipi resizes it after it appears.

In a window on another Rex host, `leader g` and `leader o` use this machine's
`ubipi` session. `leader G` starts the thread on the ubipi service that
runs as the same user beside that host's Rex server, in the terminal's directory.
That service must be one of your [hosts](#configuration), and both
machines need a ubipi version that matches services to Rex servers. The
sidebar needs a window on this machine.

Rex has no ubipi popups. A sidebar opened while the window is zoomed stays
hidden until you unzoom. Visibility is approximate because Rex does not report
which session the app is showing. In Rex 1.0.1, restore keeps the original launch's
host and cwd flags; only the reported `--resume` UUID updates.

## Configuration

Neovim edits hosts, project settings and `:UbipiConfig` as YAML with completion and
diagnostics. `<leader>cf` formats the text, and `:w` formats it before saving.

Use `:UbipiHosts` in Neovim or **Settings > Hosts > Network settings** in the browser.
Edit aliases, reachable HTTPS addresses, connectivity and replication together, then save.
A waiting entry is a name and address, not a member; use **Pair this address** to add it.
In Neovim, **Disable host** in a host's actions closes its connections across the network but
keeps the pairing; **Enable host** restores them. The hub and the current machine cannot be disabled.
Removing a member ends its access and leaves its local files intact. The removed machine
starts a network of its own, as with **Leave network**, the next time it reaches the hub.
You can then pair it again, also to rejoin with a replaced identity. A disabled machine
stays a member. Remove [paired browsers](../web/README.md#pair-a-browser-or-home-screen-app) separately.

In Neovim, the hosts open as YAML, and `:w` saves them through the hub. In the browser,
**Edit as YAML** opens a draft. Invalid or stale drafts remain unsaved, with the current hub
version available for comparison. Moving `hub: true` in the text does not transfer the hub;
use **Set as hub**.

The default service projects its configuration at `${XDG_CONFIG_HOME:-~/.config}/ubipi/hosts.yaml`
when it has another member or a waiting entry. You can edit that file directly; keep the first
line so the service knows which version you edited. If it cannot apply the edit, Hosts shows
its reason and offers retry or discard. Trusted connections keep using the service's last
accepted configuration. A separate `--root` profile has its own network of one and cannot merge.

### Pair hosts

Use **Receive pairing** on the machine to add and **Add host** on the initiating machine.
Either machine may be a member of an existing network. If prompted, save an HTTPS address
that the other network can reach. Enter the receiving machine's address on the initiating
side. Compare the eight-digit codes through a channel you trust. Verify the presented
address and claimed details, then confirm **Codes match** on both machines only if the
codes are identical. Pairing attempts expire after two minutes.

Pairing previews both networks, including projects and waiting entries. Choose which of their
current hubs will stay, resolve name clashes, then confirm the merge. Stop running coordinators
on the hub that will step down. Both hubs must be online; other members can learn the new
network from their old hub when they reconnect. All members of the merged network can control
each other and run commands as the service user. A shared permanent project ID keeps the
staying hub's copy and backs up the other copy.

To add only one machine, use **Leave network** on that machine first. A hub with other members
must transfer its role before leaving. Threads and workspaces stay; copied projects become inactive
and remain on disk. If the old hub is unreachable, remove the departed machine there later.
Hosts also shows unfinished merges and their available recovery actions.

Both machines report when the networks are merged, even if you closed the pairing tab. The
machine whose hub steps down first syncs with the staying hub, usually within 15 seconds.

For headless machines, use `ubipi server receive-pair` on the receiving machine and
`ubipi server pair --peer https://HOST:8443` on the initiating machine. `receive-pair` waits
until the networks are merged; Ctrl-C stops the waiting, not the merge.

### Run Bash on a paired host

Ask Pi to run the command on the host by its exact, case-sensitive alias. For example,
`bash({host: "workstation", command: "pwd", timeout: 10})` runs on `workstation`.
Omit `host` for the usual local Bash tool. A missing match, offline host, or denied
request never falls back to local Bash.

Remote Bash requires a service-managed thread and an enabled pairing. Standalone Pi, subagents, checks, and project coordinators cannot use it.
In `ask` and `edit`, each command asks for approval; in `auto`, the classifier reviews it first. You
can allow one command, or any command on that host for this thread. The thread-wide choice also skips
the classifier, and ends when the thread's process does. `full` runs without asking, and `readonly`
blocks remote Bash.
It runs in the destination service account's home with that account's access. Use only
foreground commands and leave out local sandbox options and `background`. The timeout
defaults to 60 seconds (0.01–300 seconds); combined output is capped at 48 KiB or 2,000
lines. The transcript labels the target host, including in folded activity.

Interrupting the call, losing the service connection, or removal stops the
managed process group. Side effects already made are not undone. If a result is
unconfirmed, check the destination before trying again.

### General settings

Copy [the example configuration](../pi/config.example.yaml) to
`${XDG_CONFIG_HOME:-~/.config}/ubipi/config.yaml` and change
only the settings you need. Pi-owned settings remain in Pi's
agent directory. Access and merge settings apply on the execution host.
The main defaults are:

```yaml
notifications:
  default: enabled
merge-mode:
  default: ask
review-mode:
  default: auto
access-mode:
  default: auto
  read-paths: ["/"]
  write-paths: ["/tmp"]
  macos-denial-monitor: false
```

- Desktop notifications accept `enabled` or `disabled`. In Neovim, `<leader>n`
  overrides the local service's default for the selected thread. Threads started
  by a project's coordinator are off unless you turn them on with `<leader>n`.
  WebUI device and thread opt-ins are separate.
- Merge mode `ask` requests confirmation before merging a PR, applying non-GitHub changes or discarding a workspace.
  `auto` preauthorizes these actions. Toggle with `<leader>m`.
  In `ask`, an agent can still discard its own thread's workspace without confirmation when the
  recovery patch holds the final content of all changed files and no published work is unmerged. The
  result names the patch. It still asks when the workspace has new or changed ignored files,
  submodules, nested repositories or files that Git converts, such as with Git LFS, or when it has
  changes on top of edits that were uncommitted in your checkout. Your own discards always ask in this mode.
  Existing `allowed` settings become `ask`, and `allowed-push` becomes `auto`.
- Review mode is `off` for review on request, `auto` when a change warrants it, or
  `required` to block a PR merge or local application until a readonly reviewer passes the
  current changes, including selected ignored-file updates. User confirmation does not
  replace that pass. Choose with `<leader>V` or cycle with `<leader>v`. The agent verifies
  its work in every mode. Edits made outside a task workspace do not pass through this check.
- Access mode controls file and shell permissions, as described below.

Saved choices in a thread take precedence over the execution defaults. Changing a
default does not immediately change the active thread. Read/write path changes
apply to subsequent tool calls.

Path lists accept absolute or `~/` paths, include descendants, and do not accept
wildcards. They add to the workspace/system access built into each mode.
`read-paths: []` removes the default permission to read everything;
`write-paths: []` removes automatic writes to `/tmp`.

Every Pi process also has a writable scratch directory, exposed to Bash as
`$TMPDIR` and removed on shutdown. The example config includes an optional
`temp-dir-prefix` for changing its location.

## Background jobs

The agent can explicitly launch `bash` with `background: true` and use
`bash_control` to list, inspect, or stop its jobs. Inspection returns status and
bounded stdout/stderr together; `wait: true` waits for completion. Reading a
finished result consumes its pending notification, without a separate join or
acknowledgment. Otherwise completion automatically notifies the agent once.
Foreground Bash is unchanged. Jobs have independent stdout/stderr logs, survive replies and frontend
detach, and stop when their owning runtime ends. No interactive stdin or PTY is
provided. Permission-mode changes affect subsequent admissions, not running jobs.

In Neovim, use `:UbipiJobs` or `<leader>uj`. Select a job for details:

- `j`: wait for completion; `s`: stop (also works while waiting).
- `c`: cancel only the join wait, leaving the job running.
- `o` / `e`: stdout / stderr. Output is read remotely in bounded pages:
  `n` next, `p` first, `r` refresh from the beginning, `q` close.
- `r`: refresh details; `l`: return to the list; `q` / Escape: close.

Job controls require thread control (`:UbipiControl`). The footer and the
overview/thread list count running jobs as `󰆍 2`, separate from subagents. `󰊠 1`
counts jobs that may still be running: ubipi couldn't confirm that they stopped, for
example after a crash. They block destructive actions, and stopping them again has
no effect. Restarting the ubipi service may clear them.
Viewing and UI/native waits do not consume an agent notification. Explicit stops
cancel automatic notification, including when the caller cancels its wait for
cleanup. The agent's inspection of a finished job consumes its notification.

Native Pi offers `/ubipi-jobs list [offset]`, `status <jobId>`,
`output <jobId> [stdout|stderr] [byteOffset]`, `join <jobId>`, `stop <jobId>`, and
`cancel-wait <waitId>` (all prefixed with `/ubipi-jobs`). Join prints its wait ID and
leaves the thread usable. These commands use notifications, not transcript entries.

Interrupt stops the agent before asking whether to stop its background jobs.
No/dismissal leaves jobs running; headless operation does not wait for an answer.
Interrupt permanently cancels automatic continuations for jobs already started,
including notifications that are pending or whose jobs finish later. New user
input does not re-enable them; newly launched jobs notify normally. Jobs, output,
and live counts remain inspectable. A job with `completion: suppressed` has its
notification cancelled, not necessarily its process stopped: its execution state
still reports whether it is running or finished. Logs and metadata remain
inspectable after resume without restarting commands, adopting old PIDs, or
replaying notifications. A retained side job's output is authorized through its
parent thread and immutable owner manifest; it is not a cross-owner live control.

Rollback checkpoints enroll only explicit `edit`/`write` paths within the task
workspace, including no-diff edits. Bash-only paths are not enrolled. Checkpoints
restore whole files: later changes by another actor to an enrolled file may be
captured and restored too. Existing after-state conflict checks still apply. Active
jobs, and jobs that may still be running, block rollback and destructive workspace/runtime transitions;
terminal unread results do not.

## Access modes

**Reads are unrestricted by default, including credentials and private files.**
The shell also inherits its normal environment. Choose a mode with `<leader>A`.

| Mode | File access | Shell network access |
|---|---|---|
| `readonly` | Configured reads; writes only to scratch space | Denied |
| `ask` | Configured reads/writes and scratch space; approval for additional access | Approval required |
| `edit` | Same as `ask`, plus workspace writes | Approval required |
| `auto` (default) | Same as `edit`; a classifier model reviews requests for additional access | Classifier review |
| `full` | Unrestricted host-user access | Unrestricted |

Existing grants can also allow access. In `readonly`, grants and configured write
paths cannot enable writes outside scratch space. Outside `full`, a wider write
permission never covers `edit` or `write` on a repository's Git configuration, hooks
or `.git` file: each file needs its own approval, because Git can run commands from it.

ubipi's own Git commands, such as those that create or integrate a workspace, also
run in a sandbox in every mode: hooks, filters and merge drivers get no network and
can write only what the operation needs. A hook that installs packages, or Git LFS files that
are not downloaded yet, can therefore make an operation fail; run `git lfs fetch` or
the installation yourself. Fetch, push and commit signing run outside the sandbox and are
refused if repository settings come from a file other than the repository's main
`.git/config`, or if Bash or a subagent could write to its Git directory, unless the
thread started in that checkout. If the sandbox cannot start, these operations stop with
an error, except in `full`, where they run without it.

These operations also do not run a `reference-transaction` hook, and fail in a partial clone
when they need an object that is not there yet. Repositories in the reftable format, or
where `.git`, `.git/objects`, `.git/refs` or `.git/HEAD` is a symbolic link, are refused. If Pi
is killed while it changes your checkout, Git stops halfway: some files may be missing, and
`.git/index.lock` may be left behind. Git's snapshot under `refs/ubipi/workspaces/` keeps the content.

### Auto mode

In `auto`, a classifier model answers requests that `edit` would show you:

- **Allow** covers that one request and is not recorded in the transcript.
- **Deny** returns the reason to the agent and is recorded in the transcript.
- **Ask** opens the normal approval dialog with the classifier's question first. The
  question is also kept in the request's transcript details. A request that no
  classifier model could answer opens the dialog too, with the reason the review failed.

The classifier can allow unsandboxed commands and commands on paired hosts, which
have unrestricted access to the machine they run on. It sees your messages, the agent's tool calls and the pending request,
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
an `auto` thread. If the check fails, Pi notifies you and switches to
`edit` for manual approval. Because `auto` is the default, new threads without a
working classifier also end up in `edit`; set `access-mode.default: ask` to approve
workspace writes too. `<leader>a` skips `auto` when the current provider
has no available classifier model.

Subagents do not use `auto` themselves. In an `auto` thread, the classifier
also reviews their requests after the parent thread approves them.

### Responding to approval requests

Check the requested access scope as well as the command's working directory.
Approving a directory includes its descendants.

- File access can be allowed once or for the thread.
- Shell network access can be allowed once or with **Allow network for this
  thread**. The thread choice permits subsequent commands to reach any host,
  including after resuming this thread, without changing the access mode
  or lifting filesystem restrictions. Commands can send any data they can read,
  including environment values. Sandbox network safeguards still apply, and
  `readonly` mode still blocks shell network access. Existing saved host-specific
  grants also apply.
- An **unsandboxed** command has unrestricted host access, including its child
  processes and future edits to scripts it runs. Choose **Allow once**, **Deny**,
  or one of three thread scopes:
  - **Allow this command outside the sandbox for this thread**: only the exact
    command text and canonical working directory.
  - **Allow any command outside the sandbox from this working directory for this
    thread**: any command starting in that exact canonical directory, not its
    descendants.
  - **Allow any command outside the sandbox for this thread**: any command,
    regardless of its working directory.
  A working-directory scope controls which executions qualify, not what they can
  access: commands can still change directories, access other files, spawn child
  processes, and use the network. These grants do not change the access mode or
  move normally sandboxed commands outside the sandbox.
- On macOS, Unix-socket approval grants access to the named socket paths, which
  may expose local services. It does not grant file writes or network access.
  Path-scoped socket grants are unavailable on Linux.

Unsandboxed and socket approvals expire on thread/branch replacement or process
exit. Saved file and network grants survive resume. Grants are not inherited by
new threads, forks, or subagents.

A sandbox error can occur after a command has partly run. Check what changed
before approving another attempt; ubipi does not automatically rerun it.

On macOS, the diagnostic log reader is off by default to avoid continuous idle
CPU use. Sandbox restrictions and approval rules remain enforced. Command output
and exit status are retained, and directly recorded proxy denials still produce
blocked-command reports. A program that suppresses a filesystem or socket denial
and exits successfully may therefore appear to succeed.

For troubleshooting, set `access-mode.macos-denial-monitor: true` in the config
and start a new Pi session. This restores the existing best-effort OS-log
collection, including reports for some commands that exit zero. The reader runs
continuously until thread shutdown, including while idle. Set it back to
`false` and start a new thread when finished. Linux monitoring is unchanged.

## Project trust

Project trust controls loading project configuration and executable resources.
It is separate from the access modes above; `AGENTS.md` alone does not require
trust approval. "Project" here means the directory Pi works in, not one of your
[projects](#projects).

When a project needs a decision, agent work waits for you to trust the project,
trust its parent folder, trust it for this thread, or decline. The dialog
uses the input pane; Ctrl+h/j/k/l moves between it and the transcript. Ctrl+q
declines for the thread.

A thread-only choice survives restarts but does not apply to unrelated
projects or new threads. Managed workspaces inherit their originating
project's decision. Trust setup errors leave agent work blocked.

## Bundled Pi extensions

ubipi includes access controls, thread history and branching, automatic
titles, and notifications. To enable subagents and workspaces outside projects,
merge this into `~/.pi/agent/settings.json` and restart:

```json
{
  "defaultTools": ["+spawn", "+spawn_control", "+workspace"]
}
```

Preserve any existing tool choices. A trusted project's `.pi/settings.json` can
disable these tools with `-spawn`, `-spawn_control`, and `-workspace`.
[Project settings](#create-a-project) can also select tools. Project threads
normally include `workspace` so the agent can open the project's repositories.
Tool selection is separate from permissions.

Subagents are listed under their parent thread, not as separate rows or pins.
Expand the parent thread in the overview and open a subagent to see its own
thread. In Neovim, `<leader>uS` lists subagents with thread, board, join and
stop actions; in a subagent it returns to the parent.
Open the team board with `b` in the overview or `<leader>uB` in a thread.
The board starts filtered to the selected subagent; use `f` to change the filter
and `/` to search. On the web, select **Team**.

Take control of a live subagent and type in its prompt to message it, like any
thread. Only the subagent sees your message; a busy subagent reads it between tool
calls and an idle subagent starts a turn. Messages do not grant permissions and
never start new assignments. The `team` tool lets teammates message each other
and the parent thread the same way. Closed subagents, and writers stopped for
review, remain readable but cannot receive messages.

For ignored files, `workspace action=enter ignoredFiles=[...]` copies existing
ignored files into the worktree or reserves paths that do not exist yet. Newly
created ignored files can instead be selected with `ignoredFiles` on
`action=integrate`. Paths are relative to the original working directory. Keep
these files in the worktree: integration applies the Git patch first, then copies
the selected ignored files separately, without committing them. It refuses to
overwrite independently created destination files.

`workspace action=status` (or `/ubipi-workspace status`) includes host-side Git
status for the worktree and origin. On Linux, even a read-only command can
create temporary sandbox mount points in the checkout. Workspace operations
wait up to 30 seconds for commands in that checkout to clean up, including
commands in other threads. If a command is blocking integration, wait for it
to finish or stop it in the indicated thread and retry.

In a project's thread, the agent can also [publish its work to a branch](#publish-a-branch)
and [have it checked on another host](#check-on-another-host). Both need the workspace tool.

The bundled `researcher`, `reviewer`, and `verifier` profiles start with
read-only access. The parent thread can raise a live subagent to edit access, or
change its model or thinking level, with `spawn_control action=configure`.
`worker` edits in an isolated child worktree. Custom profiles go in
`~/.pi/agent/agents/` or a trusted project's `.pi/agents/`; project profiles
override user profiles, which override bundled profiles with the same name.

The package also includes the `orchestration` skill for single delegations and
approved tasks. Discover role/model defaults with `spawn_control action=models`.
See [orchestration and role models](ORCHESTRATION.md) for the YAML schema,
selection precedence and how to review a contribution before accepting it.

The matching bundle loads through `ubipi`, not plain `pi`. Do not register another copy globally: duplicate
tool registrations can conflict.

Question, todo, web-search, and LiteLLM extensions must be installed separately
through Pi. ubipi can display standard dialogs from other extensions.
For older web-search setups, move `web-search.providers` out of the ubipi YAML
and into `webSearch.providers` in Pi's `settings.json`.

## Optional dependencies

| Feature | Additional setup |
|---|---|
| Desktop notifications | `alerter` (macOS) or `notify-send` (Linux), installed on the machine that displays alerts, with access to its desktop notification service |
| Workspace diff review | `diffview.nvim` in your regular Neovim configuration |
| Faster file completion | `fd` or `fdfind` |
| Send deleted threads to the OS trash | `trash` or `gio trash`; otherwise deletion is permanent |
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
source-file "$HOME/.local/share/ubipi/current/tmux/graphics.conf"
```

Reload your main tmux configuration and reopen the popup. This optional file
enables passthrough and installs hooks for nested tmux clients. Its settings
affect every application on that server. Use your own graphics hooks or this
file, not both.

`ubipi tmux setup` does not enable graphics or remove hooks left by older
installations. After removing old hooks from your configuration, they remain
active until removed from the running server or the server exits.
