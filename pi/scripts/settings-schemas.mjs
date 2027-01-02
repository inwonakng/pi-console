import { configSchema } from "../extensions/shared/config-schema.mjs";

// The editor and the write path use the same closed set of keys. The hub still
// checks identities, permissions, revisions and network-wide constraints.
// errorMessage replaces the validator's text in diagnostics and when saving.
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
const remote = { type: "string", maxLength: 2048, pattern: "^(?:~?/|(?:ssh|https?|git)://|(?:\\w[\\w.-]*@)?[A-Za-z0-9][\\w.-]*:(?!:|//))",
  description: "Git remote URL or local checkout. Saving resolves a checkout to its origin.",
  errorMessage: "Enter a Git remote URL or a local checkout, e.g. ~/projects/app." };
export const schemas = {
  ubipi: configSchema,
  project: mapping({
    name: { ...text, maxLength: 128, description: "Display name of this project.", errorMessage: "Enter a project name." },
    color: { type: "string", pattern: "^#[0-9a-f]{6}$", description: 'Quoted lowercase hex color, e.g. "#89b4fa".',
      errorMessage: 'Enter a quoted lowercase hex color, e.g. "#89b4fa".' },
    merge: { type: "string", enum: ["ask", "allowed", "allowed-push"], default: "ask", description: "Integration permission for coordinator threads. Defaults to ask.",
      errorMessage: "Enter ask, allowed or allowed-push." },
    review: { type: "string", enum: ["off", "auto", "required"], default: "auto", description: "Independent review in coordinator threads: off (on request), auto (when a change warrants it) or required (every change). Defaults to auto.",
      errorMessage: "Enter off, auto or required." },
    delivery: { type: "string", enum: ["manual", "ask", "auto"], default: "ask",
      description: "Landing published work on the default branch: manual (publish only), ask (you approve the diff and check results) or auto (after its check passes). Defaults to ask.",
      errorMessage: "Enter manual, ask or auto." },
    tools: { type: "array", maxItems: 64, description: "Allowed tool names or +name/-name adjustments. An empty list uses the defaults.",
      errorMessage: "Enter a list of tool names, e.g. [read, bash], or adjust the defaults, e.g. [+workspace]. Use [] for the defaults.",
      items: { type: "string", maxLength: 128, pattern: "^[+-]?[\\w*][\\w.*-]*$", errorMessage: "Enter a tool name, optionally prefixed with + or -." } },
    repos: { type: "array", maxItems: 64, description: "Repositories for this project. Add a remote URL or a local checkout.",
      items: { oneOf: [remote, mapping({
        name: { type: "string", pattern: "^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$", description: "Unique name for choosing this repository." },
        url: remote,
        description: { type: ["string", "null"], maxLength: 512, pattern: "^[^\\x00-\\x1f\\x7f]*$", description: "Which tasks belong here?" },
      }, ["name", "url"])] } },
  }, ["name", "color"]),

  network: { type: "array", minItems: 1, items: mapping({ ...host,
    hub: { type: "boolean", description: "Marks the current hub. Use Set as hub to transfer it." },
  }, ["alias"]) },
  add: mapping({ local, endpoint, port }, ["endpoint"]),
  receive: mapping({ endpoint, port }, ["endpoint"]),
};
