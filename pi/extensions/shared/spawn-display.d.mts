type SpawnInteractionAction =
  | "spawn" | "join" | "join_all" | "reply" | "approve" | "deny" | "followup"
  | "accept" | "stop" | "close" | "discard" | "status" | "list" | "report" | "diff" | "models" | "event";

export type SpawnInteractionOutcome =
  | "running" | "question" | "permission" | "completed" | "blocked" | "incomplete" | "failed" | "cancelled"
  | "answered" | "approved" | "denied" | "accepted" | "stopped" | "closed" | "discarded";

export type SpawnInteractionRun = {
  runId: string;
  slug: string | null;
  title: string | null;
  agent: string | null;
  role: string | null;
  /** What this action observed or did. Omitted for inspection and in-progress updates. */
  outcome?: SpawnInteractionOutcome;
  /** Spawn only. Before child confirmation this is the requested identity. */
  model?: { provider: string; id: string; confirmed: boolean };
  /** Reply only: text of the original question. The answer is in the result content. */
  question?: string;
  /** Permission decision only. The optional action preview is model-safe text, never the private UI diff. */
  permission?: {
    tool: string;
    kind: "read" | "write" | "network" | "tool" | "unix-socket" | "unsandboxed";
    preview?: string;
    decidedBy: "orchestrator" | "user";
  };
  /** Accept only: machine-readable integration outcome. Human-readable context is in the result content. */
  integration?: "pending" | "not_applicable" | "none" | "applied" | "needs_parent" | "failed";
  /** Additional failure information not present in this item's text. */
  error?: string;
};

/** Display-only snapshot. Read agent-authored bodies from the Agent message envelope in the item's text. */
export type SpawnInteractionDetails = {
  action: SpawnInteractionAction;
  /** Milliseconds spent waiting, for join, join_all, and foreground spawn. */
  waitedMs?: number;
  runs: SpawnInteractionRun[];
};

export function spawnDisplayDetails(action: SpawnInteractionAction, runs: readonly SpawnInteractionRun[], waitedMs?: number): SpawnInteractionDetails;
