import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
    const start = "-- >>> pi-console >>>";
    const end = "-- <<< pi-console <<<";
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
    const updated = (rest ? rest + "\n\n" : "") + `${start}\ndofile(${JSON.stringify(script)})\n${end}\n`;
    if (updated === original) {
        console.log(`Pi Console bindings already configured in ${config}.`);
        return;
    }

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
        if (exists) {
            const backup = `${target}.pi-console.bak.${suffix}`;
            fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
            console.log(`Backed up Rex configuration to ${backup}.`);
        }
        fs.renameSync(temporary, target);
    } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
        if (checkLink) fs.unlinkSync(checkLink);
    }
    console.log(`Saved Pi Console bindings in ${config}.`);
}

try {
    setup(process.argv[2], process.argv[3]);
} catch (err) {
    console.error(`Pi Console Rex setup: ${err.message}`);
    process.exitCode = 1;
}
