// Run on the staged runtime under the installer lock, before switching current.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const [installRoot, release] = process.argv.slice(2);
const staged = resolve(import.meta.dirname, "../pi");
const installed = resolve(installRoot, "versions", release, "pi");
const manifest = join(staged, "package.json");
const pkg = JSON.parse(readFileSync(manifest, "utf8"));

// Include supporting files, names and executable bits. A symlink could make
// a supposedly immutable skill depend on files outside its snapshot.
function digest(path) {
  const stat = lstatSync(path);
  const hash = createHash("sha256");
  if (stat.isDirectory()) {
    for (const child of readdirSync(path).sort()) {
      hash.update(JSON.stringify([child, digest(join(path, child))]));
    }
  } else if (stat.isFile()) {
    hash.update(`file:${stat.mode & 0o111}:`).update(readFileSync(path));
  } else {
    throw new Error(`Unsupported bundled skill entry: ${path}`);
  }
  return hash.digest("hex");
}

function directory(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path);
  if (!lstatSync(path).isDirectory()) throw new Error(`Invalid skill directory: ${path}`);
}

const store = resolve(installRoot, "skills");
directory(store);
const skills = join(staged, "skills");
pkg.pi.skills = readdirSync(skills).sort().map(name => {
  const source = join(skills, name);
  if (!lstatSync(source).isDirectory() || !lstatSync(join(source, "SKILL.md")).isFile()) {
    throw new Error(`Invalid bundled skill: ${source}`);
  }
  const hash = digest(source);
  // Keep the skill name as the parent of SKILL.md for Pi's name validation.
  const parent = join(store, hash);
  directory(parent);
  const target = join(parent, name);
  if (lstatSync(target, { throwIfNoEntry: false })) {
    if (digest(target) !== hash) throw new Error(`Modified skill snapshot: ${target}`);
    rmSync(source, { recursive: true });
  } else {
    renameSync(source, target);
  }
  // Keep the package tree fingerprintable, but give Pi the stable path directly.
  symlinkSync(relative(join(installed, "skills"), target), source);
  return relative(installed, target);
});
writeFileSync(manifest, JSON.stringify(pkg, null, 2) + "\n");
