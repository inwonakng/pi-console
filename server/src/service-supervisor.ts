import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { privateDirectory, privateJson, syncDirectory } from "./catalog-storage.js";
import { object } from "./pi-records.js";
import { serviceInstallation, shellQuote } from "./service-paths.js";
import type { Channel } from "./session-catalog.js";

const exec = promisify(execFile);
type Startup = { version: 1; platform: "darwin" | "linux"; root: string; channel: Channel; owner: string;
  directory: string; label: string; node: string; application: string; args: string[]; environment: Record<string, string> };
const configPath = (root: string): string => join(root, "startup.json");
const xml = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
// systemd specifiers and environment expansion must remain literal, including in paths.
const unitValue = (s: string): string => '"' + s.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%") + '"';
const unitArg = (s: string): string => unitValue(s.replaceAll("$", "$$"));
function definition(config: Startup, legacy = false): string {
  const argv = ["/usr/bin/env", "-i", ...Object.entries(config.environment).map(([key, value]) => `${key}=${value}`),
    config.node, join(config.application, "server/dist/cli.js"), "run", ...config.args];
  if (config.platform === "linux") {
    // WorkingDirectory is a raw path, not a quoted command argument. The trailing
    // slash preserves literal trailing whitespace/backslashes in the INI value.
    const workingDirectory = homedir().replaceAll("%", "%%") + "/";
    if (!legacy) argv.push("--systemd");
    const policy = legacy ? "Restart=no\nKillMode=process\nTimeoutStopSec=infinity"
      : "Restart=on-failure\nRestartSec=5s\nKillMode=mixed\nTimeoutStopSec=30s";
    return `[Unit]\nDescription=pi-console ${config.channel} (${config.root.replaceAll("%", "%%")})\n\n[Service]\nType=exec\nExecStart=${argv.map(unitArg).join(" ")}\nWorkingDirectory=${workingDirectory}\n${policy}\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${xml(config.label)}</string>\n<key>ProgramArguments</key><array>${argv.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>\n<key>WorkingDirectory</key><string>${xml(homedir())}</string>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><false/>\n<key>StandardOutPath</key><string>${xml(join(config.root, "service.log"))}</string>\n<key>StandardErrorPath</key><string>${xml(join(config.root, "service.log"))}</string>\n</dict></plist>\n`;
}
const definitionPath = (config: Startup): string => join(config.directory, config.label + (config.platform === "darwin" ? ".plist" : ".service"));
const domain = (): string => `gui/${process.getuid!()}`;
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

async function systemdEnvironment(): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  // Supervised servers use env -i; older registrations may have no bus context.
  // Discover it only for this command, without changing the saved environment.
  if (!env.XDG_RUNTIME_DIR && !env.DBUS_SESSION_BUS_ADDRESS) {
    const uid = process.getuid!();
    const runtimeDirectory = `/run/user/${uid}`;
    try {
      const directory = await lstat(runtimeDirectory);
      const socket = await lstat(join(runtimeDirectory, "systemd/private"));
      if (!directory.isDirectory() || directory.uid !== uid || !socket.isSocket() || socket.uid !== uid) {
        throw new Error("Runtime directory and systemd socket must belong to the current user");
      }
    } catch (cause) {
      throw new Error(`User-systemd manager unavailable: cannot discover its runtime directory/socket at ${runtimeDirectory}. Set XDG_RUNTIME_DIR or DBUS_SESSION_BUS_ADDRESS if the manager uses another location.`, { cause });
    }
    env.XDG_RUNTIME_DIR = runtimeDirectory;
    delete env.DBUS_SESSION_BUS_ADDRESS; // Treat an empty address as unset.
  }
  return env;
}
async function systemctl(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return exec("systemctl", ["--user", ...args], { env: await systemdEnvironment() });
}

