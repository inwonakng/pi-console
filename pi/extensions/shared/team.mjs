import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";

export const SUBAGENT_REQUEST = "ubipi-subagent:";
export const TEAM_DELIVER_COMMAND = "ubipi-op-team-deliver";
export const TEAM_DELIVERY_RESULT = "ubipi-team-delivery-result";
export const PROJECT_MESSAGE = "project_message";
export const PROJECT_PENDING = "project_pending_request";
/** Starts the reply that closes a permission prompt for the coordinator, followed by its reason. No tool offers such a choice. */
export const COORDINATOR_DENIAL = "ubipi-coordinator-denial:";

export function validTeamMessage(value) {
  return typeof value === "string" && !!value.trim() && Buffer.byteLength(value) <= 16384;
}

export function teamBoardPath(root, sessionFile) {
  return join(root, "teams", createHash("sha256").update(sessionFile).digest("hex") + ".jsonl");
}

export function recordTeamPost(path, from, to, text) {
  const post = { id: randomUUID(), from, to, text, time: new Date().toISOString() };
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("Team board directory is unavailable");
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600);
  try {
    const stamp = fstatSync(fd);
    if (!stamp.isFile() || stamp.nlink !== 1 || stamp.uid !== process.getuid?.()) throw new Error("Team board is unavailable");
    appendFileSync(fd, JSON.stringify(post) + "\n");
  } finally { closeSync(fd); }
  return post;
}
