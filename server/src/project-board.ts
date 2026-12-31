import type { DatabaseSync } from "node:sqlite";
import { object } from "./pi-records.js";
import type { ProjectThreadReport } from "./project-thread-requests.js";
import type { ProjectDatabase } from "./project-database.js";
import { CommandError } from "./thread-commands.js";

const states = ["discussing", "working", "blocked", "review", "done", "deferred"] as const;
type State = typeof states[number];
type Decision = { question: string; recommendation: string; options?: string; resolution?: string };
type Topic = {
  id: number; title: string; status: State; updated: string; goal?: string; findings?: string; next?: string;
  decisions: Decision[]; threadIds: string[];
};
type Dispatch = { threadId: string; time: string; text: string; kind: "start" | "message" };

/** Reject malformed replicated records before they can reach the coordinator context or clients. */
export function validateBoard(row: Record<string, unknown>): void {
  const topics: unknown = JSON.parse(String(row.topics)), posts: unknown = JSON.parse(String(row.posts));
  if (!Array.isArray(topics) || !topics.every((t, i) => object(t) && t.id === i + 1 && typeof t.title === "string"
    && typeof t.updated === "string" && states.some(s => s === t.status)
    && [t.goal, t.findings, t.next].every(v => v === undefined || typeof v === "string")
    && Array.isArray(t.threadIds) && t.threadIds.every(id => typeof id === "string")
    && Array.isArray(t.decisions) && t.decisions.every(d => object(d) && typeof d.question === "string" && typeof d.recommendation === "string"
      && [d.options, d.resolution].every(v => v === undefined || typeof v === "string")))
    || !Array.isArray(posts) || !posts.every(p => object(p) && typeof p.threadId === "string" && typeof p.time === "string"
      && typeof p.text === "string" && (p.kind === "start" || p.kind === "message"))) throw new Error("Invalid project board");
}

function fail(message: string): never { throw new CommandError("invalid_command", message); }
function field(value: unknown, name: string, limit = 4096): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > limit) fail(`Expected ${name} (1-${limit} bytes)`);
  return value.trim();
}
function state(value: unknown): State {
  return states.find(s => s === value) ?? fail(`Expected status: ${states.join(", ")}`);
}
function pending(topic: Pick<Topic, "decisions">): Decision | undefined {
  const last = topic.decisions.at(-1);
  return last?.resolution ? undefined : last;
}
function visible(topic: Topic) { return { ...topic, status: pending(topic) ? "needs input" as const : topic.status }; }
function topics(db: DatabaseSync, project: string): Topic[] {
  const row = db.prepare("SELECT topics FROM hub_boards WHERE project_id=?").get(project);
  return row ? JSON.parse(String(row.topics)) : [];
}
function get(all: Topic[], id: unknown): Topic {
  return all.find(t => t.id === id) ?? fail("Unknown board topic; use project_board list");
}
function save(db: DatabaseSync, project: string, all: Topic[], topic: Topic) {
  topic.updated = new Date().toISOString();
  const data = JSON.stringify(all);
  if (Buffer.byteLength(data) > 4 * 1024 * 1024) fail("Project board exceeds 4 MiB; shorten findings on completed topics");
  db.prepare(`INSERT INTO hub_boards(project_id,topics) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET topics=excluded.topics`).run(project, data);
}
function link(all: Topic[], topic: Topic, threadId: string) {
  for (const t of all) t.threadIds = t.threadIds.filter(id => id !== threadId);
  topic.threadIds.push(threadId);
}

