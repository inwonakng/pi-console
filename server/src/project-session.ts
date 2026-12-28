import type { ProjectRunContext } from "../../pi/extensions/shared/project-tools.mjs";
import { projectSection, unavailableSection } from "./project-section.js";
import type { ProjectStore } from "./project-store.js";
import type { CatalogSession } from "./session-catalog.js";
import { CommandError } from "./session-commands.js";

const PROJECT_CONTEXT_MS = 5000;
type Session = Omit<CatalogSession, "acceptedQueue">;

function isProjectThread(session: Session): session is Session & { projectId: string } {
  return !!session.projectId && !session.role && !session.parentSessionId && !session.deleted;
}

function canPublishBranch(session: Session): session is Session & { projectId: string } {
  return isProjectThread(session) && !session.check;
}

export type ThreadToolSelection = { tools?: string[]; check: boolean };

/** Subagents keep their profiles' tools. A missing project leaves the default selection intact. */
export async function threadToolSelection(projects: ProjectStore, session: Session): Promise<ThreadToolSelection | undefined> {
  if (!isProjectThread(session)) return;
  const tools = await projects.read(session.projectId).then(({ tools }) => tools, () => undefined);
  return { tools, check: session.check === true };
}

/** Workers can read their orchestrator's project context, but only the calling session determines eligibility. */
export async function projectRunContext(projects: ProjectStore, caller: Session, { parent, hostId, hosts, stopSignal }: {
  parent?: Session; hostId: string; hosts?: () => { hostId: string; alias: string }[] | undefined; stopSignal: AbortSignal;
}): Promise<ProjectRunContext> {
  const canPublish = canPublishBranch(caller);
  const session = caller.parentSessionId ? parent : caller;
  if (!session?.projectId) return { canPublish };
  const { projectId } = session, memory = projects.memoryDirectory(projectId);
  // A broken or slow project should not hold up the run, and Stop ends the wait.
  let giveUp!: () => void;
  const late = new Promise<never>((_resolve, reject) => { giveUp = () => reject(new Error("it could not be read in time")); });
  const timer = setTimeout(giveUp, PROJECT_CONTEXT_MS).unref();
  stopSignal.addEventListener("abort", giveUp, { once: true });
  try {
    if (stopSignal.aborted) giveUp();
    const project = await Promise.race([late, projects.read(projectId)]);
    return { canPublish, memory, section: projectSection(project, { session, worker: !!caller.parentSessionId, hostId, hosts: hosts?.(), memory }) };
  } catch (error) {
    return { canPublish, memory, section: unavailableSection(projectId, error instanceof Error ? error.message : String(error)) };
  } finally {
    clearTimeout(timer);
    stopSignal.removeEventListener("abort", giveUp);
  }
}

/** What an eligible thread needs to name and place its branch. */
export async function publishingThread(projects: ProjectStore, session: Session, hostId: string, liveName?: string): Promise<{
  threadId: string; name: string; projectId: string; repos: { remote: string; path?: string }[];
}> {
  if (!canPublishBranch(session)) throw new CommandError("session_unavailable", "Only a project's threads can publish a branch");
  const { id, name, projectId } = session;
  const { repos } = await projects.read(projectId);
  return { threadId: id, name: liveName || name || "", projectId, repos: repos.map(({ remote, paths }) => ({ remote, path: paths?.[hostId] })) };
}
