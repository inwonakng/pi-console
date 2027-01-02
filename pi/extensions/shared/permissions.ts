import { serviceUi } from "./service-ui";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { PERMISSION_HISTORY, permissionSnapshot } from "../../scripts/permission-history.mjs";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathInside, resolveToolPath } from "./paths";
export { pathInside, resolveToolPath } from "./paths";
import { accessGeneration, accessRevision, advanceAccessRevision, getAccessMode, getScratchDirectory, invalidateAccessAuthority, onAccessInvalidated, parentAccessRevision, type AccessMode } from "./access-state";
import { readExtensionSettings } from "./read-extension-settings.mjs";
import { getInteractionMode } from "./interaction-mode";
import { notifyToolApproval } from "./notifications";
import { reviewPermission } from "./auto-permission";
import { projectMemory, projectView } from "./project-memory";
import { COORDINATOR_DENIAL } from "./team.mjs";

export type Permission = {
  // For "remote", scope is the alias of the paired host that runs the command.
  kind: "read" | "write" | "network" | "tool" | "unix-socket" | "remote";
  scope: string;
  // An edit or write of a file that can make Git run commands. Only a grant for exactly this covers it.
  git?: true;
} | {
  kind: "unsandboxed";
  scope: string;
  cwd: string;
  // Individual requests and exact-command grants default to command matching.
  scopeType?: "command" | "directory" | "session";
};

export type PermissionPreview = { text: string; filetype: string };

/** An active file action, distinct from its single-use admission handle. */
export type PermissionExecution = { recheck: () => Promise<void>; finish: () => void };
export type PermissionAuthorization = {
  // Only a standing local permission can back assignment-scoped delegation.
  coveredRevision?: number;
  // Allowed by the auto mode classifier rather than the user.
  automatic?: boolean;
  validate: () => Promise<void>;
  begin: () => Promise<PermissionExecution>;
};

export function permissionWasDenied(error: unknown): boolean {
  return !!error && typeof error === "object" && "permissionDecision" in error && error.permissionDecision === "denied";
}
/** Decided by auto mode or the project's coordinator, not by the user. */
export function permissionWasAutomatic(error: unknown): boolean {
  return !!error && typeof error === "object" && "automatic" in error && error.automatic === true;
}
export type PermissionAttempt = {
  permission: Permission;
  tool: string;
  // Agent-supplied action text only. File contents belong in the private user preview.
  preview: PermissionPreview;
  cwd: string;
  remember: boolean;
};
type PermissionRouter = (ctx: ExtensionContext, attempt: PermissionAttempt, userPreview: PermissionPreview) => Promise<PermissionAuthorization>;

export type PermissionSnapshot = Readonly<{
  revision: number;
  generation: number;
  mode: AccessMode;
  parentRevision?: number;
  grants: readonly Readonly<Permission>[];
}>;

export function capturePermissionSnapshot(): PermissionSnapshot {
  return Object.freeze({ revision: accessRevision(), generation: accessGeneration(), mode: getAccessMode(),
    parentRevision: parentAccessRevision(),
    grants: Object.freeze((getAccessMode() === "readonly" ? [] : getSessionGrants())
      .filter(grant => !["read", "write", "unix-socket"].includes(grant.kind) || canonicalPath(grant.scope) === grant.scope)
      .map(grant => Object.freeze(grant))),
  });
}

export function assertPermissionSnapshot(snapshot: PermissionSnapshot): void {
  if (snapshot.revision !== accessRevision() || snapshot.generation !== accessGeneration()
    || snapshot.parentRevision !== parentAccessRevision()) throw new Error("Permission authority changed before admission");
}

type AdmissionRouter = (ctx: ExtensionContext, snapshot: PermissionSnapshot) => Promise<void>;
export function registerAdmissionRouter(router: AdmissionRouter): void { state.admissionRouter = router; }

