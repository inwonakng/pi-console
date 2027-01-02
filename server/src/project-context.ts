import type { ProjectRunContext } from "../../pi/extensions/shared/project-tools.mjs";
import { projectSection, unavailableSection } from "./project-section.js";
import type { Project, ProjectStore } from "./project-store.js";
import type { CatalogThread } from "./thread-catalog.js";
import { CommandError } from "./thread-commands.js";

const PROJECT_CONTEXT_MS = 5000;
type Thread = Omit<CatalogThread, "acceptedQueue">;

function isProjectThread(thread: Thread): thread is Thread & { projectId: string } {
  return !!thread.projectId && !thread.role && !thread.parentThreadId && !thread.deleted;
}

function canPublishBranch(thread: Thread): thread is Thread & { projectId: string } {
  return isProjectThread(thread) && !thread.check;
}

export type ProjectThreadToolSelection = { tools?: string[]; check: boolean };

/** Subagents keep their profiles' tools. A missing project leaves the default selection intact. */
export async function threadToolSelection(projects: ProjectStore, thread: Thread): Promise<ProjectThreadToolSelection | undefined> {
  if (!isProjectThread(thread)) return;
  const tools = await projects.read(thread.projectId).then(({ tools }) => tools, () => undefined);
  return { tools, check: thread.check === true };
}

/** Subagents can read their parent thread's project context, but only the calling thread determines eligibility. */
export async function projectRunContext(projects: ProjectStore, caller: Thread, { parent, hostId, hosts, board, stopSignal }: {
  board?: string[];
  parent?: Thread; hostId: string; hosts?: () => { hostId: string; alias: string }[] | undefined; stopSignal: AbortSignal;
}): Promise<ProjectRunContext> {
  const canPublish = canPublishBranch(caller);
  const thread = caller.parentThreadId ? parent : caller;
  if (!thread?.projectId) return { canPublish };
  const { projectId } = thread, memory = projects.memoryDirectory(projectId);
  // A broken or slow project should not hold up the run, and Stop ends the wait.
  let giveUp!: () => void;
  const late = new Promise<never>((_resolve, reject) => { giveUp = () => reject(new Error("it could not be read in time")); });
  const timer = setTimeout(giveUp, PROJECT_CONTEXT_MS).unref();
  stopSignal.addEventListener("abort", giveUp, { once: true });
  try {
    if (stopSignal.aborted) giveUp();
    const project = await Promise.race([late, projects.read(projectId)]);
    return { canPublish, ...(caller.role === "coordinator" && { coordinatorMerge: project.merge }), hasRepos: canPublish && project.repos.length > 0, memory, section: projectSection(project, { thread, helper: !!caller.parentThreadId, hostId, hosts: hosts?.(), board, memory }) };
  } catch (error) {
    return { canPublish, memory, section: unavailableSection(error instanceof Error ? error.message : String(error)) };
  } finally {
    clearTimeout(timer);
    stopSignal.removeEventListener("abort", giveUp);
  }
}

/** What an eligible thread needs to name and place its branch. */
export async function publishingThread(projects: ProjectStore, thread: Thread, liveName?: string): Promise<{
  threadId: string; name: string; projectId: string; projectName: string; repos: string[]; repoNames: Record<string, string>; managed: boolean;
}> {
  if (!canPublishBranch(thread)) throw new CommandError("thread_unavailable", "Only a project's threads can publish a branch");
  const { id, name, projectId } = thread;
  const { repos, name: projectName } = await projects.read(projectId);
  return { threadId: id, name: liveName || name || "", projectId, projectName, repos: repos.map(repo => repo.url),
    repoNames: Object.fromEntries(repos.map(repo => [repo.name.toLowerCase(), repo.url])), managed: thread.managed ?? thread.origin === "coordinator" };
}
