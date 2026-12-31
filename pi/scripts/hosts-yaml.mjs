import { readFileSync } from "node:fs";
import { LineCounter, parseDocument, stringify } from "yaml";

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
      const validate = new Ajv({ verbose: true, keywords: ["errorMessage"] }).compile(schemas[name]);
      if (!validate(value)) {
        const { instancePath, message, params, parentSchema } = validate.errors[0];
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
    }
    process.stdout.write(stringify(value));
  } else if (mode === "repos") {
    // Put URLs in place of list entries and leave the rest of the text alone.
    const { text, urls } = JSON.parse(source);
    const document = parseDocument(text);
    let result = text;
    for (const { index, url } of urls.toSorted((a, b) => b.index - a.index)) {
      const [start, end] = document.getIn(["repos", index], true).range;
      result = result.slice(0, start) + (/^[\w@:/.+~%-]+$/.test(url) ? url : JSON.stringify(url)) + result.slice(end);
    }
    process.stdout.write(result);
  } else throw new Error("Unknown mode");
} catch (error) {
  console.error((error instanceof SettingError ? "" : "Invalid YAML: ") + error.message);
  process.exitCode = 1;
}
