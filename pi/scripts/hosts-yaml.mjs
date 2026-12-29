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

try {
  const source = readFileSync(0, "utf8");
  if (process.argv[2] === "decode") {
    const document = parseDocument(source);
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) throw problem;
    process.stdout.write(JSON.stringify(endpoints(document.toJS())));
  } else if (process.argv[2] === "encode") {
    process.stdout.write(stringify(endpoints(JSON.parse(source))));
  } else if (process.argv[2] === "peer-endpoint") {
    process.stdout.write(peerEndpoint(source));
  } else throw new Error("Expected encode, decode or peer-endpoint");
} catch (error) {
  console.error("Invalid hosts YAML: " + error.message);
  process.exitCode = 1;
}
