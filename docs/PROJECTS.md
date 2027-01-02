# Project design reference

For setup and everyday use, see [Projects in the user guide](USAGE.md#projects).
This reference covers how the service stores project data and coordinates work across hosts.

## Model

```text
Project            shared context: repos (0+), instructions, tool settings, memory
├── Coordinator    one thread per project, on the hub; manages threads and memory
└── Threads        one host, one directory, one project
    └── Subagents  existing workers, unchanged; no deeper nesting
```

- **Hub:** the one host per network that owns project definitions, memory and coordinators.
  A single machine is its own hub. Members pull the network registry and a copy of the hub's
  state, so the hub can be moved or recovered on a member. [Adding a host](USAGE.md#pair-hosts)
  merges the projects of both networks.
- **Thread:** where work and conversation happen. The user can open and steer any thread.
  Threads are started by the user or by the coordinator (`origin: user | coordinator`).
- **Coordinator:** has only thread and memory tools. It has no bash, edit, web or spawn, no
  MCP tools and no side chat.
- Opening a project opens its coordinator. A separate key starts a manual thread. Every
  project behaves the same way; there are no per-project modes for this.
- In code and UI, "project" means this concept. Existing uses that mean a directory or
  checkout are renamed to "directory", except Pi's own terms, such as project trust, and the
  `project` field of a thread's workspace state.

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
    └── coordinator/         the coordinator's working directory (hub only, never mirrored)
```

`<project-id>` is a UUID that the service generates at creation. It never changes, and clients
show it only as part of a path. Projects made by older versions keep the lowercase slug that was
chosen for them. The name can change at any time; nothing is moved or rewritten then. Names are
unique on the hub, ignoring case and including archived projects. Hand edits can still repeat
a name, which breaks nothing.

```yaml
name: app
color: "#81c8be"
merge: ask                   # ask | auto, for combined PRs and coordinator-started threads
review: auto                 # off | auto | required, for coordinator-started threads
tools: []                    # optional tools for threads, see below
repos:
  - name: app                  # unique in the project; agents can use it instead of the URL
    url: git@github.com:me/app.git
    description: Application and service code.   # tells agents which tasks belong here
```

A bare URL is still read as a repo named after the URL.

A repo can belong to several projects. An archived project has `archived: true`.

`tools` has one of two forms. A plain list selects tools by name or `*` pattern, with MCP off
unless an entry selects MCP tools. Listing `workspace` also selects `check_on_host` for
ordinary threads. A list of `+name` / `-name` entries adjusts the user's defaults instead.
An empty list keeps the defaults. Except for check threads, `workspace` is added to the
defaults unless the list removes it. The selection applies when a thread starts; it is not a
security boundary.

Each project has two revisions. `revision` covers `project.yaml` and `INSTRUCTIONS.md`, and an
edit must quote it. `contentRevision` also covers memory and drives mirroring, so a memory
write never refuses the user's open instructions edit. A malformed memory file is skipped and
listed in `memoryErrors`; the rest of the project keeps working.

The separate database matters: any SQLite error fences the thread catalog for the life of
the process, so project data must not be written there.

### Thread metadata

`CatalogThread` stores `projectId`, `role` (`coordinator`, absent for threads), `origin`
and `check` (a check thread) in the thread's metadata JSON. The membership ID defaults to
the thread ID. Each actual move into a project saves a new `membershipId` and a
`projectBaseline` at the end of the thread's file. Leaving clears both.

Clone and fork start independent memberships. A successful handoff links the two sessions,
transfers the board, pin and management state, and leaves the older session in history.
Coordinators cannot be cloned, forked or handed off.

## Protocol

`PROTOCOL` stays 1. Hosts advertise the `projects` capability, and the hub also advertises
`projects.hub`. Clients never send new fields or methods to a host without the capability.

| Method | Called by | Purpose |
|---|---|---|
| `project.edit` | clients, hub only | Create, update or archive a project; edit instructions |
| `project.read` | clients | Read a project's files |
| `project.proposal` | paired thread hosts, hub only | Preview a project change or save it after user approval on the requesting host (`projects.proposals` capability) |
| `project.coordinator` | clients, hub only | Return the project's coordinator, creating, unarchiving or resuming it as needed |
| `project.mirror` | hub | Replace one project's mirror if its revision changed |
| `project.thread.start` | hub | Create a thread with a caller-chosen ID |
| `project.thread.message` | hub | Deliver a message to a thread in a specific project membership, or a check result to its requester |
| `project.thread.reports` / `project.thread.reports.ack` | hub | Collect stored reports, then acknowledge them |
| `project.thread.configure` | hub | Change an idle thread's model or thinking level, retry its failed turn, or both |
| `project.thread.read` | hub | A thread's latest reply within its current project membership |
| `project.thread.stop` | hub | Stop a coordinator-started thread within its current project membership (`project.thread.stop` capability) |
| `project.thread.cancel` | clients, hub only | Cancel a waiting start, or dismiss a failed one |
| `project.thread.report` | clients, on the thread's host | Report the unreported part of a thread now |

- `host.create` accepts `projectId`. `host.organize` accepts `{action: "project", threadId, projectId}`.
  An actual move is refused at commit if the runtime is busy or the thread still has local
  project work to take or answer. Pinning and selecting the current project do not move it.
- Thread summaries carry `membershipId` when it differs from the thread ID. The hub's
  `threads.subscribe` summaries also include `projects`: ID, name, color, repos,
  coordinator thread ID, starts that wait for a host or failed, and problems.
- `project.thread.start` and `project.thread.message` are idempotent by their own IDs, not by service epoch,
  so a retry after a restart on either side never repeats work.
- They do not take the control lease, so they never evict an attached user. Opening tasks and
  messages use the same delivery path as `team.deliver`: agent messages, not user messages.
  `project.thread.start` therefore also carries the thread's name.
- Ordinary `project.thread.message` and `project.thread.read` requests carry `threadId`, `projectId` and
  `membershipId`. Queued messages keep the membership selected when they were sent; a
  pending start uses its thread ID as its initial membership. The thread host verifies both
  IDs even if the thread returns to the same project. A message that can no longer be
  delivered produces an error for the original coordinator without quoting the message.
  Older unscoped ordinary messages are refused; the hub never retries a read without scope.
  Update the hub and thread hosts together for ordinary messages and live replies.
- A receipt means the host has stored the request. The host then retries delivery locally until
  the thread has taken it.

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
the transcript. Subagents receive their parent thread's project context. The service also
returns `canPublish` for each run, based on the calling thread's stored project membership,
role, parent and check flag. Memory availability does not affect this flag. Publish and check
requests still have to pass admission and permission checks.

**Coordinator-started threads** run in edit mode with the project's `merge` and `review`
settings as their merge and review modes. They may decide on subagents without asking; user-started threads still ask.
The opening task is marked as coming from the coordinator, and the auto-mode classifier does
not count coordinator text as user intent.

A coordinator may inspect project threads with thread_list and thread_read. Only managed
threads accept assignments and coordinator controls. Setting management via host.organize
rotates membership to invalidate queued requests. Origin records who created the thread.

## Coordinator

Launched with an exact tool allowlist and `--no-mcp`, rebuilt from the stored role at every
start:

| Tool | Purpose |
|---|---|
| `thread_start` | Start a thread; returns its ID immediately |
| `thread_message` | Send a follow-up to a thread |
| `thread_configure` | Change the model or thinking level of a thread it started, retry its failed turn, or both |
| `thread_list` | Threads with host, status and branch |
| `thread_read` | A thread's reports and latest reply |
| `thread_request` | Inspect a request that a thread waits on, deny a permission prompt, or put the request to the user |
| `thread_stop` | Stop a thread that the coordinator started, also while it works if forced |
| `thread_cancel` | Cancel a start that no host has accepted yet, or dismiss a failed one |
| `project_merge` | Combine, verify and land published commits, see [Delivery](#delivery) |
| `project_memory` | Read, write or delete one memory |
| `project_instructions` | Read or propose replacing the project instructions |
| `project_config` | Read or propose changes to `project.yaml` settings, including adding or removing repos |

The coordinator is created when first opened or first needed, and resumed by the hub when a
report arrives. Each project has exactly one. It is always named "Coordinator".

It runs in `coordinator/`, because Pi loads `AGENTS.md`, `.pi/` and similar files from a
thread's directory. In a directory that threads can write, a thread could change the coordinator's
instructions without the user. So `edit`, `write` and sandboxed Bash of every thread are
kept out of `coordinator/`, as they are out of `memory/`. Pi also reads `AGENTS.md` and
`.agents/skills` in the parent directories, where threads need approval to write. None of this covers code that runs outside the sandbox.

## Project workspaces

```text
<service root>/project-workspaces/<project-name>-<short-id>/thread-<short-id>/
<service root>/repositories/<project-id>/<sha256 of remote>/{clone,<thread-name>-<short-id>}/
```

Every thread that starts without a repository gets a directory of its own under
`project-workspaces/`, also in a project that has repositories. Only the coordinator can start a
thread directly in a repository. The names are for reading paths in command output: nothing is
moved or looked up by them when the project or thread is renamed.

`workspace action=enter repo=<URL or name>` opens one of the project's repositories. The service
checks that the thread and repository belong to the project, and prepares the thread's checkout
in the shared clone. The tool then creates or reuses a task worktree on it and moves the thread
there. Adding a repository to the project approves it, so there is no prompt. A thread works in one
repository at a time and keeps its unfinished worktrees when it switches. It returns to its
project workspace when the last one is integrated or discarded. A handoff continues in the
checkouts of the session before it and takes over the open worktree. Unfinished worktrees in other
repositories stay with the previous thread, and the briefing lists them.

Projects made by older versions can still have a `home/`, which their threads shared. Threads
that started there keep using it, and new ones never do. Nothing here is deleted automatically,
because checkouts can hold unpublished work.

## Stopping threads

`thread_stop` ends the process of a thread that the coordinator started in its project, on any
host, and pauses its schedules. History, worktrees and branches stay, and the thread is not
archived. `thread_message` resumes it; its schedules stay paused.

- **Without `force`** it refuses, and says why, while the thread has an active turn, a pending
  approval, subagents, background jobs, unreported work, a pending schedule, an open check on
  another host or unpublished changes. Changes count
  as published if the files are the same as a commit the thread published. If the worktrees cannot
  be inspected, it also refuses.
- **With `force: true`** it stops the thread and returns what was interrupted and which work is
  unpublished. Interrupted work is not repeated and sends no report. Unpublished work stays in the
  worktree until the usual workspace cleanup.
- **Schedules:** the result lists those it paused. Message the thread to have it resume them.
- **Checks on another host** go on. Their results do not resume the thread. Its host keeps them
  until the user or coordinator resumes the thread.
- **Never,** also with `force`: threads the user started, checks, pinned threads, and threads that a
  client has open or had open within the last minute. A host whose service started less than a
  minute ago refuses too, because clients may still be reconnecting.
- A stop is never queued. It fails if the host is offline or its version does not support it.

## Changing a thread's model and retrying

`thread_configure` takes a thread ID and any of `model`, `thinking` and `retry`. It covers threads
that the coordinator started, except checks, and changes no other setting. Unlike a message it is
done at once or refused, and never queued: a change that waited could reach another turn.

- **Refused without any change:** the host is offline, disabled or runs a version without the
  request; the thread is busy, waits for an approval or has not taken its last message; the model is
  unknown or not signed in on that host; it lacks the thinking level; or there is no turn to retry.
- **Retry** continues the last turn if it failed, was interrupted or never got its reply. It works like
  `/retry`: the history and the workspace stay, and a hidden message asks the model to go on. The task is
  not sent again and finished tool calls are not run again. If a tool call was cut off, the
  model is told to check its effects before repeating it.
- The retried turn is reported like one after a coordinator message.
- If something else starts in the thread between the change and the retry, the error says that the new
  settings are in use and that nothing was retried.
- A stopped thread is opened first. It stays open if the request is then refused.
- Without `thinking`, a new model gets the level configured for it on that host.

## Project proposals

Coordinators and ordinary project threads can use `project_instructions` and `project_config`,
subject to the thread's tool selection at startup. Reopen the thread after moving it into a
project if the tools are absent. Read the file and revision with no arguments before proposing
a change. For repo changes, pass the complete desired list in `settings.repos`. Archiving
and unarchiving remain user actions.

Propose only when the user requests a change or it clearly follows a user decision. Every
change needs a fresh approval of the diff in that conversation in Neovim or web, including
in full and auto modes. Thread reports and coordinator messages are never approval. Checks
and subagents cannot propose changes. A remote thread needs a reachable, compatible hub;
the requesting conversation still owns the dialog. The hub validates and saves against the
reviewed revision. Rejected, invalid and stale proposals do not change the files.

The diff shows characters that are invisible, reorder text or look like a plain space as
`<U+code>`, for example `<U+202E>`. This includes joiners in Persian or Indic text, but not
standard emoji. The file is saved with the characters themselves.

Agent `write`, `edit` and sandboxed Bash cannot write either file directly. User editing is
unchanged. Unrestricted Bash (full mode, approved unsandboxed Bash or paired-host Bash) and
external tools or code running outside the sandbox are outside the file guard.

## Waiting requests

When a thread that the coordinator started waits on a permission prompt, a question or another
dialog, the coordinator gets a notice with the thread, its host and the request ID. This does not
depend on notification settings. A notice is not a report and leaves out the text of the request. It
comes within seconds, or once the coordinator is idle and the host connected. Requests that end before
that send none.

`thread_request` then works on exactly that request:

- **`inspect`** lists what the thread waits on, or shows one request. Previews of file edits are
  left out, because they can show the user more than the thread may read.
- **`deny`** refuses a permission prompt. The thread is told that the coordinator decided, not the
  user, with the reason and what to do instead.
- **`escalate`** shows the request to the user in the coordinator conversation. What the user chooses
  there goes to the thread. Closing the dialog there leaves the request waiting.

| Request | Coordinator | User, in either conversation |
|---|---|---|
| Permission prompt, project proposal | Deny | Allow or deny |
| Question, commit, integration, discard, project trust | Escalate only | Answer |

The coordinator cannot answer questions. The `question` tool reports every answer as the user's, and
the same tool asks whether to commit sensitive files. Nor can it close one, which would be
reported as the user cancelling.

The first answer counts. A later one, or one for a request that ended, is refused and never stored for
later. The thread's host checks the project, thread, running process and request ID again before it
passes an answer on. Escalation leaves out "Review / modify", which works only in the thread. If the
host is offline or its version lacks this, the user answers in the thread.

## Reports and memory

- **Coordinator assignment:** reports when its turn settles with no pending work, including
  subagents and background jobs. If only background jobs remain after 10 quiet
  minutes, it sends one interim report; the final report still follows.
- **The user's Stop wins:** a coordinator message still queued at that point is added to the
  history without starting a turn, and reported as `aborted`. A later message starts a turn.
- **The user's own conversation:** summarized only on explicit request. No idle scans.
- On-demand reports come from an unsaved helper process that reads the session file
  after the last reported entry. It works for live and stopped threads and never writes to
  the thread. If nothing is worth keeping, no report is made. The saved position advances
  only once the report is stored.
- A summary uses what the thread itself uses: only the provider it used last, and the project's
  settings if the thread trusts them. If that is not possible it fails; it never
  falls back to another provider.
- The project baseline is a file-order cutoff, independent of the last summary position.
  Live replies read by `thread_read` and user summaries exclude all entries up to the cutoff,
  even after switching to an older branch. If history deletion removes the cutoff entry,
  neither exports conversation from that membership because the boundary cannot be verified.
- Reports are stored on the thread's host until the hub acknowledges them.
- A start that fails for good, or that the user cancels, also reaches the coordinator as a
  report. Reports for an archived project wait until it is unarchived.

The coordinator is the only writer of memory. `edit`, `write` and sandboxed Bash cannot change
it; Bash outside the sandbox can. If a thread's writable paths contain the whole projects
directory, sandboxed Bash gets all of it read-only.

The coordinator updates or deletes an existing memory when a
report changes it, rather than adding a contradicting one. The service regenerates
`MEMORY.md` from the summaries after each write, and refuses a write that takes the index
past 200 lines or 25 KB, or the project's memories past 1 MiB in total, telling the
coordinator to merge or delete entries first. The 1 MiB limit lets a mirror fit one request.

## Branches

```text
<thread-name>-<short-id>
```

- One branch per thread per repo. `<short-id>` is the last 8 characters of the thread's ID. The name is
  fixed when ubipi makes the checkout, or else at first push. Renaming or moving the thread does not change it.
- In a project checkout that ubipi makes, the directory, the local branch and the published branch have this
  name. A thread without a name yet gets `thread-<short-id>`.
- Publishing from such a checkout puts one commit on its local branch and pushes that same commit. Later
  publishes, checkpoints and the integration add only newer edits. Any other checkout keeps its branch, index and files.
- Older checkouts on `task/<id>` and branches named `ubipi/<project-name>/<thread-name>-<short-id>` keep working as they are.
- Pushed through the workspace tool's `publish` action, which builds the refspec itself.
  For finished work, `commitMessage` must give a descriptive title and a body explaining
  what changed and why, separated by a blank line. `checkpoint=true` selects a WIP snapshot.
  Bash push rules are unchanged.
- Ordinary GitHub threads use `open_pr` and `merge_pr`. Workers publish for their coordinator.
- **Never push a workspace's result commit.** It descends from a snapshot that can include
  the user's uncommitted edits. Publish a clean commit: merge the result onto the real HEAD at
  entry with `git merge-tree`, then commit that tree on the last published commit. Report
  a conflict instead of pushing. Do not publish the user's unpushed local commits without
  asking, in any access mode.
- The publish merge ignores merge drivers and rename settings from attributes and Git config,
  because `merge=union` and similar would let the user's uncommitted edits through without a
  conflict. Integration still honours them.
- Private checkouts publish only to listed repositories. External checkouts can also publish to
  their GitHub upstream or origin. The agent cannot choose an arbitrary remote or ref.
- Work counts as **merged** when its integration commit, or without one its published commit, is contained in
  the last fetched state of the remote's default branch and was not undone or reverted. For work integrated in the user's own
  checkout, the upstream of that branch counts too. A thread's branch never counts as the place where work landed.
- The remote branch is deleted in the background, after an integration or when a workspace is
  entered, once all work published on it is merged. The deletion has a lease on the recorded
  commit. A name proves nothing, so the commit must also carry the `Ubipi-Branch` trailer with this very ref, and the
  default branch is never deleted. When in doubt the branch is kept.
- Discarding asks whether to delete an unmerged branch. The default, and the result when nobody
  can answer, is to keep it. In a checkout that ubipi made, published commits stay on the local branch either way. Archiving or deleting a thread keeps its branch and names it.
- A branch belongs to the address it was published to. If the Git remote later points somewhere
  else, that branch is not continued, renamed or deleted until it points back.
- **Starting from a branch** creates a task workspace at exactly a published commit. It
  leaves the user's checkout, index and branches alone, runs no hooks, and refuses
  a commit with files that use a content filter other than Git LFS.

## Delivery

Workers publish their branches. The project's `merge` setting controls approval of the combined
PR through `project_merge` on the hub. An explicit `ask` on the coordinator also requires approval.

1. **Prepare.** Takes exact commits published by managed workers. Use a listed repository or the
   exact GitHub.com URL the workers published to from an external checkout. In an empty temporary repository, they are merged onto the remote's current default
   branch into one merge commit, the candidate. It has every published commit as a parent, a message from the
   coordinator and the user's Git identity. A conflict, or a commit that changes nothing, is returned and
   nothing is pushed.
2. **Verify.** The hub publishes the candidate on `delivery-<short-id>` and opens its GitHub PR. A check thread
   runs what the coordinator asked for at that commit. It passes only if that thread's report completes, its last
   line is exactly `VERDICT: PASS` with the candidate's full ID, it has no other verdict and it was not cut. The coordinator
   cannot message this thread, and if it denies one of its permission prompts, the thread gets a fixed reason.
   If the coordinator requests review or the project, coordinator or any source thread has review set to `required`, the check thread also
   reviews the entire combined diff. Its report must include `REVIEW: PASS` with the candidate's full ID
   immediately before the verification verdict (blank lines between are fine) and no other review result. If review becomes required after preparation and the
   check did not include it, prepare a new delivery.
3. **Land.** The hub merges the verified PR.
   Install and authenticate `gh` on the hub. With `ask`, the user approves the PR, diff and verification results.
   With `auto`, the coordinator can merge after verification without another prompt. GitHub protections apply.
   Merge conflicts and failed checks go back to the responsible worker for correction.
4. **Clean up,** after the remote's default branch was read again and contains the candidate.

The hub runs fixed Git and GitHub CLI commands, in a temporary repository under `projects/.deliveries/`, which agents cannot write. Nothing of the project is checked out, and no hook, filter, merge
driver or project command runs with its credentials. That includes the user's own `pre-push` hook.
Whatever the check runs has the sandbox and permissions of an ordinary check thread.

**What an approval covers.** Approval and verification count for one delivery: repository, default branch, its
commit, the candidate, the published commits with their branches, the policy and the check's report. All of it is read
again before the merge. If the base or a source changed, prepare and verify again.

**Races.** GitHub pins the PR head but cannot atomically pin the base. A source that changes after the
final check keeps its newer commits. Enabling GitHub's requirement for up-to-date branches helps close
the race with other merges. Ubipi checks that GitHub reports the PR merged, the merge parents are the
verified base and candidate, and the tree is exactly the candidate's. A mismatch stops cleanup and needs
reconciliation. An unanswered merge stays open for recovery. Land again to check the same PR. Ubipi never
overrides protections, enables auto-merge or pushes directly to the default branch to get around a refusal.

**What counts as merged.** The candidate is a merge commit, never a squash, so every landed commit is an ancestor of the
default branch. Besides the hub's record of the landing, that is checked on the remote again before a branch is deleted.
Commits that someone else merged this way are recognized when they are prepared. Work landed as a squash or cherry-pick
leaves no such link. Equal content is weak evidence, because an empty or reverted change looks the same, so these branches are
refused with an explanation, stay unmerged and are left for the user to delete.

**Cleanup** marks the exact landed commits as merged. It deletes the candidate's branch and the branches of
coordinator-started threads, with a lease on the landed commit. Branches of threads that the user started, or that are offline or
in use, are kept; landing the same delivery again repeats the cleanup. Finished threads
are stopped as with [`thread_stop`](#stopping-threads) and keep their history. Cleanup leaves threads alone
that the user started, that are pinned, busy, offline or have a schedule, or that have another branch that is not merged. It
never forces a stop, so the thread's host can still refuse, for example for unpublished work or a thread someone has open. A
landed thread's worktree stays on its host: that host does not learn that the branch was deleted.

The verdict comes from a model that ran the check. It shows that the requested commands were reported as passing for this
commit, not that the change is correct.

Deliveries are stored with the hub's other project data and move with it. If a legacy `delivery` setting conflicts with `merge`, ubipi uses `ask`. The next settings save removes `delivery`.

## Checks on another host

A thread calls `check_on_host` with a host, what to run and what should happen. The tool
publishes a checkpoint, and the hub starts a short-lived thread on that host at exactly
that commit. The result returns to the requesting thread. While the host is offline the
request shows as `Waiting for <host>`. Checks must be safe to run again.

Thread hosts never dial the hub, so the request is stored on the thread's host and collected by
the hub like a report. The hub starts the check thread, and sends its report back to the
requesting thread as a message. The tool returns at once; the thread does not poll.

- **Moved branch:** the check runs at the requested commit even if the thread has published
  again, as long as the branch still contains that commit. If the branch is gone or was
  restarted, nothing runs and the requester is told so.
- **Check thread:** edit access in its own worktree, merge mode `ask` and the target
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

- **Project list:** comes from the hub's `projects` rows, never from thread rows, because
  stopped and unpinned threads are left out of the lists. Threads of every host are placed
  under their project by `projectId`. Threads without a project are listed last, under
  `No project`.
- **Opening a project** opens its coordinator. Starting a thread by hand is a separate action
  on the project. The chosen host gives the thread its own project workspace.
- **Shown on a project:** starts that wait for a host or failed, with cancel and dismiss;
  problems from `hostErrors` and `memoryErrors`; and an offline hub. With the hub offline,
  the last known projects are shown. On connected hosts that support projects, users can
  keep working in their threads, assign threads to a known project or start threads by hand.
  Starting a thread needs a local mirror on the execution host. Opening
  coordinators and changing project definitions, instructions or memory require the hub.
- **Shown on a thread:** the project and open repository instead of a path that ubipi chose,
  its published branches, and whether a check is waiting.
- **In the transcript,** project messages are labelled with who sent them.
- Ordering and collapse state belong to the client and are keyed by project ID.
