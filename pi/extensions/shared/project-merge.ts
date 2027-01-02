import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getIntegrationMode } from "./integration-state";
import { requestPermission } from "./permissions";
import { projectRequest as request } from "./project-request";

type Review = {
  pr: { url: string }; status: "ready"; policy: "ask" | "auto"; repo: string; target: string; base: string; candidate: string; candidateBranch: string; message: string;
  sources: { name: string; ref: string; commit: string }[];
  stat: string; diff: string; diffBytes: number;
  verification: { host: string; run: string; text: string; trimmed: boolean };
  /** Stands for exactly what the user is shown. */
  approval?: string;
} | { status: "landed" };

const commented = (text: string): string => text.split("\n").map((line) => `# ${line}`).join("\n");

function preview({ pr, repo, target, base, candidate, candidateBranch, message, sources, stat, diff, diffBytes, verification }: Extract<Review, { status: "ready" }>): { full: string; short: string } {
  const shown = Buffer.byteLength(diff), partial = shown < diffBytes;
  const where = `git fetch origin ${candidateBranch} && git diff ${base} ${candidate}`;
  const short = [`Pull request: ${pr.url}`, `Repository: ${repo}`, `Branch: ${target}`, `From: ${base}`, `To: ${candidate}`, "", message, "", "Published commits:",
    ...sources.map(({ name, ref, commit }) => `${commit} ${ref.replace("refs/heads/", "")} (${name})`)].join("\n");
  const checks = [`Checked at this commit on ${verification.host}:`, verification.run, "", "Result:", verification.text, ...(verification.trimmed ? ["[Trimmed: the check's thread has the rest]"] : [])].join("\n");
  const notice = `ONLY THE FIRST ${Math.round(shown / 1024)} OF ${Math.round(diffBytes / 1024)} KiB OF THE DIFF ARE SHOWN. See all of it with:\n${where}`;
  return { short: `${short}\n\n${stat}`, full: [commented(short), ...(partial ? [commented(notice)] : []), commented(checks), commented(stat), diff, ...(partial ? [commented(notice)] : [])].join("\n#\n") };
}

/** The coordinator's tool for landing published work. The service does the Git work and checks everything again. */
export function registerProjectMerge(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "project_merge", label: "Merge project work", executionMode: "sequential",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    description: "Land published commits of this project's threads on a repository's default branch, following the project's merge mode. "
      + "prepare combines the exact commits with the current default branch in a temporary checkout, returns conflicts without pushing, publishes the combined commit on a delivery-<short-id> branch, opens a GitHub PR and starts a thread that checks it; the result arrives as a message, so end your turn. "
      + "land merges a GitHub PR only after that check passed. If the project, coordinator or any source thread requires review, the service also asks the check thread for independent review of the combined commit. With policy ask, land shows the user the diff and the check results and waits for approval; do not ask separately. It confirms the remote before reporting success, then cleans up; landing a landed delivery again repeats the cleanup. "
      + "If the default branch, a source branch or the policy changes, the delivery closes and must be prepared again. cancel gives up an open delivery. status lists open and recent deliveries.",
    parameters: Type.Object({
      action: Type.Union((["prepare", "land", "cancel", "status"] as const).map((action) => Type.Literal(action))),
      deliveryId: Type.Optional(Type.String({ description: "land and cancel: the ID from prepare" })),
      repo: Type.Optional(Type.String({ description: "prepare: project repository name or exact repository URL reported for a published worker branch" })),
      sources: Type.Optional(Type.Array(Type.Object({
        threadId: Type.String({ description: "The thread that published it" }),
        commit: Type.String({ description: "Full ID of the published commit, which must still be the tip of the thread's branch" }),
      }), { description: "prepare: what to land, in the order to combine it" })),
      message: Type.Optional(Type.String({ description: "prepare: commit message for the combined change: a subject line, then what changed and why" })),
      review: Type.Optional(Type.Boolean({ description: "prepare: request independent review of the combined PR in auto mode. Required review cannot be disabled." })),
      run: Type.Optional(Type.String({ description: "prepare: what to run on the combined commit, with everything needed: the check thread sees neither this conversation nor installed dependencies. Cover what the changes could break together." })),
      expect: Type.Optional(Type.String({ description: "prepare: what should happen if the combined change is correct" })),
      host: Type.Optional(Type.String({ description: "prepare: host name or ID for the check. Omit for the hub." })),
      topicId: Type.Optional(Type.Integer({ minimum: 1, description: "prepare: project board topic for the check thread" })),
    }),
    async execute(_id, { action, deliveryId, ...params }, signal, _update, ctx) {
      const call = <T>(params: Record<string, unknown>) => request<T>(ctx, "project_merge", params, undefined, signal);
      const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }], details: undefined });
      if (action === "status") return result(await call({ action }));
      if (action === "prepare") return result(await call({ action, ...params }));
      if (!deliveryId) throw new Error(`${action} needs the deliveryId from prepare`);
      if (action === "cancel") return result(await call({ action, deliveryId }));
      const review = await call<Review>({ action: "review", deliveryId });
      if (review.status !== "ready") return result(review);
      const mode = getIntegrationMode();
      if (review.policy !== "auto" || mode !== "auto") {
        const { full, short } = preview(review);
        const approval = await requestPermission({ ...ctx, signal }, { kind: "tool", scope: "project_merge" }, "project_merge", { text: full, filetype: "diff" }, () => {}, false,
          { modelPreview: { text: short, filetype: "text" }, question: `Merge ${review.pr.url} into ${review.target.replace("refs/heads/", "")} of ${review.repo}?` });
        await approval.validate();
      }
      if (mode !== getIntegrationMode()) throw new Error("Merge mode changed. Check the current permissions and try again.");
      return result(await call({ action: "land", deliveryId, approval: review.approval }));
    },
  });
}
