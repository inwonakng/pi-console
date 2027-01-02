import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROJECT_ROLE } from "./shared/project-tools.mjs";
import { readExtensionSettings } from "./shared/read-extension-settings.mjs";
import { REVIEW_SETTING, getReviewMode, parseReviewMode, setReviewMode, type ReviewMode } from "./shared/review-state";
import { registerServiceOperation } from "./shared/service-operation";
import { loadSessionSetting, saveSessionSetting } from "./shared/session-settings";

const MODE_NOTICE = "ubipi-review-mode";
const VERIFY = "Always verify your own changes, whatever the review mode.";
const REVIEWER = "For a PR, use agent=reviewer with readonly access and no isolation to review the published revision, or request user review. Otherwise use a readonly subagent that did not write the change, or the user. If none is available, say that the change was not independently reviewed.";
const NOTICES: Record<ReviewMode, string> = {
  off: `Review mode: off. Do not request independent review unless the user asks for it. ${VERIFY}`,
  auto: `Review mode: auto. For ordinary GitHub tasks, review after open_pr and before merge_pr. Request independent review of changes that are costly to get wrong, affect security or shared behavior, risk data loss, are hard to reverse, or leave you uncertain. Skip it for straightforward, localized edits that you can verify. ${REVIEWER} ${VERIFY}`,
  required: `Review mode: required. Work in a task workspace. After verification and any child contributions, open the PR first for ordinary GitHub tasks. Then spawn a fresh agent=reviewer with accessMode=readonly, isolation=none and lifetime=bounded to review the full change. Wait for a pass on the captured revision before merging, integrating locally or reporting the work as finished. User confirmation and self-review do not replace this check. If the PR head, base or reviewed contents change, obtain a new pass. ${VERIFY}`,
};

function reviewNotice() {
  return { customType: MODE_NOTICE, content: NOTICES[getReviewMode()], display: false };
}

function publishReviewMode(ctx: ExtensionContext): void {
  ctx.ui.setStatus("ubipi-review-mode", `Review: ${getReviewMode()}`);
}

function restoreReviewMode(ctx: ExtensionContext): void {
  setReviewMode(parseReviewMode(loadSessionSetting(ctx, REVIEW_SETTING))
    ?? readExtensionSettings()["review-mode"]?.default ?? "auto");
  publishReviewMode(ctx);
}

/** The thread's review mode and the guidance that goes with it. */
export default function reviewExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => restoreReviewMode(ctx));
  pi.on("session_tree", (_event, ctx) => restoreReviewMode(ctx));

  const applyReviewMode = async (mode: ReviewMode, ctx: ExtensionContext) => {
    // Selecting the current default still pins that choice for this thread.
    if (loadSessionSetting(ctx, REVIEW_SETTING) !== mode) saveSessionSetting(pi, REVIEW_SETTING, mode);
    setReviewMode(mode);
    publishReviewMode(ctx);
    return { mode: getReviewMode() };
  };
  registerServiceOperation(pi, "review.set", ({ mode }, ctx) => applyReviewMode(mode, ctx));
  registerServiceOperation(pi, "review.cycle", ({ modes }, ctx) => applyReviewMode(modes[(modes.indexOf(getReviewMode()) + 1) % modes.length]!, ctx));

  pi.registerCommand("ubipi-review-mode", {
    description: "Set independent review policy: /ubipi-review-mode off|auto|required",
    handler: async (args, ctx) => {
      const mode = parseReviewMode(args);
      if (!mode) {
        ctx.ui.notify("Usage: /ubipi-review-mode off|auto|required", "warning");
        return;
      }
      await applyReviewMode(mode, ctx);
      ctx.ui.notify(`Review mode: ${mode}`, "info");
    },
  });

  // The parent thread decides about review of a subagent's work, and a coordinator changes no files.
  if (process.env.UBIPI_SPAWN_AGENT === "1" || process.env[PROJECT_ROLE] === "coordinator") return;
  // Persist the notice alongside the next prompt, so that the cached conversation prefix stays the same between requests.
  pi.on("before_agent_start", (_event, ctx) => {
    const last = ctx.sessionManager.buildContextEntries().findLast(entry => entry.type === "custom_message" && entry.customType === MODE_NOTICE);
    const message = reviewNotice();
    if (last?.type !== "custom_message" || last.content !== message.content) return { message };
  });
  // Compaction or a mode change during a run can bypass before_agent_start.
  pi.on("context", ({ messages }) => {
    const last = messages.findLast(message => message.role === "custom" && message.customType === MODE_NOTICE);
    const current = reviewNotice();
    if (last?.role !== "custom" || last.content !== current.content) {
      return { messages: [...messages, { role: "custom" as const, timestamp: Date.now(), ...current }] };
    }
  });
}
