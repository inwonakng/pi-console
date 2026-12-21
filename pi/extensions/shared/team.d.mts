export const WORKER_REQUEST: "pi-console-worker:";
export const TEAM_DELIVER_COMMAND: "pi-console-team-deliver";
export const TEAM_DELIVERY_RESULT: "pi-console-team-delivery-result";
export type TeamPost = { id: string; from: string; to: string; text: string; time: string };
export type TeamDelivery = { assignmentId?: string; post: TeamPost };
export function validTeamMessage(value: unknown): value is string;
export function teamBoardPath(root: string, sessionFile: string): string;
export function recordTeamPost(path: string, from: string, to: string, text: string): TeamPost;
