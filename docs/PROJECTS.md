# Projects

Design reference for projects, threads and coordinators.

## Model

```text
Project            shared context: repos (0+), instructions, tool settings, memory
├── Coordinator    one session per project, on the hub; manages threads and memory
└── Threads        ordinary sessions: one host, one directory, one project
    └── Subagents  existing workers, unchanged; no deeper nesting
```

- **Hub:** the one host that owns project definitions, memory and coordinators. Set with
  `hub: true` on the built-in local entry in that machine's `hosts.yaml` / `hosts-dev.yaml`.
  Restart its server to apply the role. Other machines discover the hub on connection.
- **Thread:** where work and conversation happen. The user can open and steer any thread.
  Threads are started by the user or by the coordinator (`origin: user | coordinator`).
- **Coordinator:** has only thread and memory tools. It has no bash, edit, web or spawn, no
  MCP tools and no side chat.
- Opening a project opens its coordinator. A separate key starts a manual thread. Every
  project behaves the same way; there are no per-project modes for this.
- In code and UI, "project" means this concept. Existing uses that mean a directory or
  checkout are renamed to "directory", except Pi's own terms, such as project trust, and the
  `project` field of a session's workspace state.

## Storage

Every host stores projects under `<service root>/projects/`. The hub's copy is
authoritative. Other hosts hold a read-only mirror written by the hub.

```text
projects/
├── projects.sqlite          thread starts, messages and reports (separate from the catalog)
└── <project-id>/
    ├── project.yaml
    ├── INSTRUCTIONS.md      how to work; changes only when the user makes or approves it
    ├── memory/
    │   ├── MEMORY.md        generated index, one line per memory
    │   └── <name>.md        one memory; the first line is its summary
    ├── home/                working directory for threads of a project without repos
    │                        (host-local, never mirrored)
    └── coordinator/         the coordinator's working directory (hub only, never mirrored)
```

`<project-id>` is a lowercase slug, fixed at creation. The display name can change.

```yaml
version: 1
name: app
color: "#81c8be"
merge: ask                   # ask | allowed | allowed-push, for coordinator-started threads
tools: []                    # optional tools for threads, see below
repos:
  - remote: git@github.com:me/app.git
    paths:                   # checkout per host, keyed by host ID
      <host ID>: /home/me/app
    host: <host ID>          # optional default host for threads on this repo
    checks: <host ID>        # optional host for checks
```

A repo can belong to several projects. An archived project has `archived: true`.

`tools` has one of two forms. A plain list selects tools by name or `*` pattern, with MCP off
unless an entry selects MCP tools. Listing `workspace` also selects `check_on_host` for
ordinary threads. A list of `+name` / `-name` entries adjusts the user's defaults instead.
An empty list keeps the defaults. The selection applies when a thread starts; it is not a
security boundary.

Each project has two revisions. `revision` covers `project.yaml` and `INSTRUCTIONS.md`, and an
edit must quote it. `contentRevision` also covers memory and drives mirroring, so a memory
write never refuses the user's open instructions edit. A malformed memory file is skipped and
listed in `memoryErrors`; the rest of the project keeps working.

The separate database matters: any SQLite error fences the session catalog for the life of
the process, so project data must not be written there.

### Session metadata

`CatalogSession` stores `projectId`, `role` (`coordinator`, absent for threads), `origin`
and `check` (a check thread) in the session's metadata JSON. The membership ID defaults to
the session ID. Each actual move into a project saves a new `membershipId` and a
`projectBaseline` at the end of the session's file. Leaving clears both.

Clone, fork and handoff keep `projectId`, set `origin: user` and start a new membership at
the end of the copied history. They are refused for a coordinator. Workers follow their
orchestrator's project.

## Protocol

`PROTOCOL` stays 1. Hosts advertise the `projects` capability, and the hub also advertises
`projects.hub`. Clients never send new fields or methods to a host without the capability.

| Method | Called by | Purpose |
|---|---|---|
| `project.edit` | clients, hub only | Create, update or archive a project; edit instructions |
| `project.read` | clients | Read a project's files |
| `project.coordinator` | clients, hub only | Return the project's coordinator, creating, unarchiving or resuming it as needed |
| `project.mirror` | hub | Replace one project's mirror if its revision changed |
| `thread.start` | hub | Create a thread with a caller-chosen ID |
| `thread.message` | hub | Deliver a message to a thread in a specific project membership, or a check result to its requester |
| `thread.reports` / `thread.reports.ack` | hub | Collect stored reports, then acknowledge them |
| `thread.read` | hub | A thread's latest reply within its current project membership |
| `thread.cancel` | clients, hub only | Cancel a waiting start, or dismiss a failed one |
| `thread.report` | clients, on the thread's host | Report the unreported part of a thread now |

- `host.create` accepts `projectId`. `host.organize` accepts `{action: "project", sessionId, projectId}`.
  An actual move is refused at commit if the runtime is busy or the thread still has local
  project work to take or answer. Pinning and selecting the current project do not move it.
