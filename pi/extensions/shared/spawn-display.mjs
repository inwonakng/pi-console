const DISPLAY_FIELDS = ["runId", "id", "status", "progress", "agent", "role", "transcriptPath", "resultPath", "patchPath"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function runDetails(run) {
  const visible = {};
  for (const key of DISPLAY_FIELDS) {
    const value = run[key];
    if (typeof value === "string" || value === null) visible[key] = value;
  }
  if (visible.patchPath == null && typeof run.worktree?.patchPath === "string") visible.patchPath = run.worktree.patchPath;
  if (Array.isArray(run.requests)) {
    const questions = run.requests.flatMap(request => typeof request?.id === "string" && typeof request.question === "string"
      ? [{ id: request.id, question: request.question }] : []);
    if (questions.length) visible.requests = questions;
  }
  if (typeof run.sender?.kind === "string") {
    visible.sender = { kind: run.sender.kind, ...(typeof run.sender.id === "string" ? { id: run.sender.id } : {}) };
  }
  return visible;
}

/** Display metadata only. Keep full execution state in the run's status artifact. */
export function spawnDisplayDetails(details) {
  if (!object(details)) return details;
  if (Array.isArray(details.runs)) return { runs: details.runs.filter(object).map(runDetails) };
  // Other result types (e.g. spawn_control models) do not describe a run.
  if (typeof details.runId !== "string" && typeof details.id !== "string") return details;
  return runDetails(details);
}
