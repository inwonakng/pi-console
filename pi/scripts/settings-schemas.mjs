import { configSchema } from "../extensions/shared/config-schema.mjs";

// The editor and the write path use the same closed set of keys. The hub still
// checks identities, permissions, revisions and network-wide constraints.
const mapping = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const text = { type: "string", pattern: "\\S" };
const endpoint = { type: "string", pattern: "^(?:https?://)?(?:[^:/?#@\\[\\]\\\\%\\s]+|\\[[0-9a-fA-F:.]+\\]|[0-9a-fA-F]*:[0-9a-fA-F:]*:[0-9a-fA-F:.]*)/?$", description: "Hostname or IP address. Connections use HTTPS." };
const port = { type: "integer", minimum: 1, maximum: 65535, default: 8443, description: "HTTPS port. Defaults to 8443." };
const host = {
  alias: { ...text, maxLength: 200, description: "Unique name shown in host pickers." },
  endpoint, port,
  enabled: { type: "boolean", default: true, description: "Connect to this host. Defaults to true." },
  replicate: { type: "boolean", default: true, description: "Keep a local replica of the hub's project data. Defaults to true." },
};
const local = { ...mapping({ endpoint, port }, ["endpoint"]), description: "This machine's reachable endpoint." };
export const schemas = {
  ubipi: configSchema,
  project: mapping({
    name: { ...text, maxLength: 128, description: "Display name of this project." },
    color: { type: "string", pattern: "^#[0-9a-f]{6}$", description: 'Quoted lowercase hex color, e.g. "#89b4fa".' },
    merge: { type: "string", enum: ["ask", "allowed", "allowed-push"], default: "ask", description: "Integration permission for coordinator threads. Defaults to ask." },
    tools: { type: "array", maxItems: 64, items: { type: "string", maxLength: 128, pattern: "^[+-]?[\\w*][\\w.*-]*$" },
      description: "Allowed tool names or +name/-name adjustments. An empty list uses the defaults." },
    repos: { type: "array", maxItems: 64, uniqueItems: true, description: "Git repositories for private project checkouts.",
      items: mapping({ remote: { ...text, maxLength: 2048, description: "Git remote URL without credentials." } }, ["remote"]) },
  }, ["name", "color"]),

  network: { type: "array", minItems: 1, items: mapping({ ...host,
    hub: { type: "boolean", description: "Marks the current hub. Use Set as hub to transfer it." },
  }, ["alias"]) },
  add: mapping({ local, endpoint, port }, ["endpoint"]),
  receive: mapping({ endpoint, port }, ["endpoint"]),
};
