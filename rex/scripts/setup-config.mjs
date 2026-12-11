import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// init.lua gets a fixed block that loads this machine's entry file when it exists.
// Only the entry file names the install, so one init.lua can be shared between
// machines (such as from dotfiles), with or without Pi Console installed.
const entry = path.join(os.homedir(), ".local/state/pi-console/rex.lua");
const start = "-- >>> pi-console >>>";
const end = "-- <<< pi-console <<<";
const loader = [
    start,
    "-- Loads this machine's Pi Console, if installed. `pi-console rex setup` writes the file.",
    "do",
    '\tlocal entry = (os.getenv("HOME") or "") .. "/.local/state/pi-console/rex.lua"',
    "\tlocal file = io.open(entry)",
    "\tif file then file:close(); dofile(entry) end",
    "end",
    end,
].join("\n") + "\n";

function validate(rex, temporary) {
    const result = spawnSync(rex, ["--autostart=false", "config", "check", temporary, "--json"], { encoding: "utf8" });
    if (result.error) throw result.error;

    let report;
    try { report = JSON.parse(result.stdout); } catch { /* Report the CLI's error below. */ }
    const diagnostics = report?.diagnostics;
    if (result.status === 0 && report?.exists === true && Array.isArray(diagnostics)
        && !diagnostics.some(d => d.severity === "error")) return;

    const details = (Array.isArray(diagnostics) && diagnostics.map(d => `${d.severity} ${d.source}: ${d.message}`).join("\n"))
        || result.stderr.trim() || (!report && result.stdout.trim()) || "Missing or invalid configuration check report";
    throw new Error(`Rex configuration check failed:\n${details}`);
}

function writeAtomic(file, content, mode) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.pi-console.tmp.${Date.now()}.${process.pid}`;
    try {
        fs.writeFileSync(temporary, content, { flag: "wx", mode });
        fs.renameSync(temporary, file);
    } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
}

function setup(script, rex) {
    if (!script || !path.isAbsolute(script) || /[\u0000-\u001f]/.test(script)) {
        throw new Error("Expected an absolute Rex configuration script path");
    }
    const config = path.resolve(process.env.REX_CONFIG
        || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "rex/init.lua"));
    const exists = fs.lstatSync(config, { throwIfNoEntry: false }) !== undefined;
    // Resolve before replacing the file; a dangling link is an error.
    const target = exists ? fs.realpathSync(config) : config;
    const stat = exists ? fs.statSync(target) : undefined;
    if (stat && !stat.isFile()) throw new Error(`Not a regular configuration file: ${config}`);
    const original = exists ? fs.readFileSync(target, "utf8") : "";
    const kept = [];
    let inBlock = false;
    for (const line of original.split("\n")) {
        if (line.trim() === start) {
            if (inBlock) throw new Error(`Nested pi-console block in ${config}; leaving it unchanged`);
            inBlock = true;
        } else if (line.trim() === end) {
            if (!inBlock) throw new Error(`Unmatched pi-console block in ${config}; leaving it unchanged`);
            inBlock = false;
        } else if (!inBlock) {
            kept.push(line);
        }
    }
    if (inBlock) throw new Error(`Unclosed pi-console block in ${config}; leaving it unchanged`);

    const rest = kept.join("\n").replace(/\n*$/, "");
    const updated = (rest ? rest + "\n\n" : "") + loader;
    const entryContent = `-- Written by \`pi-console rex setup\`; loaded by the pi-console block in ${config}.\n`
        + `dofile(${JSON.stringify(script)})\n`;
    const previousEntry = fs.existsSync(entry) ? fs.readFileSync(entry, "utf8") : undefined;
    if (updated === original && entryContent === previousEntry) {
        console.log(`Pi Console bindings already configured in ${config}.`);
        return;
    }

    // The check below loads the entry through the loader, so put it in place first.
    writeAtomic(entry, entryContent, 0o644);
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const suffix = `${Date.now()}.${process.pid}`;
        const mode = stat ? stat.mode & 0o777 : 0o644;
        const temporary = `${target}.pi-console.tmp.${suffix}`;
        const fd = fs.openSync(temporary, "wx", mode);
        let checkLink;
        try {
            try {
                fs.writeFileSync(fd, updated);
                if (stat) fs.fchmodSync(fd, mode);
            } finally {
                fs.closeSync(fd);
            }
            // Rex resolves Lua modules beside the config path it opens, not the symlink target.
            if (exists && fs.realpathSync(path.dirname(config)) !== path.dirname(target)) {
                const link = `${config}.pi-console.tmp.${suffix}`;
                fs.symlinkSync(temporary, link);
                checkLink = link;
            }
            validate(rex, checkLink || temporary);
            if (updated !== original) fs.renameSync(temporary, target);
        } finally {
            if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
            if (checkLink) fs.unlinkSync(checkLink);
        }
    } catch (err) {
        if (previousEntry === undefined) fs.rmSync(entry, { force: true });
        else writeAtomic(entry, previousEntry, 0o644);
        throw err;
    }
    console.log(`Saved Pi Console bindings in ${config} (install selected in ${entry}).`);
}

try {
    setup(process.argv[2], process.argv[3]);
} catch (err) {
    console.error(`Pi Console Rex setup: ${err.message}`);
    process.exitCode = 1;
}
