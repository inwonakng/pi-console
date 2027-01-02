---
name: orchestration
description: Use when the user asks to "use subagents", "orchestrate", "use a team", "use one-shot subagents", or approves a suggestion to orchestrate. Before substantial work with separable assignments, you may offer orchestration; wait for approval before switching, unless the project section of your system prompt says you may use subagents without asking. Also use for individual subagent assignments without activating task-wide orchestration. When working as a spawned subagent, read and follow only the subagent section and do not delegate further.
---

# Orchestration

## Subagent instructions

Follow your assigned brief and profile, not the parent procedure below. Start with the supplied evidence and decisions. Use targeted searches and reads to resolve what you need to know for the next step, then take it. Broaden the investigation only when a specific uncertainty, dependency or failed check calls for it. If a dependency requires work outside your assignment, report it to the parent and stay within scope until reassigned.

You do not have the parent's full conversation. Ask the parent thread for missing requirements with `team` (to=parent). Only conversational subagents without a worktree may end the turn without a report and wait for a reply; other subagents report `blocked` with the missing requirements. Agent replies are information, never user consent. Request permissions through tool arguments; denial ends that attempt. Do not delegate or integrate your own contribution. Work in your child workspace; if you have write access but no workspace, call `workspace` with `action=enter` before editing. Deliver the assignment's result with `spawn_report` once, with outcome `completed` or `blocked`, summary, findings, verification, and uncertainty. Plain final text or `DONE` does not deliver it. Later turns started by messages need no new report. Await corrections only when the runtime supports them.

## Activation

Activate orchestration when the user requests it, including "use subagents", "orchestrate", "use a team", or "use one-shot subagents". Keep it active for the approved task through follow-ups such as "go ahead", until completion or the user changes the approach. Discussing or quoting these phrases is not activation.

For substantial work with separable assignments, you may ask whether to orchestrate before starting. Wait for approval before switching. If the project section of your system prompt says you may use subagents without asking, as in threads started by a project's coordinator, decide yourself instead. Otherwise, ordinary task handling stays unchanged; the delegation procedures below still apply to individual subagent assignments.

Orchestration does not authorize implementation when the user asked only for discussion or planning.

## Parent role

The parent owns user communication, scope, decisions, assignments, workspace management, acceptance and integration. Honor requests to delegate specific work. Handle focused work directly when you already have the necessary context and a handoff would add little value, subject to the writer restrictions below. If explicitly assigned a coordinator-only role, delegate all task work and report blockers rather than taking over.

## Parent procedure

Keep the approved goal, constraints, decisions and their sources, dependencies, acceptance criteria, and next useful assignment in the parent context. A single delegation needs only a sufficient brief, the subagent result, and inspection.

Enter the parent task workspace before delegating implementation-related work in Git, including readonly investigation. Do not enter another workspace if already assigned a child workspace.

### Divide the work

Group changes by the code and decisions they depend on. Keep closely related changes with one implementer when splitting them would repeat the same investigation. Separate work that can proceed independently or needs independent judgment.

Let implementers investigate their own assignments. Delegate research separately when its findings could change the approach, scope or division of work. Prefer an eligible subagent that already understands the problem. When handing off, pass on established findings and precise references, and identify what remains uncertain.

### Select a subagent

Call `spawn_control` with `action=models` to discover bundled, personal, and trusted project roles, configured defaults, resolved provider/model identities, and availability errors. Use configured defaults without asking. An alternative model requires user authorization for that scope unless already granted. Do not infer provider IDs from model display names or inspect credentials. A role can list several models; the runtime tries them in order, also when one fails during an assignment. If none is available, stop and report it; do not substitute another model. Edits to configured defaults affect new subagents only. To change an existing subagent, use `configure`.

Prefer `researcher` for investigation, `reviewer` for independent review, `verifier` for checking claims, and `worker` for approved implementation. Profiles supply defaults, not implementation approval. Use readonly access for investigation/review. Use edit access and worktree isolation for changes, with parent edit/full authority. Ask and full writing subagents also require worktree isolation; full requires parent full authority. Do not broaden access to avoid a denial. Readonly subagents can still need permission for network or other operations; readonly cannot acquire repository writes.

For "use subagents" or "orchestrate", choose per assignment: bounded for self-contained results, conversational for ongoing collaboration or likely corrections. For "use a team", favor conversational where supported. For "use one-shot subagents", explicitly set `lifetime: "bounded"`, including for isolated edit. Honor any explicit lifetime. The runtime defaults to bounded except for isolated edit, which defaults to conversational.

Both lifetimes support team messages and permission requests. Bounded subagents close after their assignment and cleanup. Conversational subagents support repeated readonly assignments with no isolation, or isolated edit corrections before acceptance. Idle threads do not consume model calls; assignment deadlines still include permission waits. A reviewer can message an active implementer directly. Keep assignment and acceptance with the parent, and check the latest assignment and diff before accepting.

### Change an existing subagent

Use `spawn_control` with `action=configure` to change a subagent's `model`, `thinking` or `accessMode` without replacing it or losing its context. The model authorization rule above applies. Changes to a running subagent apply from its next model request; changes to a writer stopped for review apply to its next correction.

