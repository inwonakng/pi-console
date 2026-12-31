export const SUBAGENT_REQUEST: "ubipi-subagent:";
export const TEAM_DELIVER_COMMAND: "ubipi-op-team-deliver";
export const TEAM_DELIVERY_RESULT: "ubipi-team-delivery-result";
export type TeamPost = { id: string; from: string; to: string; text: string; time: string };
/** A message from outside this session's team. The session holds each ID at most once. */
export type ProjectPost = { id: string; text: string; time: string } & (
  | { from: "coordinator" }
  | { from: "pending"; threadId: string; name: string; host: string }
  /** A report, for the coordinator only. */
  | { from: "thread"; threadId: string; name: string; host: string; outcome: "completed" | "error" | "aborted";
    /** It sums up the user's own conversation in the thread; no task was finished. */
    summary?: true }
);
export type ScheduleCheck = { command: string; trigger: "exit_success" | "exit_failure" | "output_changed"; networkAccess?: boolean; unsandboxed?: boolean };
export type ScheduledWake = { id: string; run: string; message: string; attempt: number; check?: ScheduleCheck; result?: string };
/** A model and thinking level for an idle thread. With `retry`, only if its last turn can be continued. */
export type ThreadSettings = { model?: { provider: string; modelId: string }; thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"; retry?: boolean };
/** `retry` is the ID of the message that continues the thread's failed turn. */
export type TeamDelivery = { settings: ThreadSettings } | { retry: string } | { schedule: ScheduledWake } | { assignmentId?: string; post: TeamPost } | { project: ProjectPost; startTurn: boolean };
export const PROJECT_MESSAGE: "project_message";
export const PROJECT_PENDING: "project_pending_request";
export const COORDINATOR_DENIAL: "ubipi-coordinator-denial:";
export function validTeamMessage(value: unknown): value is string;
export function teamBoardPath(root: string, sessionFile: string): string;
export function recordTeamPost(path: string, from: string, to: string, text: string): TeamPost;
