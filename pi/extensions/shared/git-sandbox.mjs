/** Runs pi-console's own Git calls in a sandbox. Git runs commands that a repository's settings name (filters, hooks, merge
 * drivers), and an agent can plant such settings. Here they get no network, no sockets and only the writes the call needs.
 * Node built-ins only: the service imports this file too. */
import { closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

// ---- seccomp: no socket() of any family, no io_uring, no foreign ABI. Local Git needs none of them.
const ARCH = { x64: { audit: 0xc000003e, socket: 41 }, arm64: { audit: 0xc00000b7, socket: 198 } }[process.arch];
export function seccompFilter() {
  const LD = 0x20, JEQ = 0x15, JGE = 0x35, RET = 0x06, ALLOW = 0x7fff0000, EPERM = 0x00050001;
  const program = [
    [LD, 0, 0, 4],                       // arch
    [JEQ, 0, 5, ARCH.audit],             // foreign ABI -> deny
    [LD, 0, 0, 0],                       // syscall number
    [JEQ, 3, 0, ARCH.socket],            // socket -> deny
    [JGE, 2, 0, 0x40000000],             // x32 -> deny
    [JGE, 0, 2, 425],                    // below io_uring_setup -> allow
    [JGE, 1, 0, 428],                    // above io_uring_register -> allow
    [RET, 0, 0, EPERM],
    [RET, 0, 0, ALLOW],
  ];
  const buffer = Buffer.alloc(program.length * 8);
  program.forEach(([code, jt, jf, k], i) => {
    buffer.writeUInt16LE(code, i * 8); buffer[i * 8 + 2] = jt; buffer[i * 8 + 3] = jf; buffer.writeUInt32LE(k, i * 8 + 4);
  });
  return buffer;
}

// ---- Git directory, read without Git and without trusting one file alone: Git's own answer follows a planted commondir.
const present = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const directory = (path) => !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const small = (path) => { const stat = lstatSync(path, { throwIfNoEntry: false }); return stat?.isFile() && stat.size < 8192 ? readFileSync(path, "utf8").replace(/\n$/, "") : undefined; };
const canonical = (path) => { try { return realpathSync(path); } catch { return undefined; } };
/** `root` is the canonical top level of a checkout, or a Git directory itself. A linked worktree counts only if the other side
 * points back at it. A submodule or --separate-git-dir checkout has no such pointer; its target must be a whole Git directory. */
export function gitDirectories(root) {
  const link = join(root, ".git"), pointer = small(link)?.match(/^gitdir: ([^]+)$/)?.[1];
  // Under a link, a command that may write beside it could put another one there.
  const refuseLink = (path) => { if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${path} is a symbolic link, which is not supported here`); };
  refuseLink(link);
  const own = pointer ? canonical(resolve(root, pointer)) : directory(link) ? link : present(link) ? undefined : root;
  if (!own) throw new Error(`${link} does not lead to a Git directory`);
  let common = own;
  if (pointer && basename(dirname(own)) === "worktrees" && present(join(own, "commondir"))) {
    common = dirname(dirname(own));
    const back = small(join(own, "gitdir")), shared = small(join(own, "commondir"));
    if (!back || canonical(resolve(own, back)) !== canonical(link)) throw new Error(`${own} belongs to another worktree`);
    if (!shared || canonical(resolve(own, shared)) !== common) throw new Error(`${own}/commondir redirects this repository`);
  }
  if (present(join(common, "commondir"))) throw new Error(`${common}/commondir redirects this repository`);
  for (const name of ["objects", "refs", "HEAD"]) refuseLink(join(common, name));
  if (!directory(join(common, "objects")) || !directory(join(common, "refs")) || !small(join(common, "HEAD"))) throw new Error(`${common} is not a Git directory`);
  return { own, common };
}

const CONFIG = ["config", "config.worktree", "commondir", "hooks", "modules", "info"];
/** What sandbox-runtime 0.0.81 puts before its network rules for Bash. */
const MAC_BASE = `(version 1)
(deny default)
; Essential permissions - based on Chrome sandbox policy
; Process permissions
(allow process-exec)
(allow process-fork)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow mach-priv-task-port (target same-sandbox))
; User preferences
(allow user-preference-read)
; Mach IPC - specific services only (no wildcard)
(allow mach-lookup
  (global-name "com.apple.audio.systemsoundserver")
  (global-name "com.apple.distributed_notifications@Uv3")
  (global-name "com.apple.FontObjectsServer")
  (global-name "com.apple.fonts")
  (global-name "com.apple.logd")
  (global-name "com.apple.lsd.mapdb")
  (global-name "com.apple.PowerManagement.control")
  (global-name "com.apple.system.logger")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.bsd.dirhelper")
  (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.coreservices.launchservicesd")
)
; POSIX IPC - shared memory
(allow ipc-posix-shm)
; POSIX IPC - semaphores for Python multiprocessing
(allow ipc-posix-sem)
; IOKit - specific operations only
(allow iokit-open
  (iokit-registry-entry-class "IOSurfaceRootUserClient")
  (iokit-registry-entry-class "RootDomainUserClient")
  (iokit-user-client-class "IOSurfaceSendRight")
)
; IOKit properties
(allow iokit-get-properties)
; Specific safe system-sockets, doesn't allow network access
(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))
; sysctl - specific sysctls only
(allow sysctl-read
  (sysctl-name "hw.activecpu")
  (sysctl-name "hw.busfrequency_compat")
  (sysctl-name "hw.byteorder")
  (sysctl-name "hw.cacheconfig")
  (sysctl-name "hw.cachelinesize_compat")
  (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cpufrequency")
  (sysctl-name "hw.cpufrequency_compat")
  (sysctl-name "hw.cputype")
  (sysctl-name "hw.l1dcachesize_compat")
  (sysctl-name "hw.l1icachesize_compat")
  (sysctl-name "hw.l2cachesize_compat")
  (sysctl-name "hw.l3cachesize_compat")
  (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.logicalcpu_max")
  (sysctl-name "hw.machine")
  (sysctl-name "hw.memsize")
  (sysctl-name "hw.ncpu")
  (sysctl-name "hw.nperflevels")
  (sysctl-name "hw.packages")
  (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.pagesize")
  (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max")
  (sysctl-name "hw.tbfrequency_compat")
  (sysctl-name "hw.vectorunit")
  (sysctl-name "kern.argmax")
  (sysctl-name "kern.bootargs")
  (sysctl-name "kern.hostname")
  (sysctl-name "kern.maxfiles")
  (sysctl-name "kern.maxfilesperproc")
  (sysctl-name "kern.maxproc")
  (sysctl-name "kern.ngroups")
  (sysctl-name "kern.osproductversion")
  (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype")
  (sysctl-name "kern.osvariant_status")
  (sysctl-name "kern.osversion")
  (sysctl-name "kern.secure_kernel")
  (sysctl-name "kern.tcsm_available")
  (sysctl-name "kern.tcsm_enable")
  (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.version")
  (sysctl-name "kern.willshutdown")
  (sysctl-name "machdep.cpu.brand_string")
  (sysctl-name "machdep.ptrauth_enabled")
  (sysctl-name "security.mac.lockdown_mode_state")
  (sysctl-name "sysctl.proc_cputype")
  (sysctl-name "vm.loadavg")
  (sysctl-name-prefix "hw.optional.arm")
  (sysctl-name-prefix "hw.optional.arm.")
  (sysctl-name-prefix "hw.optional.armv8_")
  (sysctl-name-prefix "hw.perflevel")
  (sysctl-name-prefix "kern.proc.all")
  (sysctl-name-prefix "kern.proc.pgrp.")
  (sysctl-name-prefix "kern.proc.pid.")
  (sysctl-name-prefix "machdep.cpu.")
  (sysctl-name-prefix "net.routetable.")
)
; V8 thread calculations
(allow sysctl-write
  (sysctl-name "kern.tcsm_enable")
)
; Distributed notifications
(allow distributed-notification-post)
; Specific mach-lookup permissions for security operations
(allow mach-lookup (global-name "com.apple.SecurityServer"))
; File I/O on device files
(allow file-ioctl (literal "/dev/null"))
(allow file-ioctl (literal "/dev/zero"))
(allow file-ioctl (literal "/dev/random"))
(allow file-ioctl (literal "/dev/urandom"))
(allow file-ioctl (literal "/dev/dtracehelper"))
(allow file-ioctl (literal "/dev/tty"))
(allow file-ioctl file-read-data file-write-data
  (require-all
    (literal "/dev/null")
    (vnode-type CHARACTER-DEVICE)
  )
)`;

/** The descriptor is what gets mounted. Its path must be the one asked for, so no part of it was a link when it was opened. */
function openDirectory(path) {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
  if (readlinkSync(`/proc/self/fd/${fd}`) === path) return fd;
  closeSync(fd); throw new Error(`${path} is reached through a link`);
}
/** Where Bash cannot write: in /tmp another process could replace a file between its creation and its use. */
export function stateDirectory() {
  const path = join(resolve(process.env.PI_WORKSPACE_ROOT ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pi", "workspaces")), "tmp");
  mkdirSync(path, { recursive: true });
  return realpathSync(path);
}
/** -c wins over every file, and Git passes it on to the Git processes it starts, also in submodules. */
const QUIET = ["-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
  "-c", "worktree.useRelativePaths=false"]; // Git would record it in the config, which is read-only

/** What a call may write, besides the directories in `writes`. Nothing by default.
 * files: the checkout, without its Git directory.  store: objects, refs/pi with its logs, and .git/lfs.
 * index: a linked worktree's own HEAD and index.
 * worktrees: .git/worktrees, to add or remove one.  refs: the whole Git directory apart from its settings, for update-ref.
 * The last two reach files that lead Git to other settings, so hooks are off. The callers only use them where Git then runs no command. */
/** Hooks can be files, or since Git 2.54 settings. Those have a switch for each event since 2.55. These are the events of the calls that use this. */
export const HOOKS_OFF = ["core.hooksPath=/dev/null", ...["reference-transaction", "post-index-change", "post-checkout"].map((event) => `hook.${event}.enabled=false`)].flatMap((setting) => ["-c", setting]);
let cannotSwitch;
function quiet(can, root) {
  if (!can.has("refs") && !can.has("worktrees")) return QUIET;
  cannotSwitch ??= /^git version 2\.54\./.test(spawnSync("git", ["version"]).stdout ?? "");
  if (cannotSwitch && inert(root, ["config", "--get-regexp", "^hook\\."]).status === 0) throw new Error("Git 2.54 cannot turn off the hooks in this repository's settings. Use another Git version, or remove the hook.* settings.");
  return [...QUIET, ...HOOKS_OFF];
}
/** Makes missing directories one by one, so that none is made through a link. */
function makeDirectories(base, path) {
  for (const part of path.split("/")) { base = join(base, part); if (!directory(base)) mkdirSync(base); }
  return base;
}
/** The writable directories of `store`. LFS makes its own on first use, but cannot where the parent is read-only. */
function storeDirectories(common) {
  if (present(join(common, "reftable"))) throw new Error(`${common} keeps its refs in the reftable format, which is not supported here`);
  const paths = ["objects", "refs/pi", "logs/refs/pi"].map((path) => makeDirectories(common, path));
  if (directory(join(common, "lfs"))) paths.push(join(common, "lfs"));
  return paths;
}

let bubblewrap;
/** What this bubblewrap can do. As for Bash: a setuid one, or one older than 0.8, has no --disable-userns. */
function bubblewrapOptions() {
  if (bubblewrap) return bubblewrap;
  const path = (process.env.PATH ?? "").split(":").map((part) => join(part, "bwrap")).find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
  const { stdout, stderr } = spawnSync("bwrap", ["--help"], { encoding: "utf8", timeout: 5000 }), help = `${stdout ?? ""}${stderr ?? ""}`;
  const options = { bindFd: help.includes("--bind-fd"), userns: !!path && !(statSync(path).mode & 0o4000) && help.includes("--disable-userns") };
  return help.includes("--ro-bind") ? bubblewrap = options : options;
}

function linuxSandbox({ root, writes = [] }, can) {
  const fds = [], extra = [], { bindFd, userns } = bubblewrapOptions();
  const pass = (fd) => { fds.push(fd); return String(2 + fds.length); };
  const bind = (path) => {
    const fd = openDirectory(path);
    if (bindFd) extra.push("--bind-fd", pass(fd), path); else { closeSync(fd); extra.push("--bind", path, path); }
  };
  const readOnly = (path) => { if (present(path)) extra.push("--ro-bind", path, path); };
  const files = () => { if (can.has("files")) { bind(root); readOnly(join(root, ".git")); } };
  try {
    writes.forEach(bind);                                  // first: nothing here can undo what follows
    const { own, common } = can.size || root.startsWith("/dev/") ? gitDirectories(root) : {}, linked = own !== common;
    for (const path of [common, own, root]) if (path?.startsWith("/dev/")) readOnly(path); // hidden by --dev
    if (can.size) {
      const inside = root.startsWith(`${common}/`);        // a worktree in its bare repository would be covered by the next mount
      if (!inside) files();
      if (can.has("refs")) { makeDirectories(common, "hooks"); bind(common); for (const name of CONFIG) readOnly(join(common, name)); }
      else {
        extra.push("--ro-bind", common, common);
        if (can.has("store")) storeDirectories(common).forEach(bind);
        if (can.has("worktrees")) bind(makeDirectories(common, "worktrees")); else if (linked && can.has("index")) bind(own);
      }
      if (linked) for (const name of ["commondir", "gitdir", "config.worktree"]) readOnly(join(own, name));
      if (inside) files();
    }
    const filter = join(stateDirectory(), `seccomp-${randomUUID()}`);
    writeFileSync(filter, seccompFilter(), { flag: "wx" });
    try { extra.push("--seccomp", pass(openSync(filter, "r"))); } finally { rmSync(filter); }
    return {
      command: "bwrap",
      args: ["--new-session", "--die-with-parent", "--unshare-user", ...(userns ? ["--disable-userns"] : []), "--unshare-pid", "--unshare-net", "--unshare-ipc",
        "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--setenv", "TMPDIR", "/dev/shm", ...extra, "--"],
      fds, env: {}, close: () => fds.forEach((fd) => closeSync(fd)),
    };
  } catch (error) { fds.forEach((fd) => closeSync(fd)); throw error; }
}

// ---- macOS. Allow rules only, so nothing depends on which of two rules wins. No network rule: denied by default.
// Rules match by path, so they also cover files that do not exist yet. Paths must be canonical (/private/tmp).
function macSandbox({ root, writes = [] }, can) {
  const temporary = mkdtempSync(join(stateDirectory(), "sandbox-"));
  try {
    const no = (kind, path) => `(require-not (${kind} ${JSON.stringify(path)}))`;
    /** What is in a directory, but not the directory itself nor those on the way to an exception: they could be moved out of the
     * rules, changed and moved back. */
    const within = (path, except = []) => `(require-all (subpath ${JSON.stringify(path)}) ${[no("literal", path), ...except.filter((name) => name.startsWith(`${path}/`)).flatMap((name) => {
      const rules = [no("subpath", name)];
      for (let parent = dirname(name); parent !== path; parent = dirname(parent)) rules.push(no("literal", parent));
      return rules;
    })].join(" ")})`;
    const allow = [temporary, ...writes].map((path) => within(path));
    if (can.size) {
      const { own, common } = gitDirectories(root), settings = [common, own].flatMap((path) => [...CONFIG, "gitdir"].map((name) => join(path, name)));
      if (can.has("files")) allow.push(within(root, root.startsWith(`${common}/`) ? [join(root, ".git")] : [join(root, ".git"), common, own]));
      if (can.has("refs")) { makeDirectories(common, "hooks"); allow.push(within(common, settings)); }
      if (can.has("store")) allow.push(...storeDirectories(common).map((path) => within(path)));
      if (can.has("worktrees")) allow.push(within(makeDirectories(common, "worktrees")));
      else if (own !== common && can.has("index")) allow.push(within(own, settings));
    }
    return {
      command: "/usr/bin/sandbox-exec",
      args: ["-p", `${MAC_BASE}\n(allow file-read*)\n(allow file-write*\n  ${allow.join("\n  ")})\n`],
      fds: [], env: { TMPDIR: temporary }, close: () => rmSync(temporary, { recursive: true, force: true }),
    };
  } catch (error) { rmSync(temporary, { recursive: true, force: true }); throw error; }
}

// ---- Running
const sandboxFor = process.platform === "darwin" ? macSandbox : linuxSandbox;
const START_FAILURE = /^(?:bwrap|sandbox-exec): /m;
/** Never a status: exit 1 means "conflict" or "no" to callers. */
const notStarted = (reason) => Object.assign(new Error(probed?.ok
  // It worked before, so this can also be output of a command that Git did run.
  ? `The sandbox for pi-console's Git commands reported that it could not start: ${reason.trim()}`
  : `The sandbox for pi-console's Git commands could not start, so nothing was run. Access mode full runs them without it. Reason: ${reason.trim()}`), { reason: reason.trim() });

/** Commands that run nothing from the settings, as pi-console calls them: `log` without signatures, `commit-tree` without -S. They read no
 * index and no working files; an object missing from a partial clone would run one, which GIT_NO_LAZY_FETCH prevents. */
const INERT = new Set(["rev-parse", "symbolic-ref", "config", "remote", "var", "branch", "for-each-ref", "merge-base", "rev-list", "log", "ls-tree", "cat-file", "commit-tree"]);
const subcommand = (args) => args.slice(args.findIndex((arg, index) => !arg.startsWith("-") && !["-c", "-C"].includes(args[index - 1])));
const runsNothing = (args) => { const [name, next] = subcommand(args); return INERT.has(name) || name === "worktree" && next === "list"; };
/** Those that can save the first LFS object. */
const FILTERS = new Set(["add", "apply", "merge", "reset", "status"]);

function prepare(args, { root, may, writes = [] }, options, direct) {
  // `writes` are canonical already. Resolving them here would follow a link that someone put there meanwhile.
  const policy = { root: direct ? root : realpathSync(root), may, writes };
  const can = new Set(policy.may);
  if (can.has("store") && !direct && FILTERS.has(subcommand(args)[0])) makeLfsDirectory(policy.root);
  const call = direct ? { command: "git", args: [], fds: [], env: {}, close() {} } : sandboxFor(policy, can);
  const { own, common } = !direct && can.has("index") ? gitDirectories(policy.root) : {};
  const settings = own && own !== common && join(own, "config.worktree"), had = settings && present(settings);
  return { ...call, args: [...call.args, ...(direct ? [] : ["git"]), ...quiet(can, root), "-C", policy.root, ...args],
    env: { ...(options.env ?? process.env), ...call.env, GIT_NO_LAZY_FETCH: "1" },
    check({ status, stderr, error }) {
      if (!direct && (error?.code === "ENOENT" || (status !== 0 && START_FAILURE.test(stderr)))) throw notStarted(stderr.toString() || error.message);
      // Linux cannot protect a file that does not exist.
      if (settings && !had && present(settings)) { rmSync(settings, { recursive: true }); throw new Error(`A command in this repository's Git settings tried to add ${settings}`); }
    } };
}
/** An empty directory is harmless, and the first LFS object could not be saved without it. */
function makeLfsDirectory(root) {
  const { common } = gitDirectories(root);
  if (!present(join(common, "lfs")) && inert(root, ["config", "--get-regexp", "^filter\\.lfs\\.(clean|process)$"]).status === 0) mkdirSync(join(common, "lfs"));
}
const inert = (root, args) => run(prepare(args, { root }, {}, true), {});

function run(call, { env: _env, direct: _direct, ...options }) {
  try {
    const result = spawnSync(call.command, call.args, { maxBuffer: 128 * 1024 * 1024, ...options, env: call.env, stdio: ["pipe", "pipe", "pipe", ...call.fds] });
    const { status, error } = result, stdout = result.stdout ?? Buffer.alloc(0), stderr = result.stderr ?? Buffer.alloc(0);
    call.check({ status, stderr, error });
    return { status: status ?? -1, stdout, stderr: error && !stderr.length ? Buffer.from(error.message) : stderr };
  } finally { call.close(); }
}

/** Run one Git command. Those that run nothing stay outside the sandbox. With `direct`, the others run without a sandbox if none can start, as Bash does in access mode full. */
export function gitSync(args, policy, options = {}) {
  return run(prepare(args, policy, options, withoutSandbox(args, options)), options);
}

/** The same without blocking. Output beyond `maxBuffer`, a timeout and an abort reject. */
export function gitAsync(args, policy, options = {}) {
  const { input, timeout, signal, maxBuffer = 128 * 1024 * 1024 } = options;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const call = prepare(args, policy, options, withoutSandbox(args, options));
    let child, failure, timer;
    const output = { stdout: [], stderr: [] }, size = { stdout: 0, stderr: 0 };
    // The sandbox ends with its first process, and everything in it.
    const stop = (error) => { failure ??= error; child.kill("SIGKILL"); };
    const abort = () => stop(signal.reason);
    const finish = (status, error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      const stdout = Buffer.concat(output.stdout), stderr = Buffer.concat(output.stderr);
      try { call.check({ status, stderr, error }); if (failure ?? error) throw failure ?? error; resolve({ status: status ?? -1, stdout, stderr }); }
      catch (problem) { reject(problem); }
      finally { if (!call.fds.length) call.close(); }
    };
    // spawn, because execFile passes no extra descriptors.
    try { child = spawn(call.command, call.args, { env: call.env, stdio: ["pipe", "pipe", "pipe", ...call.fds] }); }
    catch (error) { call.close(); throw error; }
    child.once("error", (error) => finish(null, error));
    if (call.fds.length) call.close();
    if (!child.stdout) return; // no descriptors left for pipes: only the error event follows
    signal?.addEventListener("abort", abort, { once: true });
    if (timeout) timer = setTimeout(() => stop(Object.assign(new Error(`git ${args[0]} timed out`), { code: "ETIMEDOUT" })), timeout);
    for (const name of ["stdout", "stderr"]) child[name].on("data", (data) => {
      if ((size[name] += data.length) > maxBuffer) stop(Object.assign(new Error("Git output exceeds its limit"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }));
      else output[name].push(data);
    });
    child.stdin.on("error", () => {}); // Git may exit before it has read everything.
    child.stdin.end(input);
    child.once("close", (status) => finish(status));
  });
}

const must = (result, args) => { if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim() || `exit ${result.status}`}`); return result.stdout.toString().trim(); };
/** `git worktree add`, in the steps that Git itself takes, so that filters and the post-checkout hook run without access to
 * .git/worktrees, where they could redirect other worktrees. The directory is made here: only it becomes writable, not its
 * neighbours. `leading` goes before each command. Returns the first step that failed, or the last. */
export function addWorktree(root, path, commit, options, leading = []) {
  mkdirSync(path);
  path = realpathSync(path);
  const step = (args, policy) => gitSync([...leading, ...args], policy, options);
  const files = { root: path, may: ["files", "store", "index"] };
  let kept = false;
  try {
    const added = step(["worktree", "add", "--no-checkout", "--detach", path, commit], { root, may: ["store", "worktrees"], writes: [path] });
    if (added.status !== 0) return added;
    const reset = step(["reset", "--hard", "--quiet", "--no-recurse-submodules"], files);
    if (reset.status !== 0) return reset;
    kept = true;
    return step(["hook", "run", "--ignore-missing", "post-checkout", "--", "0".repeat(commit.length), commit, "1"], files);
  } finally { if (!kept) discardWorktree(root, path, options); }
}
/** After a failed start, as Git does: whatever is there, also a directory that is no worktree yet. */
export function discardWorktree(root, path, options) {
  try {
    if (present(join(path, ".git"))) return removeWorktree(root, path, options).status === 0;
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch { return false; }
}
/** Where a worktree waits for its deletion. It stays if that is interrupted or fails. */
export const removedPath = (path) => `${path}.removed`;
/** Git could not remove the directory without write access to its parent. It is moved aside first, back if Git fails, and
 * deleted here, which runs no command and follows no link. */
function moveAside(root, path) {
  const { own, common } = gitDirectories(path), aside = removedPath(path);
  // Reasons for which Git would refuse.
  if (own === common || common !== gitDirectories(root).common) throw new Error(`${path} is not a worktree of ${root}`);
  if (present(join(own, "locked"))) throw new Error(`${path} is locked: ${small(join(own, "locked")) || "no reason given"}`);
  rmSync(aside, { recursive: true, force: true });
  renameSync(path, aside);
  return aside;
}
const REMOVAL = (root, path) => [["worktree", "remove", "--force", path], { root, may: ["store", "worktrees"] }];
export function removeWorktree(root, path, options) {
  const aside = moveAside(root, path);
  let result;
  try { result = gitSync(...REMOVAL(root, path), options); } finally { if (result?.status !== 0) renameSync(aside, path); }
  if (result.status === 0) rmSync(aside, { recursive: true, force: true });
  return result;
}
export async function removeWorktreeAsync(root, path, options) {
  const aside = moveAside(root, path);
  let result;
  try { result = await gitAsync(...REMOVAL(root, path), options); } finally { if (result?.status !== 0) renameSync(aside, path); }
  if (result.status === 0) await rm(aside, { recursive: true, force: true });
  return result;
}

// ---- Whether the sandbox works on this machine
let probed;
/** Runs a small real sequence in a repository of its own, so that a profile that Git cannot work with shows up here and not halfway
 * through an operation. A failure is tried again after a minute: a service runs for weeks, and the cause can be a busy machine. */
export function probeGitSandbox() {
  if (probed?.ok || probed && Date.now() - probed.at < 60_000) return probed;
  let directory;
  try {
    directory = mkdtempSync(join(stateDirectory(), "probe-"));
    const root = join(directory, "repository"), index = join(directory, "index");
    mkdirSync(root); mkdirSync(index);
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Pi", GIT_AUTHOR_EMAIL: "probe@pi.local", GIT_COMMITTER_NAME: "Pi", GIT_COMMITTER_EMAIL: "probe@pi.local" };
    const step = (args, may, more = {}, writes = []) => {
      const options = { env: { ...env, ...more }, timeout: 10_000, killSignal: "SIGKILL" };
      return must(run(prepare(args, { root, may, writes }, options, false), options), args);
    };
    const options = { env, timeout: 10_000, killSignal: "SIGKILL" }, made = spawnSync("git", ["init", "--quiet", "--template=", root], options);
    if (made.error) throw made.error;
    must(made, ["init"]);
    writeFileSync(join(root, "file"), "probe\n");
    const indexed = { GIT_INDEX_FILE: join(index, "index") };
    step(["add", "-A"], ["store"], indexed, [index]);
    const commit = step(["commit-tree", "-m", "probe", step(["write-tree"], ["store"], indexed, [index])], ["store"]);
    step(["update-ref", "HEAD", commit], ["refs"]);
    probed = { ok: true };                                 // the helpers below ask for it
    must(addWorktree(root, join(directory, "worktree"), commit, options), ["worktree"]);
    if (readFileSync(join(directory, "worktree", "file"), "utf8") !== "probe\n") throw new Error("Git did not write a worktree.");
    must(removeWorktree(root, join(directory, "worktree"), options), ["worktree"]);
  } catch (error) {
    probed = { ok: false, at: Date.now(), reason: error.reason ?? error.message };
  } finally { if (directory) rmSync(directory, { recursive: true, force: true }); }
  return probed;
}
/** Only decided before the first command: a later failure could be output that a planted command wrote to get out. */
function withoutSandbox(args, { direct }) {
  if (runsNothing(args)) return true;
  const probe = probeGitSandbox();
  if (!probe.ok && !direct) throw notStarted(probe.reason);
  return !probe.ok;
}

// ---- Git calls that need the network or the user's keys stay outside, but only with settings that an agent cannot write
/** Settings that Git itself keeps per worktree. They name no command. */
const PER_WORKTREE = /^core\.(?:bare|worktree|sparsecheckout|sparsecheckoutcone)$|^index\.sparse$/;
/** Throws unless every repository setting comes from the common config, which sandboxed Bash cannot change. Returns the variables that
 * keep Git and the processes it starts on the directories that were checked, also if someone adds a redirect meanwhile. */
export function assertOwnSettings(root) {
  root = realpathSync(root);
  const { own, common } = gitDirectories(root), trusted = join(common, "config");
  const listed = inert(root, ["config", "--list", "--show-origin", "--show-scope", "-z"]);
  if (listed.status !== 0) throw new Error(`Could not read the Git settings of ${root}`);
  const fields = listed.stdout.toString().split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [scope, origin, entry] = fields.slice(i, i + 3);
    if (scope !== "local" && scope !== "worktree" || PER_WORKTREE.test(entry.split("\n", 1)[0])) continue;
    const file = resolve(root, origin.replace(/^file:/, ""));
    if (canonical(file) !== trusted) throw new Error(`Git settings of this repository come from ${file}. Network and signing commands only use ${trusted}, because an agent could have written the other file. Move the settings there, or run the command yourself.`);
  }
  return { GIT_DIR: own, GIT_COMMON_DIR: common, GIT_WORK_TREE: root };
}
