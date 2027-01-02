import { readFileSync } from "node:fs";
import { LineCounter, parseDocument, stringify, isMap, isSeq } from "yaml";
import { repoName } from "../extensions/shared/repo-name.mjs";

class SettingError extends Error {}

try {
  const source = readFileSync(0, "utf8");
  const [, , mode, name] = process.argv;
  if ((mode === "settings" && name === "ubipi") || (mode === "decode" && name === "config")) {
    const { parseExtensionSettings } = await import("../extensions/shared/read-extension-settings.mjs");
    process.stdout.write(JSON.stringify(parseExtensionSettings(source)));
  } else if (mode === "decode" || mode === "settings") {
    const lineCounter = new LineCounter();
    const document = parseDocument(source, { lineCounter });
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) throw problem;
    const value = document.toJS();
    if (mode === "settings") {
      const { schemas } = await import("./settings-schemas.mjs");
      const { default: Ajv } = await import("ajv");
      if (name === "project" && Array.isArray(value?.repos)) {
        for (const repo of value.repos) {
          if (typeof repo?.url === "string" && (repo.name == null || repo.name === "")) repo.name = repoName(repo.url);
        }
      }
      const validate = new Ajv({ verbose: true, keywords: ["errorMessage"] }).compile(schemas[name]);
      if (!validate(value)) {
        const { instancePath, message, params, parentSchema } = validate.errors.find(error =>
          error.keyword !== "type" || error.parentSchema.type !== "string" || typeof error.data !== "object") ?? validate.errors[0];
        const path = instancePath.split("/").slice(1);
        const offset = path.length ? document.getIn(path, true)?.range?.[0] : undefined;
        throw new SettingError((offset === undefined ? "" : `Line ${lineCounter.linePos(offset).line}: `)
          + (params.additionalProperty !== undefined ? `Property ${params.additionalProperty} is not allowed.`
            : params.missingProperty !== undefined ? `Missing property "${params.missingProperty}".`
            : parentSchema.errorMessage ?? `${instancePath} ${message}`));
      }
    }
    process.stdout.write(JSON.stringify(value));
  } else if (mode === "encode") {
    let value = JSON.parse(source);
    if (name === "project") {
      const { schemas } = await import("./settings-schemas.mjs");
      value = Object.fromEntries(Object.keys(schemas.project.properties).map(key => [key, value[key]]));
      // Lua tables have no key order. An older hub still sends URL strings.
      value.repos = value.repos?.map?.(repo => typeof repo === "string" ? repo : { name: repo.name, url: repo.url, description: repo.description });
    }
    process.stdout.write(stringify(value, { lineWidth: 0 }));
  } else if (mode === "field" || mode === "repos") {
    const { text, path, value, urls, append } = JSON.parse(source);
    const document = parseDocument(text);
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) throw problem;
    if (mode === "field") {
      if (append) {
        const repos = document.get("repos", true);
        if (!isSeq(repos) && repos?.value != null) throw new SettingError("Expected a repository list.");
        if (!isSeq(repos)) document.set("repos", document.createNode([]));
        document.get("repos", true).flow = false;
        document.addIn(["repos"], { name: repoName(value.url), url: value.url, description: value.description });
      } else document.setIn(path, value);
    } else {
      for (const { index, url } of urls) {
        const at = ["repos", index];
        const node = document.getIn(at, true);
        if (isMap(node)) {
          if (!node.get("name")) node.set("name", repoName(url));
          node.set("url", url);
          if (node.get("description") == null) node.set("description", "");
        } else {
          const mapping = document.createNode({ name: repoName(url), url, description: "" });
          mapping.comment = node.comment;
          mapping.commentBefore = node.commentBefore;
          document.setIn(at, mapping);
        }
      }
    }
    process.stdout.write(document.toString({ lineWidth: 0 }));
  } else throw new Error("Unknown mode");
} catch (error) {
  console.error((error instanceof SettingError ? "" : "Invalid YAML: ") + error.message);
  process.exitCode = 1;
}