/** Dispatch text would otherwise disappear on delivery. Retain recent posts, not another copy of the full history. */
export function recordDispatch(db: DatabaseSync, project: string, post: Dispatch, topicId?: number): void {
  if (topicId !== undefined) {
    const all = topics(db, project), topic = get(all, topicId);
    link(all, topic, post.threadId);
    save(db, project, all, topic);
  }
  const row = db.prepare("SELECT posts FROM hub_boards WHERE project_id=?").get(project);
  const posts: Dispatch[] = row ? JSON.parse(String(row.posts)) : [];
  posts.unshift(post);
  let bytes = 0;
  const recent = posts.slice(0, 200).filter(p => (bytes += Buffer.byteLength(p.text)) <= 2 * 1024 * 1024);
  db.prepare(`INSERT INTO hub_boards(project_id,posts) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET posts=excluded.posts`).run(project, JSON.stringify(recent));
}

export class ProjectBoard {
  constructor(private readonly database: ProjectDatabase) {}

  list(project: string) {
    return this.database.use(db => topics(db, project).map(visible));
  }

  // Thread summaries are a hot path. Only a board edit changes the counts (not a thread link).
  private readonly counts = new Map<string, { open: number; input: number; review: number; blocked: number }>();
  summary(project: string) {
    const cached = this.counts.get(project);
    if (cached) return cached;
    const open = this.list(project).filter(t => t.status !== "done" && t.status !== "deferred");
    const value = { open: open.length, input: open.filter(t => t.status === "needs input").length,
      review: open.filter(t => t.status === "review").length, blocked: open.filter(t => t.status === "blocked").length };
    this.counts.set(project, value);
    return value;
  }

  context(project: string): string[] {
    return this.list(project).filter(t => t.status !== "done" && t.status !== "deferred")
      .sort((a, b) => Number(!!pending(b)) - Number(!!pending(a)) || b.updated.localeCompare(a.updated))
      .slice(0, 30).map(t => `#${t.id} [${t.status}] ${t.title}: ${(pending(t)?.question ?? t.next ?? t.goal ?? "").slice(0, 200)} ${t.threadIds.slice(-4).join(" ")}`);
  }

  messages(project: string) {
    return this.database.use(db => {
      const row = db.prepare("SELECT posts FROM hub_boards WHERE project_id=?").get(project);
      const outgoing: Dispatch[] = row ? JSON.parse(String(row.posts)) : [];
      const incoming = db.prepare(`SELECT report FROM hub_reports WHERE project_id=? AND NOT EXISTS
        (SELECT 1 FROM hub_requests WHERE id=hub_reports.thread_id AND requester IS NOT NULL) ORDER BY seq DESC LIMIT 200`).all(project)
        .map(({ report }) => ({ ...JSON.parse(String(report)) as ProjectThreadReport, kind: "report" }));
      return [...incoming, ...outgoing].sort((a, b) => a.time.localeCompare(b.time));
    });
  }

  change(project: string, p: Record<string, unknown>) {
    return this.database.transaction(db => {
      const all = topics(db, project);
      const topic: Topic = p.action === "create" ? { id: all.length + 1, title: field(p.title, "title", 160), status: "discussing",
        updated: "", decisions: [], threadIds: [] } : get(all, p.topicId);
      switch (p.action) {
        case "create":
        case "update":
          if (p.action === "create") all.push(topic);
          if (p.title !== undefined) topic.title = field(p.title, "title", 160);
          for (const key of ["goal", "findings", "next"] as const) {
            if (p[key] !== undefined) topic[key] = p[key] === "" ? undefined : field(p[key], key);
          }
          break;
        case "link": link(all, topic, field(p.threadId, "threadId")); break;
        case "decide": {
          const current = pending(topic);
          if (p.resolution !== undefined) {
            if (!current) fail("No pending decision on this topic");
            current.resolution = field(p.resolution, "resolution");
          } else {
            if (current) fail("Resolve the pending question before adding another");
            topic.decisions.push({ question: field(p.question, "question"), recommendation: field(p.recommendation, "recommendation"),
              ...(p.options !== undefined ? { options: field(p.options, "options") } : {}) });
          }
          break;
        }
        default: fail("Unknown project board action");
      }
      if (p.status !== undefined) topic.status = state(p.status);
      save(db, project, all, topic);
      this.counts.delete(project);
      return visible(topic);
    });
  }
}
