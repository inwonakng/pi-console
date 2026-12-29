export const WORKER_REQUEST: "pi-console-worker:";
export const TEAM_DELIVER_COMMAND: "pi-console-team-deliver";
export const TEAM_DELIVERY_RESULT: "pi-console-team-delivery-result";
export type TeamPost = { id: string; from: string; to: string; text: string; time: string };
/** A message from outside this session's team. The session holds each ID at most once. */
export type ProjectPost = { id: string; text: string; time: string } & (
  | { from: "coordinator" }
  /** A report, for the coordinator only. */
  | { from: "thread"; threadId: string; name: string; host: string; outcome: "completed" | "error" | "aborted";
    /** It sums up the user's own conversation in the thread; no task was finished. */
    summary?: true }
);
export type ScheduleCheck = { command: string; trigger: "exit_success" | "exit_failure" | "output_changed"; networkAccess?: boolean; unsandboxed?: boolean };
export type ScheduledWake = { id: string; run: string; message: string; attempt: number; check?: ScheduleCheck; result?: string };
export type TeamDelivery = { schedule: ScheduledWake } | { assignmentId?: string; post: TeamPost } | { project: ProjectPost; startTurn: boolean };
export const PROJECT_MESSAGE: "project_message";
export function validTeamMessage(value: unknown): value is string;
export function teamBoardPath(root: string, sessionFile: string): string;
export function recordTeamPost(path: string, from: string, to: string, text: string): TeamPost;