// Management holds the profile lock. Publish complete files only; a temporary
// file left by interruption is never a registration or a startup definition.
async function publish(path: string, text: string, replace = false): Promise<void> {
  const temporary = join(dirname(path), `.pi-console-startup-${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    try { await lstat(path); }
    catch (error) {
      if (!missing(error)) throw error;
      await rename(temporary, path);
      await syncDirectory(dirname(path));
      return;
    }
    if (replace) {
      await rename(temporary, path);
      await syncDirectory(dirname(path));
      return;
    }
    throw new Error(`Startup path already exists; refusing to replace: ${path}`);
  } finally {
    try { await unlink(temporary); } catch (error) { if (!missing(error)) throw error; }
  }
}

/** Serializes management until close/process death, independently of service ownership. */
export async function managementLock(root: string): Promise<() => Promise<void>> {
  await privateDirectory(root);
  // Keep the old path: old managers refuse this file, and new managers refuse
  // old directory locks. Never bypass a possibly live manager during upgrade.
  const path = join(root, "management.lock");
  try { await (await open(path, "wx", 0o600)).close(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = await lstat(path);
  if (stat.isDirectory()) throw new Error(`Legacy management lock: ${path}. Stop using older management commands and confirm none is running, then remove only this empty directory with rmdir and retry. No lock was removed.`);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077) {
    throw new Error(`Management lock must be a private same-user regular file (0600): ${path}`);
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=0");
    for (let attempt = 0; ; attempt++) {
      try { db.exec("BEGIN EXCLUSIVE"); break; }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error; // SQLITE_BUSY only.
        if (attempt >= 600) throw new Error(`Another management command holds ${path}. Wait for it to finish; do not remove the lock file.`);
        await new Promise((done) => setTimeout(done, 100));
      }
    }
  } catch (error) { db.close(); throw error; }
  return async () => { db.close(); }; // Keep the file: unlinking it would split the lock domain.
}

export class ServiceSupervisor {
  private launchdRuns: number | undefined;
  private constructor(readonly config: Startup) {}
  static async load(root: string, channel: Channel, appRoot: string, directory?: string): Promise<ServiceSupervisor | undefined> {
    let value: unknown;
    try { value = await privateJson(configPath(root), 64 * 1024); }
    catch (error) { if (missing(error)) return; throw error; }
    if (!object(value) || value.version !== 1 || value.root !== root || value.channel !== channel
      || !["darwin", "linux"].includes(String(value.platform)) || typeof value.owner !== "string"
      || typeof value.directory !== "string" || typeof value.label !== "string" || typeof value.node !== "string"
      || typeof value.application !== "string" || !Array.isArray(value.args) || !value.args.every((arg) => typeof arg === "string")
      || !object(value.environment) || !Object.values(value.environment).every((v) => typeof v === "string")) throw new Error("Invalid startup registration; leaving it untouched");
    const { owner, application, versions } = await serviceInstallation(appRoot, channel);
    // Older dev registrations recorded the checkout as owner, but already launch this installation's current link.
    const legacyDev = channel === "dev" && versions && value.owner.startsWith("dev:/");
    if (value.application !== application || (value.owner !== owner && !legacyDev)) {
      throw new Error(`Startup is registered for ${value.application}; refusing management from ${application}`);
    }
    if (value.platform !== process.platform || directory && resolve(directory) !== value.directory) throw new Error("Startup registration platform/directory differs; refusing management");
    const supervisor = new ServiceSupervisor(value as Startup);
    await supervisor.assertDefinition(true);
    return supervisor;
  }
  static async create(options: { root: string; channel: Channel; appRoot: string; binary: string; directory?: string; path?: string; extraArgs: string[] }): Promise<ServiceSupervisor> {
    if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Startup supports macOS launchd and Linux user-systemd only");
    const { owner, application } = await serviceInstallation(options.appRoot, options.channel);
    const directory = resolve(options.directory ?? (process.platform === "darwin" ? join(homedir(), "Library/LaunchAgents") : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd/user")));
    for (const value of [options.root, directory, application, options.binary, ...options.extraArgs]) {
      if (/[\0\r\n]/.test(value)) throw new Error("Supervisor paths/options must not contain NUL/newline characters");
    }
    const label = `dev.pi-console.${options.channel}.${createHash("sha256").update(options.root).digest("hex").slice(0, 16)}`;
    const environment: Record<string, string> = { HOME: homedir(), PATH: options.path ?? process.env.PATH ?? "/usr/bin:/bin", PI_BINARY: await realpath(options.binary) };
    for (const key of ["USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "PI_CODING_AGENT_DIR"]) if (process.env[key]) environment[key] = process.env[key]!;
    for (const key of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "ALERTER",
      "PI_CONSOLE_DEBUG", "PI_NOTIFICATION_ICON", "PI_NOTIFICATION_SOUND", "PI_NOTIFICATION_TIMEOUT", "PI_COMPLETION_SOUND",
      "PI_COMPLETION_NOTIFICATION_TIMEOUT", "PI_PERMISSION_SOUND", "PI_PERMISSION_NOTIFICATION_TIMEOUT", "PI_ERROR_SOUND"]) {
      if (process.env[key] !== undefined) environment[key] = process.env[key]!;
    }
    if (Object.values(environment).some((v) => /[\0\r\n]/.test(v))) throw new Error("Service environment must not contain NUL/newline characters");
    const supervisor = new ServiceSupervisor({ version: 1, platform: process.platform, root: options.root, channel: options.channel,
      owner, directory, label, node: "node", application,
      args: ["--channel", options.channel, "--root", options.root, ...options.extraArgs], environment });
    await supervisor.validateRuntime();
    await mkdir(directory, { recursive: true });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o022) throw new Error("Supervisor directory must be owned by this user and not writable by others");
    // Refuse unrelated definitions before recording intent. Registration must be
    // durable first, so every published definition has an owned recovery record.
    try { await lstat(definitionPath(supervisor.config)); throw new Error("Supervisor definition already exists; refusing adoption"); }
    catch (error) { if (!missing(error)) throw error; }
    await publish(configPath(options.root), JSON.stringify(supervisor.config) + "\n");
    await supervisor.ensureDefinition();
    return supervisor;
  }
  private async ensureDefinition(): Promise<void> {
    const present = await this.assertDefinition(true);
    if (!present || await readFile(definitionPath(this.config), "utf8") !== definition(this.config)) {
      await publish(definitionPath(this.config), definition(this.config), present);
    }
  }
  private async assertDefinition(allowMissing = false): Promise<boolean> {
    const path = definitionPath(this.config);
    let file;
    try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (allowMissing && missing(error)) return false; throw error; }
    try {
      const stat = await file.stat();
      const text = await file.readFile("utf8");
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o022
        || text !== definition(this.config) && !(this.config.platform === "linux" && text === definition(this.config, true))) {
        throw new Error(`Supervisor definition was changed or is unowned; refusing: ${path}`);
      }
    } finally { await file.close(); }
    return true;
  }
  private async canonicalDefinition(path = definitionPath(this.config)): Promise<string> {
    try { return await realpath(path); }
    catch (error) {
      if (!missing(error)) throw error;
      // A completed disable or interrupted setup can leave only registration.
      return join(await realpath(dirname(path)), basename(path));
    }
  }
  /** Use the saved PATH/environment, not the managing shell or a resolved Cellar path. */
  async validateRuntime(): Promise<void> {
    const launcher = this.config.channel === "dev" ? "pi-console-dev" : "pi-console";
    try {
      const { stdout } = await exec("/usr/bin/env", ["-i", ...Object.entries(this.config.environment).map(([key, value]) => `${key}=${value}`),
        this.config.node, "--version"], { cwd: homedir() });
      const version = /^v(\d+)\.(\d+)\./.exec(stdout.trim());
      if (!version || Number(version[1]) < 22 || Number(version[1]) === 22 && Number(version[2]) < 19) {
        throw new Error(`Node >=22.19.0 required; found ${stdout.trim() || "no version"}`);
      }
    } catch (cause) {
      throw new Error(`Startup Node (${this.config.node}) is unavailable or unsupported with the saved PATH (${this.config.environment.PATH}). ${(cause as Error).message}\nRestore Node or explicitly recreate startup registration with ${launcher} server disable followed by server enable (use the same --root ${shellQuote(this.config.root)}). Saved history is preserved; disable refuses active work unless explicitly forced.`, { cause });
    }
  }
  private async launchdStatus(): Promise<string | undefined> {
    let stdout: string;
    try { ({ stdout } = await exec("launchctl", ["print", `${domain()}/${this.config.label}`])); }
    catch (error) {
      if (/Could not find service|service not found/i.test(String((error as { stderr?: string }).stderr))) return;
      throw error;
    }
    const loadedPath = stdout.split("\n").map((line) => line.trim()).find((line) => line.startsWith("path = "))?.slice(7);
    if (!loadedPath || await this.canonicalDefinition(loadedPath) !== await this.canonicalDefinition()) throw new Error("Loaded launchd label belongs to another definition; refusing management");
    return stdout;
  }
  async loaded(): Promise<boolean> {
    const { config } = this;
    if (config.platform === "darwin") return await this.launchdStatus() !== undefined;
    const { stdout } = await systemctl(["show", `${config.label}.service`, "--property=FragmentPath", "--value"]);
    if (!stdout.trim()) return false;
    if (await this.canonicalDefinition(stdout.trim()) !== await this.canonicalDefinition()) throw new Error("Loaded systemd unit belongs to another definition; refusing management");
    return true;
  }
  /** Only the new systemd main process may treat its predecessor's cgroup as cleaned. */
  async systemdStartupUnit(): Promise<string> {
    if (this.config.platform !== "linux" || !await this.loaded()) throw new Error("Systemd startup requires the registered Linux service");
    const unit = `${this.config.label}.service`;
    const { stdout } = await systemctl(["show", unit, "--property=MainPID,KillMode,SendSIGKILL"]);
    const fields = new Map(stdout.trim().split("\n").map(line => line.split("=", 2) as [string, string]));
    if (Number(fields.get("MainPID")) !== process.pid || fields.get("KillMode") !== "mixed" || fields.get("SendSIGKILL") !== "yes") {
      throw new Error("Automatic recovery requires systemd-owned startup and cgroup cleanup");
    }
    return unit;
  }
  /** A restart coordinator must outlive cleanup of the service it is replacing. */
  async startRestartWorker(worker: string, appRoot: string): Promise<void> {
    const { config } = this;
    await exec("systemd-run", ["--user", "--collect", "--quiet", "--service-type=exec",
      "--property=UMask=0077", `--property=WorkingDirectory=${appRoot}`,
      `--property=StandardOutput=append:${join(config.root, "service.log")}`, "--property=StandardError=inherit",
      "--", "/usr/bin/env", "-i", ...Object.entries(config.environment).map(([key, value]) => `${key}=${value}`),
      config.node, worker, config.root, config.channel, appRoot], { env: await systemdEnvironment() });
  }
  private async running(): Promise<boolean> {
    if (!await this.loaded()) return false;
    const { stdout } = this.config.platform === "darwin"
      ? await exec("launchctl", ["print", `${domain()}/${this.config.label}`])
      : await systemctl(["show", `${this.config.label}.service`, "--property=ActiveState", "--value"]);
    return this.config.platform === "darwin" ? /^\s*pid = \d+/m.test(stdout) : !["inactive", "failed"].includes(stdout.trim());
  }
  logLocation(): string {
    return this.config.platform === "linux"
      ? `journalctl --user -u ${shellQuote(this.config.label + ".service")} -b -n 60 --no-pager`
      : join(this.config.root, "service.log");
  }
  /** Supervisor start can succeed before application initialization fails. */
  async startupFailure(): Promise<string | undefined> {
    if (this.config.platform === "darwin") {
      // A kickstart can return before launchd schedules the new process. Do not
      // mistake the previous invocation's exit status for this launch failing.
      if (this.launchdRuns === undefined) return;
      const status = await this.launchdStatus();
      if (!status || /^\s*pid = \d+/m.test(status)) return;
      const runs = /^\s*runs = (\d+)/m.exec(status);
      const state = /^\s*state = (.+)$/m.exec(status)?.[1];
      const exit = /^\s*last exit code = (-?\d+)/m.exec(status);
      const signal = /^\s*last terminating signal = (.+)$/m.exec(status);
      if (!runs || Number(runs[1]) <= this.launchdRuns || !["not running", "exited"].includes(state ?? "") || !exit && !signal) return;
      return `Service exited during startup (launchd ${exit ? `exit status ${exit[1]}` : `signal ${signal![1]}`}).`;
    }
    const unit = `${this.config.label}.service`;
    const { stdout } = await systemctl(["show", unit, "--property=ActiveState,Result,ExecMainStatus,InvocationID"]);
    const fields = new Map(stdout.trim().split("\n").map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    if (!["failed", "inactive"].includes(fields.get("ActiveState") ?? "")) return;
    let details = "";
    const invocation = fields.get("InvocationID");
    if (invocation && /^[a-f0-9]{32}$/i.test(invocation)) {
      try {
        details = (await exec("journalctl", ["--user", "-u", unit, `_SYSTEMD_INVOCATION_ID=${invocation}`,
          "-n", "40", "--no-pager", "--output=cat"], { maxBuffer: 64 * 1024 })).stdout.trim().slice(-16 * 1024);
      } catch (error) { details = `Journal excerpt unavailable: ${(error as Error).message}`; }
    }
    return `Service exited during startup (systemd ${fields.get("ActiveState")}, result ${fields.get("Result")}, exit status ${fields.get("ExecMainStatus")}).`
      + (details ? `\n${details}` : "") + `\nInspect: ${this.logLocation()}`;
  }
  async assertStopped(): Promise<void> {
    if (await this.running()) throw new Error("Supervisor startup/shutdown is in progress without a reachable service; wait and retry explicitly. No service was interrupted.");
  }
  async waitStopped(): Promise<void> {
    for (let attempt = 0; attempt < 600; attempt++) {
      if (!await this.running()) return;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error("Supervisor still tracks the departing service process; refusing teardown/replacement");
  }
  /** Change listener arguments only after guarded shutdown, preserving the captured environment. */
  async configurePort(port?: number): Promise<void> {
    const args = this.config.args.filter((arg, index, all) => arg !== "--tls-config" && all[index - 1] !== "--tls-config"
      && (port === undefined || arg !== "--port" && all[index - 1] !== "--port"));
    if (port !== undefined) args.push("--port", String(port));
    if (JSON.stringify(args) === JSON.stringify(this.config.args)) return;
    const enabled = (await this.status()).enabled;
    await this.disable();
    this.config.args = args;
    await publish(configPath(this.config.root), JSON.stringify(this.config) + "\n");
    await this.ensureDefinition();
    if (enabled) await this.enable(false);
  }
  async start(): Promise<void> {
    await this.ensureDefinition();
    const { config } = this;
    if (config.platform === "darwin") {
      const previous = await this.launchdStatus();
      this.launchdRuns = previous ? Number(/^\s*runs = (\d+)/m.exec(previous)?.[1] ?? 0) : 0;
      if (previous === undefined) await exec("launchctl", ["bootstrap", domain(), definitionPath(config)]);
      else await exec("launchctl", ["kickstart", `${domain()}/${config.label}`]); // no -k: never kill a running owner
    } else {
      await this.loaded();
      await systemctl(["link", definitionPath(config)]);
      await systemctl(["daemon-reload"]);
      await systemctl(["start", `${config.label}.service`]);
    }
  }
  async enable(start: boolean): Promise<void> {
    await this.ensureDefinition();
    await this.loaded();
    if (this.config.platform === "linux") {
      await systemctl(["enable", definitionPath(this.config)]);
      await systemctl(["daemon-reload"]);
    }
    // A live detached owner needs only future-login registration. Do not launch
    // a candidate which might outlive it and acquire its released claim later.
    if (start) await this.start();
  }
  /** Call only after guarded IPC shutdown and endpoint closure. Never use supervisor stop as a preflight. */
  async disable(): Promise<void> {
    await this.assertDefinition(true);
    await this.assertStopped();
    const { config } = this;
    if (config.platform === "darwin") {
      if (await this.loaded()) await exec("launchctl", ["bootout", `${domain()}/${config.label}`]);
    } else {
      await this.loaded();
      try { await systemctl(["disable", `${config.label}.service`]); }
      catch (error) {
        if (!/Failed to disable unit: Unit .* does not exist\./.test(String((error as { stderr?: string }).stderr))) throw error;
      }
    }
    if (await this.assertDefinition(true)) {
      await unlink(definitionPath(config));
      await syncDirectory(config.directory);
    }
    if (config.platform === "linux") await systemctl(["daemon-reload"]);
    await unlink(configPath(config.root));
    await syncDirectory(config.root);
  }
  async status(): Promise<Record<string, unknown>> {
    const definitionPresent = await this.assertDefinition(true);
    const loaded = await this.loaded();
    let enabled = definitionPresent && this.config.platform === "darwin" && (loaded || this.config.directory === join(homedir(), "Library/LaunchAgents"));
    if (definitionPresent && this.config.platform === "linux") {
      let output: string;
      try { output = (await systemctl(["is-enabled", `${this.config.label}.service`])).stdout.trim(); }
      catch (error) {
        output = String((error as { stdout?: string }).stdout ?? "").trim();
        if (!["disabled", "linked", "linked-runtime", "static", "indirect", "not-found", "masked", "masked-runtime"].includes(output)) throw error;
      }
      enabled = definitionPresent && ["enabled", "enabled-runtime"].includes(output);
    }
    return { registered: true, enabled, loaded, definitionPresent, supervisor: this.config.platform === "darwin" ? "launchd" : "user-systemd", definition: definitionPath(this.config), application: this.config.application, log: this.logLocation() };
  }
}