/** In subagents the parent's response is the admission linearization point.
 * Do not revalidate live mode after it: subsequent changes are future-only. */
export async function admitPermissionSnapshot(ctx: ExtensionContext, snapshot: PermissionSnapshot): Promise<boolean> {
  assertPermissionSnapshot(snapshot);
  if (!process.env.UBIPI_SPAWN_SUBAGENT_ID) return false;
  if (!state.admissionRouter) throw new Error("Subagent admission transport is unavailable");
  await state.admissionRouter(ctx, snapshot);
  return true;
}

type Decision = "allowed" | "denied" | "cancelled";
type HistoryRuntime = {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  pending: Set<(reason: string) => void>;
};
const key = Symbol.for("ubipi.permissions");
type PermissionState = {
  grants: Permission[];
  scheduleGrants?: Set<string>;
  queue: Promise<void>;
  lifetime: AbortController;
  history?: HistoryRuntime;
  router?: PermissionRouter;
  admissionRouter?: AdmissionRouter;
  invalidationRegistered?: boolean;
};
const globals = globalThis as typeof globalThis & { [key]?: PermissionState };
const state = globals[key] ??= { grants: [], queue: Promise.resolve(), lifetime: new AbortController() };
const sessionGrants = state.grants;
// Register once even when Pi evaluates imports under separate extension roots.
if (!state.invalidationRegistered) {
  state.invalidationRegistered = true;
  onAccessInvalidated(() => { state.scheduleGrants?.clear(); state.lifetime.abort(); state.lifetime = new AbortController(); });
}

export function registerPermissionRouter(router: PermissionRouter): void { state.router = router; }

export function validPermissionAttempt(value: unknown): value is PermissionAttempt {
  if (!value || typeof value !== "object") return false;
  const attempt = value as PermissionAttempt;
  if (typeof attempt.cwd !== "string" || canonicalPath(attempt.cwd) !== attempt.cwd
    || typeof attempt.tool !== "string" || !attempt.tool || typeof attempt.remember !== "boolean"
    || !attempt.preview || typeof attempt.preview.text !== "string" || typeof attempt.preview.filetype !== "string") return false;
  const permission = attempt.permission;
  if (!permission || typeof permission.scope !== "string" || !permission.scope) return false;
  switch (permission.kind) {
    case "read": case "write": case "unix-socket": return canonicalPath(permission.scope) === permission.scope;
    case "unsandboxed": return permission.cwd === attempt.cwd && (permission.scopeType === undefined || permission.scopeType === "command");
    case "network": case "tool": return true;
    default: return false;
  }
}

/** Audit entries are non-context data, never a source of permission grants. */
export function registerPermissionHistory(pi: ExtensionAPI): void {
  const close = () => {
    for (const cancel of state.history?.pending ?? []) cancel("Thread runtime ended.");
    state.history = undefined;
  };
  const restore = (_event: unknown, ctx: ExtensionContext) => {
    close();
    state.history = { pi, ctx, pending: new Set() };
    const pending = new Set<string>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== PERMISSION_HISTORY) continue;
      const data = entry.data as { version?: unknown; id?: unknown; state?: unknown } | undefined;
      if (data?.version !== 1 || typeof data.id !== "string") continue;
      if (data.state === "pending") pending.add(data.id);
      else pending.delete(data.id);
    }
    for (const id of pending) pi.appendEntry(PERMISSION_HISTORY, {
      version: 1, id, state: "cancelled", answeredAt: new Date().toISOString(),
      reason: "Thread resumed without a recorded permission decision.",
    });
    if (ctx.mode === "rpc") ctx.ui.setStatus(PERMISSION_HISTORY, JSON.stringify(permissionSnapshot(ctx.sessionManager.getBranch())));
  };
  pi.on("session_start", restore);
  pi.on("session_tree", restore);
  pi.on("session_shutdown", () => {
    invalidateAccessAuthority();
    close();
  });
}

