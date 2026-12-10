#!/usr/bin/env node
// Resurrect saves process argv, which cannot describe a frontend's current view.
// Replace only registered, live pi-console panes with explicit launcher commands.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [action, socket, argument, extra] = process.argv.slice(2);
const hookOption = "@resurrect-hook-post-save-layout";
const installedOption = "@pi_console_resurrect_save_hook";
const fallbackOption = "@pi_console_resurrect_save_fallback";
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
function tmux(args) {
    const result = spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || "tmux command failed");
    return result.stdout.trimEnd();
}
function option(name) {
    return tmux(["show-options", "-gqv", name]);
}
function install(root, program) {
    if (!program || !path.isAbsolute(program)) throw new Error("Expected an absolute Neovim path");
    const current = option(hookOption);
    if (current !== option(installedOption)) {
        tmux(["set-option", "-g", fallbackOption, current]);
    }
    const helper = path.join(root, "tmux", "scripts", "resurrect.mjs");
    // Resurrect appends the layout path as the last argument.
    const command = `node ${quote(helper)} --save ${quote(socket)} ${quote(program)}`;
    tmux(["set-option", "-g", hookOption, command]);
    tmux(["set-option", "-g", installedOption, command]);
    const processes = option("@resurrect-processes");
    // Keep an explicit process-restore opt-out. Never enable unrelated programs.
    if (processes !== "false" && processes !== ":all:" && !processes.includes('"~pi-console"')) {
        tmux(["set-option", "-g", "@resurrect-processes", `${processes} "~pi-console"`.trim()]);
    }
}
function save(file, program) {
    const fallback = option(fallbackOption);
    if (fallback) {
        // Match resurrect's hook semantics: append the layout path once, without
        // interpreting it as shell source. Run the user's filter before ours.
        const result = spawnSync("bash", ["-c", `${fallback} "$@"`, "pi-console-resurrect", file], { stdio: "inherit" });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error("Existing resurrect save hook failed");
    }
    const helper = fileURLToPath(new URL("./registry.lua", import.meta.url));
    const result = spawnSync(program, ["--headless", "-u", "NONE", "-i", "NONE", "-l", helper, "restore", socket], { encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || "Registry lookup failed");
    const panes = new Map();
    for (const [session, window, pane, argv] of JSON.parse(result.stdout)) {
        if (!Array.isArray(argv) || !argv.length || argv.some((arg) => typeof arg !== "string" || /[\r\n\t\0]/.test(arg))) continue;
        // Resurrect types this into a shell; replace it so quitting closes the pane.
        panes.set(JSON.stringify([session, window, pane]), `exec ${["bash", ...argv].map(quote).join(" ")}`);
    }
    const contents = readFileSync(file, "utf8");
    let changed = false;
    const updated = contents.split("\n").map((line) => {
        const fields = line.split("\t");
        if (fields[0] !== "pane") return line;
        const command = panes.get(JSON.stringify([fields[1], fields[2], fields[5]]));
        if (!command) return line;
        fields[9] = "pi-console";
        fields[10] = `:${command}`;
        changed = true;
        return fields.join("\t");
    }).join("\n");
    if (!changed) return;
    const temporary = `${file}.pi-console-${process.pid}`;
    try {
        writeFileSync(temporary, updated, { mode: statSync(file).mode & 0o777 });
        renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
}
try {
    if (!socket || !argument || !["--install", "--save"].includes(action)) {
        throw new Error("Usage: resurrect.mjs --install SOCKET APP_ROOT NVIM | --save SOCKET NVIM LAYOUT_FILE");
    }
    if (action === "--install") {
        tmux(["wait-for", "-L", "pi-console-resurrect-install"]);
        try { install(argument, extra); }
        finally { tmux(["wait-for", "-U", "pi-console-resurrect-install"]); }
    } else {
        // An installed hook may still use the old signature until setup is reapplied.
        save(extra ?? argument, extra ? argument : "nvim");
    }
} catch (error) {
    console.error(`pi-console resurrect: ${error.message}`);
    process.exitCode = 1;
}
