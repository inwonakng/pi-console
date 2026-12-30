import { readFileSync } from "node:fs";
import { parseDocument, stringify } from "yaml";

try {
  const source = readFileSync(0, "utf8");
  if (process.argv[2] === "decode" || process.argv[2] === "settings") {
    const document = parseDocument(source);
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) throw problem;
    const value = document.toJS();
    if (process.argv[2] === "settings") {
      const { schemas } = await import("./settings-schemas.mjs");
      const { default: Ajv } = await import("ajv");
      const validate = new Ajv().compile(schemas[process.argv[3]]);
      if (!validate(value)) {
        const { instancePath, message, params } = validate.errors[0];
        throw new Error([instancePath, message, params.additionalProperty].filter(Boolean).join(" "));
      }
    }
    process.stdout.write(JSON.stringify(value));
  } else if (process.argv[2] === "encode") {
    const value = JSON.parse(source);
    process.stdout.write(stringify(value));
  } else throw new Error("Expected encode or decode");
} catch (error) {
  console.error("Invalid YAML: " + error.message);
  process.exitCode = 1;
}