function recordPermission(ctx: ExtensionContext, request: Record<string, unknown>): (state: Decision, choice?: string, reason?: string) => void {
  const runtime = state.history;
  if (!runtime || runtime.ctx.sessionManager !== ctx.sessionManager) return () => {};
  const id = randomUUID();
  let finished = false;
  const current = () => runtime === state.history;
  const finish = (state: Decision, choice?: string, reason?: string) => {
    if (finished) return;
    finished = true;
    runtime.pending.delete(cancel);
    // A branch replacement must not append an old answer to the new branch.
    if (!current() || !ctx.sessionManager.getBranch().some(entry => entry.type === "custom"
      && entry.customType === PERMISSION_HISTORY && (entry.data as { id?: unknown })?.id === id)) return;
    runtime.pi.appendEntry(PERMISSION_HISTORY, { version: 1, id, state, choice, reason, answeredAt: new Date().toISOString() });
  };
  const cancel = (reason: string) => finish("cancelled", undefined, reason);
  if (current()) {
    runtime.pi.appendEntry(PERMISSION_HISTORY, {
      ...request, version: 1, id, state: "pending", requestedAt: new Date().toISOString(),
    });
    runtime.pending.add(cancel);
  }
  return finish;
}

export function canonicalPath(path: string): string {
  const resolveLinks = (candidate: string, remainingLinks: number): string => {
    let current = resolve(candidate);
    const suffix: string[] = [];
    while (!existsSync(current)) {
      // existsSync follows symlinks: a dangling link must not be mistaken for
      // a new file inside the workspace when its target is actually outside.
      try {
        if (lstatSync(current).isSymbolicLink()) {
          if (remainingLinks === 0) throw new Error(`Too many symlinks while resolving ${path}`);
          return resolveLinks(resolve(dirname(current), readlinkSync(current), ...suffix), remainingLinks - 1);
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
      const parent = dirname(current);
      if (parent === current) throw new Error(`Cannot resolve path: ${path}`);
      suffix.unshift(basename(current));
      current = parent;
    }
    return resolve(realpathSync.native(current), ...suffix);
  };
  return resolveLinks(path, 40);
}

export function baselinePaths(cwd: string): { read: string[]; write: string[] } {
  const accessSettings = readExtensionSettings()["access-mode"];
  const agentDir = getAgentDir();
  const system = process.platform === "darwin"
    ? ["/bin", "/dev", "/etc", "/Library", "/private/etc", "/private/var/db/timezone", "/sbin", "/System", "/usr"]
    : ["/bin", "/dev", "/etc", "/lib", "/lib64", "/nix/store", "/proc", "/sbin", "/usr"];
  const read = [cwd, ...projectView(cwd)?.flatMap(item => item.path ? [item.path] : []) ?? [], ...system, "/opt", "/usr/lib/node_modules", "/usr/local/lib/node_modules",
    join(agentDir, "AGENTS.md"), join(agentDir, "agents"), join(agentDir, "prompts"), join(agentDir, "skills"),
    ...(accessSettings?.["read-paths"] ?? ["/"]).map((path) => resolveToolPath(path, cwd))];
  const write = writeBaseline(cwd, accessSettings);
  const memory = projectMemory();
  return { read: [...read, ...(memory ? [memory] : []), ...write], write };
}

export function baselineReadPaths(cwd: string): string[] {
  return baselinePaths(cwd).read;
}

export function baselineWritePaths(cwd: string): string[] {
  return writeBaseline(cwd, readExtensionSettings()["access-mode"]);
}

function writeBaseline(cwd: string, accessSettings: ReturnType<typeof readExtensionSettings>["access-mode"]): string[] {
  const configured = accessSettings?.["write-paths"] ?? ["/tmp"];
  const scratch = getScratchDirectory();
  if (scratch && canonicalPath(scratch) !== scratch) {
    throw new Error("Scratch directory no longer resolves to its generated path; start a new Pi session.");
  }
  return [
    ...(scratch ? [scratch] : []),
    ...(getAccessMode() === "readonly" ? [] : configured.map((path) => resolveToolPath(path, cwd))),
    ...(getAccessMode() === "edit" || getAccessMode() === "auto" ? projectView(cwd)?.flatMap(item => item.id && item.path ? [item.path] : []) ?? [cwd] : []),
  ];
}

export function getSessionGrants(): Permission[] {
  return sessionGrants.map((grant) => ({ ...grant }));
}

/** Unsandboxed, Unix-socket and remote grants last only as long as this process. */
export function getSavedGrants(): Permission[] {
  return getSessionGrants().filter(({ kind }) => savesGrant(kind));
}

function savesGrant(kind: Permission["kind"]): boolean {
  return kind !== "unsandboxed" && kind !== "unix-socket" && kind !== "remote";
}

export function getGrantedScopes(kind: "read" | "write" | "network" | "unix-socket"): string[] {
  if (getAccessMode() === "readonly") return [];
  return sessionGrants.filter((grant) => grant.kind === kind || (kind === "read" && grant.kind === "write"))
    .filter((grant) => grant.kind === "unsandboxed" || !grant.git)
    .filter((grant) => grant.kind === "network" || canonicalPath(grant.scope) === grant.scope)
    .map((grant) => grant.scope);
}

export function restorePermissionGrants(values: unknown, reason: "mode" | "runtime" = "runtime"): void {
  invalidateAccessAuthority(reason);
  sessionGrants.length = 0;
  if (!Array.isArray(values)) return;
  for (const value of values) {
    if (typeof value !== "object" || value === null) continue;
    const { kind, scope, git } = value as Record<string, unknown>;
    if (typeof scope !== "string" || !scope) continue;
    if ((kind === "read" || kind === "write") && scope.startsWith("/")) {
      sessionGrants.push({ kind, scope: resolve(scope), ...(git === true ? { git } : {}) });
    } else if (kind === "network" || kind === "tool") {
      sessionGrants.push({ kind, scope });
    }
    // Unsandboxed, Unix-socket and remote grants live only in this process/session.
    // Never restore them from session history, including after a branch change.
  }
}

export function hasPermission(permission: Permission, cwd: string): boolean {
  const mode = getAccessMode();
  if (mode === "full") return true;
  if (permission.kind === "write" && permission.git) {
    return mode !== "readonly" && sessionGrants.some((grant) => grant.kind === "write" && grant.git && grant.scope === permission.scope);
  }
  const { kind } = permission;
  const scope = kind === "read" || kind === "write" || kind === "unix-socket"
    ? canonicalPath(permission.scope) : permission.scope;
  if (kind === "read" && baselineReadPaths(cwd).some((path) => pathInside(canonicalPath(path), scope))) return true;
  if (kind === "write" && baselineWritePaths(cwd).some((path) => pathInside(canonicalPath(path), scope))) return true;
  if (mode === "readonly") return false;
  return sessionGrants.some((grant) => {
    if (grant.kind !== kind && !(kind === "read" && grant.kind === "write")) return false;
    if (kind === "write" && grant.kind === "write" && grant.git) return false;
    if (kind === "read" || kind === "write") return canonicalPath(grant.scope) === grant.scope && pathInside(grant.scope, scope);
    if (kind === "unix-socket") return canonicalPath(grant.scope) === grant.scope && pathInside(grant.scope, scope);
    if (permission.kind === "unsandboxed" && grant.kind === "unsandboxed") {
      const commandCwd = canonicalPath(cwd);
      if (permission.cwd !== commandCwd) return false;
      if (grant.scopeType === "session") return true;
      return grant.cwd === commandCwd && (grant.scopeType === "directory" || grant.scope === scope);
    }
    if (kind === "network") return grant.scope === "*" || grant.scope === scope || scope.startsWith(`${grant.scope}:`);
    return grant.scope === scope;
  });
}

function permissionSummary(permission: Permission): string {
  switch (permission.kind) {
    case "read": return `Allow reading ${permission.scope}? Directory approval includes descendants.`;
    case "write": return permission.git
      ? `Allow changing ${permission.scope}? Git can run commands because of this file, outside the Bash sandbox.`
      : `Allow reading and writing ${permission.scope}? Directory approval includes descendants.`;
    case "network": return permission.scope === "*"
      ? "Allow outbound network access to any host, once or for this thread? Commands can send data they can read, including inherited environment values. Filesystem restrictions and sandbox network safeguards remain in place."
      : `Allow network access to ${permission.scope}?`;
    case "tool": return `Allow running ${permission.scope}?`;
    case "unix-socket": return `Allow Unix-socket binding and connections at ${permission.scope}? Directory approval includes descendants and can expose local services. Filesystem and outbound-network restrictions remain in place.`;
    case "remote": return `Run this command on ${permission.scope}? It runs there without a sandbox, with the full access of the user running ubipi on that host. Allow once, or allow any command on ${permission.scope} for this thread. Thread grants expire on thread/branch replacement or process exit.`;
    case "unsandboxed": return `Run this command outside the sandbox in ${permission.cwd}? Approval grants unrestricted host filesystem, environment, and network access, including child processes and future script modifications. Allow once, or remember this exact command/CWD, any command from this CWD, or any command from any CWD for this thread. CWD limits which executions qualify, not what they can access. Normally sandboxed commands remain sandboxed. Thread grants expire on thread/branch replacement or process exit.`;
  }
}

/** What the classifier is told an approval would grant. */
function reviewAccess(permission: Permission): string {
  switch (permission.kind) {
    case "read": return `Read ${permission.scope}, including everything below it if it is a directory.`;
    case "write": return permission.git
      ? `Change ${permission.scope}. Git can run commands because of this file, outside the command sandbox.`
      : `Read, write and delete ${permission.scope}, including everything below it if it is a directory.`;
    case "network": return permission.scope === "*"
      ? "Outbound network access to any host. The command can send any data it can read, including environment values."
      : `Network access to ${permission.scope}.`;
    case "tool": return `Run ${permission.scope}, which runs outside the command sandbox.`;
    case "unix-socket": return `Unix-socket access at ${permission.scope}, which can expose local services.`;
    case "remote": return `UNSANDBOXED ON ANOTHER MACHINE: run this command on the paired host ${permission.scope} with no sandbox, with the full filesystem, environment and network access of the user running ubipi there.`;
    case "unsandboxed": return "UNSANDBOXED: run this command with no sandbox, with the user's full filesystem, environment and network access.";
  }
}

export function validatePermissionScope(permission: Permission, authorityCwd: string, allowOnce = false): void {
  if (!allowOnce && !hasPermission(permission, authorityCwd)) throw new Error("Supporting permission is no longer effective");
  if (permission.kind === "read" || permission.kind === "write" || permission.kind === "unix-socket") {
    if (canonicalPath(permission.scope) !== permission.scope) throw new Error("Permission path changed before execution");
  }
}

export function requestPermission(
  ctx: ExtensionContext,
  permission: Permission,
  tool: string,
  userPreview: PermissionPreview | (() => PermissionPreview),
  onSessionGrant: () => void,
  remember = true,
  options?: { authorityCwd?: string; provenance?: Record<string, unknown>; modelPreview?: PermissionPreview; onPrompt?: () => void;
    /** Always put this question to the user, whatever the access mode or earlier grants allow. */
    question?: string; scheduleId?: string },
): Promise<PermissionAuthorization> {
  const requestedGeneration = accessGeneration();
  const scopeLabel = permission.kind === "network" && permission.scope === "*"
    ? "outbound network access to any host" : permission.scope;
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, state.lifetime.signal]) : state.lifetime.signal;
  const authorityCwd = options?.authorityCwd ?? ctx.cwd;
  const directory = permission.kind === "remote" ? `Home directory on ${permission.scope}` : ctx.cwd;
  const modelPreview = options?.modelPreview ?? { text: `${tool}: ${permission.kind} ${permission.scope}`, filetype: "text" };
  const run = async () => {
    const assertCurrent = () => {
      if (accessGeneration() !== requestedGeneration) throw new Error("Permission request cancelled because the active thread or branch changed.");
      if (signal.aborted) throw new Error("aborted");
    };
    assertCurrent();
    const authorization = (allowOnce = false): PermissionAuthorization => {
      const check = () => {
        assertCurrent();
        validatePermissionScope(permission, authorityCwd, allowOnce);
      };
      let begun = false;
      return { coveredRevision: allowOnce ? undefined : accessRevision(), validate: async () => check(), begin: async () => {
        if (permission.kind !== "write" || !["write", "edit"].includes(tool)) throw new Error("Active action checks are limited to file mutations");
        if (begun) throw new Error("File action already admitted");
        begun = true;
        check();
        let finished = false;
        return { recheck: async () => {
          if (finished) throw new Error("File action has finished");
          check();
        }, finish: () => { finished = true; } };
      } };
    };
    const question = options?.question;
    if (!question && hasPermission(permission, authorityCwd)) return authorization();
    if (!question && getAccessMode() === "readonly") throw new Error(`${permission.kind} access is blocked in readonly mode: ${scopeLabel}`);
    if (state.router && process.env.UBIPI_SPAWN_SUBAGENT_ID) {
      const contents = typeof userPreview === "function" ? userPreview() : userPreview;
      const routed = await state.router({ ...ctx, signal }, { permission, tool, preview: modelPreview, cwd: canonicalPath(ctx.cwd), remember }, contents);
      assertCurrent();
      return {
        validate: async () => { assertCurrent(); await routed.validate(); assertCurrent(); },
        begin: async () => {
          assertCurrent();
          const execution = await routed.begin();
          return { recheck: async () => { assertCurrent(); await execution.recheck(); assertCurrent(); }, finish: execution.finish };
        },
      };
    }
    const schedule = options?.scheduleId;
    const key = schedule && JSON.stringify([schedule, canonicalPath(authorityCwd), permission, modelPreview.text, accessRevision()]);
    if (key && state.scheduleGrants?.has(key)) return authorization(true);
    const summary = schedule ? "Schedule " + schedule + ": " + permissionSummary(permission) : question ?? permissionSummary(permission);
    let reviewQuestion: string | undefined, reviewError: string | undefined;
    if (!question && !schedule && getAccessMode() === "auto") {
      try {
        const review = await reviewPermission(ctx, {
          access: reviewAccess(permission), tool, action: modelPreview.text, directory, fromSubagent: !!options?.provenance?.subagentId,
        }, signal);
        assertCurrent();
        // One request only: a classifier decision never becomes a session grant.
        if (review.decision === "allow") return { ...authorization(true), automatic: true };
        if (review.decision === "deny") {
          recordPermission(ctx, {
            tool, mode: getAccessMode(), scope: scopeLabel, request: summary, directory,
            preview: modelPreview.text, previewFiletype: modelPreview.filetype, previewAudience: "model",
            options: [], provenance: options?.provenance,
          })("denied", "Denied by auto mode", review.reason);
          throw Object.assign(new Error(`${permission.kind} access denied by auto mode: ${scopeLabel}\nReason: ${review.reason}\nDo not work around this decision. Use an approach within your current access, or ask the user.`),
            { permissionDecision: "denied", automatic: true });
        }
        reviewQuestion = review.reason;
      } catch (error) {
        assertCurrent();
        if (permissionWasAutomatic(error)) throw error;
        reviewError = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
      }
    }
    if (getInteractionMode(ctx) !== "interactive") {
      const review = reviewQuestion ? `\nAuto mode wants the user's decision: ${reviewQuestion}`
        : reviewError ? `\nAuto mode could not review this request: ${reviewError}` : "";
      throw new Error(`${permission.kind} access requires approval, but interaction mode is noninteractive: ${scopeLabel}${review}`);
    }
    options?.onPrompt?.();
    const contents = typeof userPreview === "function" ? userPreview() : userPreview;
    const title = JSON.stringify({
      kind: "ubipi_approval_preview", notify: false, resumable: true, tool, mode: getAccessMode(), summary: scopeLabel,
      reviewQuestion, reviewError, request: summary, directory,
      path: permission.kind === "read" || permission.kind === "write" || permission.kind === "unix-socket"
        ? permission.scope : undefined,
      preview_filetype: contents.filetype, preview: contents.text, provenance: options?.provenance,
    });
    notifyToolApproval(ctx);
    const sessionChoice = permission.kind === "unsandboxed"
      ? "Allow this command outside the sandbox for this thread"
      : permission.kind === "network" ? "Allow network for this thread"
      : permission.kind === "remote" ? `Allow any command on ${permission.scope} for this thread` : "Allow for thread";
    const sessionChoices = new Map<string, Permission>([[sessionChoice, { ...permission }]]);
    if (permission.kind === "unsandboxed") {
      sessionChoices.set("Allow any command outside the sandbox from this working directory for this thread",
        { ...permission, scopeType: "directory" });
      sessionChoices.set("Allow any command outside the sandbox for this thread",
        { ...permission, scopeType: "session" });
    }
    const choices = schedule ? ["Approve for schedule", "Deny"] : remember ? ["Allow once", ...sessionChoices.keys(), "Deny"] : ["Allow once", "Deny"];
    const finish = recordPermission(ctx, {
      tool, mode: getAccessMode(), scope: scopeLabel, reviewQuestion, request: summary, directory,
      preview: modelPreview.text, previewFiletype: modelPreview.filetype, previewAudience: "model",
      options: choices, provenance: options?.provenance,
    });
    const cancel = () => finish("cancelled", undefined, "Permission request aborted.");
    signal.addEventListener("abort", cancel, { once: true });
    let choice: string | undefined;
    try {
      choice = await serviceUi(ctx).select(title, choices, { signal });
      assertCurrent();
      if (choice?.startsWith(COORDINATOR_DENIAL)) {
        const reason = choice.slice(COORDINATOR_DENIAL.length);
        finish("denied", "Denied by the project coordinator", reason);
        throw Object.assign(new Error(`${permission.kind} access denied by the project coordinator, not by the user: ${scopeLabel}\nThe coordinator wrote: ${reason}\nDo not work around this decision.`),
          { permissionDecision: "denied", automatic: true });
      }
      if (!question && getAccessMode() === "readonly") throw new Error("Permission request cancelled because access mode changed to readonly.");
      if (key && choice === "Approve for schedule") {
        (state.scheduleGrants ??= new Set()).add(key);
        finish("allowed", choice);
        return authorization(true);
      }
      const grant = !schedule && remember && choice ? sessionChoices.get(choice) : undefined;
      if (schedule || choice !== "Allow once" && !grant) {
        const decision = choice === "Deny" ? "denied" : "cancelled";
        finish(decision, choice);
        throw Object.assign(new Error(`${permission.kind} access ${decision} by user: ${scopeLabel}`), { permissionDecision: decision });
      }
      if (grant) {
        sessionGrants.push(grant);
        advanceAccessRevision();
        if (savesGrant(grant.kind)) onSessionGrant();
      }
      finish("allowed", choice);
      return authorization(choice === "Allow once");
    } catch (error) {
      finish("cancelled", choice, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };
  // All file-tool and network requests share the frontend's one active picker.
  const current = state.queue.then(run, run);
  state.queue = current.then(() => undefined, () => undefined);
  return current;
}