- Session summaries carry `membershipId` when it differs from the session ID. The hub's
  `sessions.subscribe` summaries also include `projects`: ID, name, color, repos,
  coordinator session ID, starts that wait for a host or failed, and problems.
- `thread.start` and `thread.message` are idempotent by their own IDs, not by service epoch,
  so a retry after a restart on either side never repeats work.
- They do not take the control lease, so they never evict an attached user. Opening tasks and
  messages use the same delivery path as `team.deliver`: agent messages, not user messages.
  `thread.start` therefore also carries the thread's name.
- Ordinary `thread.message` and `thread.read` requests carry `threadId`, `projectId` and
  `membershipId`. Queued messages keep the membership selected when they were sent; a
  pending start uses its thread ID as its initial membership. The thread host verifies both
  IDs even if the thread returns to the same project. A message that can no longer be
  delivered produces an error for the original coordinator without quoting the message.
  Older unscoped ordinary messages are refused; the hub never retries a read without scope.
  Update the hub and thread hosts together for ordinary messages and live replies.
- A receipt means the host has stored the request. The host then retries delivery locally until
  the session has taken it.

### Hub link

The hub keeps one outbound connection to each enabled registered host, modelled on
`RemoteNotifications`. Thread hosts never dial the hub. On connect and on change the hub:

1. mirrors changed projects,
2. delivers queued starts and messages,
3. collects and acknowledges reports.

Work for the hub itself takes the same path in process. The hub never holds the catalog's
admission lane across a network call.

## Threads

**Choosing the host:** the host named in the request, else the repo's `host`, else the hub.
If that host is offline the start is stored and shown as `Waiting for <host>`. It never runs
somewhere else instead.

**Context:** each turn, a bundled extension reads the local copy and sets
`systemPromptOptions.sections.project`: instructions, repos, the memory index and the path to
the memory files, which the thread opens with its ordinary read tool. Nothing is added to
the transcript. Subagents receive their orchestrator's project context. The service also
returns `canPublish` for each run, based on the calling session's stored project membership,
role, parent and check flag. Memory availability does not affect this flag. Publish and check
requests still have to pass admission and permission checks.

**Coordinator-started threads** run in edit mode with the project's `merge` setting as their
integration mode. They may decide on subagents without asking; user-started threads still ask.
The opening task is marked as coming from the coordinator, and the auto-mode classifier does
not count coordinator text as user intent.

A coordinator can message any thread of its project, also one that the user runs in `full`
access. There only the model judges the message, which is marked as not coming from the user.

## Coordinator

Launched with an exact tool allowlist and `--no-mcp`, rebuilt from the stored role at every
start:

| Tool | Purpose |
|---|---|
| `thread_start` | Start a thread; returns its ID immediately |
| `thread_message` | Send a follow-up to a thread |
| `thread_list` | Threads with host, status and branch |
| `thread_read` | A thread's reports and latest reply |
| `thread_cancel` | Cancel a start that no host has accepted yet, or dismiss a failed one |
| `project_memory` | Read, write or delete one memory |
| `project_instructions` | Propose an instruction change; always asks the user |

The coordinator is created when first opened or first needed, and resumed by the hub when a
report arrives. Each project has exactly one. It is always named "Coordinator".

It runs in `coordinator/`, not in `home/`, because Pi loads `AGENTS.md`, `.pi/` and similar
files from a session's directory. In `home/`, a thread could change the coordinator's
instructions without the user. So `edit`, `write` and sandboxed Bash of every session are
kept out of `coordinator/`, as they are out of `memory/`. Pi also reads `AGENTS.md` and
`.agents/skills` in the parent directories. A thread in `home/` needs approval to write
there directly. None of this covers code that runs outside the sandbox.

## Reports and memory

- **Coordinator-started thread:** reports when its turn settles with no pending work, including
  subagents and background commands. If only background commands remain after 10 quiet
  minutes, it sends one interim report; the final report still follows.
- **The user's Stop wins:** a coordinator message still queued at that point is added to the
  history without starting a turn, and reported as `aborted`. A later message starts a turn.
- **The user's own conversation,** in any thread: summarized after one hour idle, or immediately
  with the report key.
- Idle and on-demand reports come from an unsaved helper process that reads the session file
  after the last reported entry. It works for live and stopped threads and never writes to
  the session. If nothing is worth keeping, no report is made. The saved position advances
  only once the report is stored.
- A summary uses what the thread itself uses: only the provider it used last, and the project's
  settings if the thread trusts them. If that is not possible it fails and is retried; it never
  falls back to another provider.
- The project baseline is a file-order cutoff, independent of the last summary position.
  Live replies read by `thread_read` and user summaries exclude all entries up to the cutoff,
  even after switching to an older branch. If history deletion removes the cutoff entry,
  neither exports conversation from that membership because the boundary cannot be verified.
- Reports are stored on the thread's host until the hub acknowledges them.
- A start that fails for good, or that the user cancels, also reaches the coordinator as a
  report. Reports for an archived project wait until it is unarchived.

