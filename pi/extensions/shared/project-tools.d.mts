export const COORDINATOR_TOOLS: readonly string[];
export const PROJECT_PROPOSAL_TOOLS: readonly string[];
export const PROJECT_PROPOSALS: "UBIPI_PROJECT_PROPOSALS";
export const PROJECT_ROLE: "UBIPI_PROJECT_ROLE";

export type ProjectRunContext = { canPublish: boolean; coordinatorMerge?: "ask" | "auto"; hasRepos?: boolean; section?: string; memory?: string };
