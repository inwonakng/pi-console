export const PROJECT_PROPOSAL_TOOLS = ["project_instructions", "project_config"];
/** Set only for top-level project threads and coordinators. */
export const PROJECT_PROPOSALS = "UBIPI_PROJECT_PROPOSALS";

/** Everything a coordinator can do: its Pi process is launched with exactly these tools. */
export const COORDINATOR_TOOLS = ["schedule", "thread_start", "thread_message", "thread_configure", "thread_list", "thread_read", "thread_request", "thread_stop", "thread_cancel", "project_merge", "project_board", "project_memory", ...PROJECT_PROPOSAL_TOOLS];
/** Set by the service from the stored session role. */
export const PROJECT_ROLE = "UBIPI_PROJECT_ROLE";