The coordinator is the only writer of memory. `edit`, `write` and sandboxed Bash cannot change
it; Bash outside the sandbox can. If a session's writable paths contain the whole projects
directory, sandboxed Bash gets all of it read-only.

The coordinator updates or deletes an existing memory when a
report changes it, rather than adding a contradicting one. The service regenerates
`MEMORY.md` from the summaries after each write, and refuses a write that takes the index
past 200 lines or 25 KB, or the project's memories past 1 MiB in total, telling the
coordinator to merge or delete entries first. The 1 MiB limit lets a mirror fit one request.

## Branches

```text
pi/<project-id>/<thread-name>-<short-id>
```

- One branch per thread per repo. The name is fixed at first push, also when the thread moves to
  another project.
- Pushed only when another host needs the work, through the workspace tool's `publish`
  action, which builds the refspec itself. Bash push rules are unchanged.
- Pushing any other ref follows the integration mode.
- **Never push a workspace's result commit.** It descends from a snapshot that can include
  the user's uncommitted edits. Publish a clean commit: merge the result onto the real HEAD at
  entry with `git merge-tree`, then commit that tree on the last published commit. Report
  a conflict instead of pushing. Do not publish the user's unpushed local commits without
  asking, in any access mode.
- The publish merge ignores merge drivers and rename settings from attributes and Git config,
  because `merge=union` and similar would let the user's uncommitted edits through without a
  conflict. Integration still honours them.
- Every publish checks that the remote belongs to one of the project's repositories. The agent
  cannot choose the remote or the ref.
- Integration creates a new commit, so ancestry cannot show that a branch was merged. Work
  counts as **merged** when its recorded integration was committed, that commit is contained
  in a remote-tracking ref outside `pi/`, and it was not undone or reverted.
- The remote branch is deleted in the background, after an integration or when a workspace is
  entered, once all work published on it is merged. The deletion has a lease on the recorded
  commit. When in doubt the branch is kept.
- Discarding asks whether to delete an unmerged branch. The default, and the result when nobody
  can answer, is to keep it. Archiving or deleting a thread keeps its branch and names it.
- A branch belongs to the address it was published to. If the Git remote later points somewhere
  else, that branch is not continued, renamed or deleted until it points back.
- **Starting from a branch** creates a task workspace at exactly a published commit. It
  leaves the user's checkout, index and branches alone, runs no hooks, and refuses
  a commit with files that use a content filter other than Git LFS.

## Checks on another host

A thread calls `check_on_host` with a host, what to run and what should happen. Its branch is
published, and the hub starts a short-lived thread on that host at exactly that commit. The
result returns to the requesting thread. While the host is offline the request shows as
`Waiting for <host>`. Checks must be safe to run again.

Thread hosts never dial the hub, so the request is stored on the thread's host and collected by
the hub like a report. The hub starts the check thread, and sends its report back to the
requesting thread as a message. The tool returns at once; the thread does not poll. Without a
named host, the repo's `checks` host is used.

- **Moved branch:** the check runs at the requested commit even if the thread has published
  again, as long as the branch still contains that commit. If the branch is gone or was
  restarted, nothing runs and the requester is told so.
- **Check thread:** edit access in its own worktree, integration mode `ask` and the target
  host's default model. It inherits the project's tool selection with `workspace` and
  `check_on_host` excluded, even if either matches a wildcard. Its edits are never integrated.
- **Result:** every outcome goes to the requesting thread, including a failed or cancelled
  start. The result follows the requesting thread even if it changes or leaves its project.
  The check report itself does not wake the coordinator, who can read it with `thread_read`.
- **Afterwards:** once the result is stored and nobody has the thread open, the host stops it,
  removes its worktree and archives it.
- The requesting thread's turn ends while the check is pending. A coordinator-started thread
  therefore reports first that a check is pending, and again after the result.
- A check worktree has no ignored files or installed dependencies. A check that needs network
  access or other approval waits for the user, like any other thread.

## Clients

Neovim and the web UI show the same model.

- **Project list:** comes from the hub's `projects` rows, never from session rows, because
  stopped and unpinned sessions are left out of the lists. Threads of every host are placed
  under their project by `projectId`. Sessions without a project are listed last, under
  `No project`.
- **Opening a project** opens its coordinator. Starting a thread by hand is a separate action
  on the project. It offers the project's checkouts on the chosen host.
- **Shown on a project:** starts that wait for a host or failed, with cancel and dismiss;
  problems from `hostErrors` and `memoryErrors`; and an offline hub. With the hub offline,
  the last known projects are shown. On connected hosts that support projects, users can
  keep working in their threads, assign sessions to a known project or start threads by hand.
  Starting in a project's `home/` needs a local mirror on the execution host. Opening
  coordinators and changing project definitions, instructions or memory require the hub.
- **Shown on a thread:** its published branches, and whether a check is waiting.
- **In the transcript,** project messages are labelled with who sent them.
- Ordering and collapse state belong to the client and are keyed by project ID.
- If no hub has been configured, sessions are listed under `No project`.
