export type ReviewMode = "off" | "auto" | "required";
export type ReviewVerdict = "pass" | "changes_requested";
export const REVIEW_SETTING = "review";

const REVIEW_MODES: ReviewMode[] = ["off", "auto", "required"];

export function parseReviewMode(input: unknown): ReviewMode | undefined {
  const value = typeof input === "string" ? input.trim().toLowerCase() : undefined;
  return REVIEW_MODES.find((mode) => mode === value);
}

// Extensions load as separate module instances, so the mode lives on globalThis.
const REVIEW_STATE_KEY = Symbol.for("pi.agent.extensions.review-state");
const globalReviewState = globalThis as typeof globalThis & Record<symbol, { reviewMode: ReviewMode } | undefined>;
const state = globalReviewState[REVIEW_STATE_KEY] ??= { reviewMode: "auto" };

/** The user's choice for this thread. No model-facing tool changes it. */
export function getReviewMode(): ReviewMode {
  return state.reviewMode;
}

export function setReviewMode(mode: ReviewMode): void {
  state.reviewMode = mode;
}
