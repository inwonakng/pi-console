import { readFileSync } from "node:fs";
import { parseDocument, stringify } from "yaml";
import { peerEndpoint } from "../extensions/shared/read-host-registry.mjs";

function endpoints(hosts) {
  if (!Array.isArray(hosts)) throw new Error("Expected a list of hosts");
  const seen = new Set();
  for (const host of hosts) {
    if (host?.remote === undefined) continue;
    const origin = peerEndpoint(host.remote);
    if (seen.has(origin)) throw new Error("Duplicate configured remote endpoint");
    seen.add(origin);
  }
  return hosts;
}

const hostsConfig = process.argv[3] === "hosts";

try {
  const source = readFileSync(0, "utf8");
  if (process.argv[2] === "decode") {
    const document = parseDocument(source);
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) throw problem;
    const value = document.toJS();
    process.stdout.write(JSON.stringify(hostsConfig ? endpoints(value) : value));
  } else if (process.argv[2] === "encode") {
    const value = JSON.parse(source);
    process.stdout.write(stringify(hostsConfig ? endpoints(value) : value));
  } else if (process.argv[2] === "peer-endpoint") {
    process.stdout.write(peerEndpoint(source));
  } else throw new Error("Expected encode, decode or peer-endpoint");
} catch (error) {
  console.error((hostsConfig ? "Invalid hosts YAML: " : "Invalid YAML: ") + error.message);
  process.exitCode = 1;
}