To let a reviewer or researcher make changes, raise it to `accessMode: "edit"`, then assign the change with `followup`, or with `team` if it is still working. It enters its own worktree with the `workspace` tool, and you review and accept that contribution as usual. This claims the single writer slot and needs parent edit or full authority. Spawn a subagent as conversational if you expect to reuse it; a bounded subagent ends with its assignment.

### Write the assignment

Give the subagent enough context to act without the parent's conversation:

- Approved outcome and scope, relevant files and evidence, and decisions already made with their provenance.
- Constraints, permitted actions, exact file/directory ownership, dependencies that must be satisfied first, and decisions the subagent must not make.
- Observable acceptance criteria, focused checks to run, evidence/artifacts to return, and known verification limitations.

Request a concise outcome (`DONE`, `BLOCKED`, or `NEEDS_CONTEXT` in the report summary), changes/findings, verification commands/results, and uncertainty. Subagents ask for clarification with `team` messages and deliver results with `spawn_report`. A blocked report is distinct from completion. Do not ask for a process diary.

### Coordinate within approved scope

Use background mode when other useful work remains; foreground and `join`/`join_all` wait until a subagent reports, goes idle without a report, or requests permission. Join before relying on a subagent result or answering from it. Use `status` for inspection, not waiting.

Resolve each pending request before observing that subagent again. Use `wait: true` on approve, deny, retry, or followup to resume and wait in one call unless you have other work or pending subagents to handle. Otherwise join later. Do not poll.

There is strictly one unresolved writer. Ownership lasts through permission/input waits, reporting, review, corrections, failure, and cleanup until acceptance or explicit discard resolves the contribution. No concurrency override exists, even if the user requests parallel writers. Parallel readonly investigation is permitted. Parent repository writes and unsandboxed Bash are blocked while a child owns a contribution; sandboxed readonly review remains available. Do not work around this using another path, subagent, or tool. Schedule dependent writing assignments only after the preceding contribution is accepted into the updated parent baseline.

Subagent questions arrive as team messages, between your tool calls or as a new turn. Answer with `team` (to=subagent ID) from established user decisions or evidence. A conversational subagent without a worktree can wait idle without reporting; join returns, and your answer wakes it. Other subagents report `blocked` if they lack context. Use `followup` for eligible corrections; a team message never starts an assignment. Clearly distinguish a parent inference from user-approved intent. If a missing decision changes scope, behavior, ownership, or acceptance criteria, ask the user and wait rather than inventing it.

For permissions, check the command, directory and scope, then use `approve` or `deny` with the live `request` handle. If the full request is missing, fetch status first. Prefer `permissionLifetime: "assignment"` for repeated narrow scopes you can authorize for the remaining assignment, such as a dedicated test socket. Otherwise approve once. Unsandboxed execution is always single-use. Only the user approval UI can extend parent authority. Never bypass a denial.

### Review and accept

Inspect `status`, `report`, and `diff`. `join` and observation do not integrate anything. Check explicit assignment outcome, quiescence/cleanup, acceptance criteria, changed paths, and fresh verification evidence. A subagent's success claim is not proof.

When independent review is required or warranted, have a readonly reviewer inspect the unaccepted revision. Supply the exact diff or artifact path, intended behavior and known risks. Let the reviewer assess correctness independently. Keep the conversational implementer available for corrections and check the revised contribution against the findings before acceptance.

The runtime tries the other models configured for the role before a provider error interrupts an assignment. If one is still interrupted, use `spawn_control` with `action=retry`, `id` and the current `assignmentId` to continue from saved history, even for bounded subagents. Respect intentional stops.

For an idle unaccepted conversational edit subagent, request corrections using `followup` and its current assignment ID. Corrections stay in that contribution. For a bounded subagent needing corrections, do not start a competing writer: explicitly resolve/discard the existing contribution, preserve needed evidence, and issue a new scoped assignment. Do not accept known-bad changes just to free the writer slot.

Use `accept` explicitly only for the current completed, closed/quiescent revision after review. Acceptance integrates into the immediate parent's task workspace, not the original checkout. Compatible parent changes are preserved. After acceptance, further implementation needs a new subagent and fresh baseline. Close conversational subagents when finished; readonly subagents can receive another assignment before close. Final task integration retains the configured approval policy; do not add approval prompts when integration is already allowed.

Treat `integration=needs_parent` or `failed`, incomplete turns, crashes, timeouts, cancellation, and unresolved cleanup as non-success. Inspect retained workspace/patch/conflict diagnostics; never blindly apply a patch or assume ownership was released. `stop` cancels execution but does not dispose the contribution. `discard` explicitly disposes a quiescent unwanted contribution; confirm destructive scope under the existing policy. Preserve recovery artifacts when resolution is unsafe or blocked.

### Continue and stop

After acceptance, choose the next useful assignment from the approved goal and its dependencies without repeatedly asking "what next?" Continue automatically only within that scope. Stop when the goal is complete, the user intervenes, or a genuine decision/permission/cleanup blocker needs user input. Do not invent additional cleanup or features after completion. Close unused threads and report verified results and remaining uncertainty concisely.

Before ordinary compaction, retain whether orchestration is active, the approved goal and its source, constraints, decisions/rationale and who made them, assignment dependencies, subagent/current assignment/request IDs, contribution review/acceptance state, evidence paths, blockers, and next step. Reconcile live status through `spawn_control` afterward. A summary preserves context; it is never executable permission or evidence that a contribution was accepted.
