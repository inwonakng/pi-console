import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CompletionItemKind, createConnection, TextDocuments, TextDocumentSyncKind } from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getLanguageService } from "yaml-language-server";
import { isMap, isSeq, parseDocument } from "yaml";
import { schemas } from "./settings-schemas.mjs";

// Only serve bundled schemas. Neither modelines nor $schema can cause a
// network request or read a local file from a settings buffer.
const connection = createConnection();
const documents = new TextDocuments(TextDocument);
let yaml;
connection.onInitialize(({ capabilities }) => {
  yaml = getLanguageService({
    clientCapabilities: capabilities,
    schemaRequestService: async uri => {
      const kind = uri.split("/").pop();
      if (uri !== "ubipi-schema:///" + kind || !Object.hasOwn(schemas, kind)) throw new Error("Only bundled settings schemas are available");
      return JSON.stringify(schemas[kind]);
    },
    workspaceContext: { resolveRelativePath: path => path },
  });
  yaml.configure({
    validate: true, completion: true, hover: true, hoverSchemaSource: false, indentation: "  ", format: true,
  });
  yaml.registerCustomSchemaProvider(async uri => "ubipi-schema:///" + documents.get(uri).languageId);
  return { capabilities: {
    textDocumentSync: TextDocumentSyncKind.Full, hoverProvider: true, documentFormattingProvider: true,
    completionProvider: { triggerCharacters: [" ", ":", "-", "/"] },
  } };
});
connection.onDocumentFormatting(({ textDocument, options }) => yaml.doFormat(documents.get(textDocument.uri), options));

// Subdirectories for a local checkout typed as a list entry, or undefined for other text.
async function completeDirectory(document, position) {
  const line = document.getText({ start: { line: position.line, character: 0 }, end: position });
  const [, parent, typed] = /^\s*(?:-\s+)?(?:url:\s+)?["']?(~?\/(?:.*\/)?)([^/]*)$/.exec(line) ?? [];
  if (!parent) return;
  const path = parent.startsWith("~") ? join(homedir(), parent.slice(1)) : parent;
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  // The path is complete, and Enter must not accept a subdirectory.
  if (entries.some(({ name }) => name === ".git")) return [];
  const items = await Promise.all(entries.map(async entry => {
    if (entry.name.startsWith(".") && !typed.startsWith(".")) return;
    if (!entry.isDirectory() && !(entry.isSymbolicLink() && (await stat(join(path, entry.name)).catch(() => {}))?.isDirectory())) return;
    const newText = entry.name + "/";
    return { label: newText, kind: CompletionItemKind.Folder,
      textEdit: { range: { start: { line: position.line, character: position.character - typed.length }, end: position }, newText } };
  }));
  return items.filter(Boolean);
}
// Follow the actual YAML path so a repeated key (e.g. name) gets its own schema.
function fields(document) {
  const fields = [], diagnostics = [], names = new Set();
  const project = document.languageId === "project";
  const root = parseDocument(document.getText());
  function record(node, path, schema, required) {
    if (!schema || !node?.range) return;
    const start = document.positionAt(node.range[0]);
    const field = { line: start.line, path, required, description: schema.description, default: schema.default, choices: schema.enum };
    // The editor shows a swatch and a color picker on a field with `color`.
    if (project && path[0] === "color") field.color = String(root.get("color") ?? "");
    if (project && path[0] === "repos" && typeof path[1] === "number") {
      const item = root.getIn(path.slice(0, 2), true);
      const url = isMap(item) ? item.get("url") : item?.value;
      if (typeof url === "string") field.url = url;
      if (path[2] === "name" && typeof item?.get?.("name") === "string") {
        const name = item.get("name").toLowerCase();
        if (names.has(name)) diagnostics.push({ range: { start, end: document.positionAt(node.range[1]) }, severity: 1, message: "Repository names must be unique." });
        names.add(name);
      }
    }
    fields.push(field);
  }
  function walk(node, schema, path) {
    if (isSeq(node)) node.items.forEach((item, i) => {
      const child = schema?.items?.oneOf?.find(option => option.type === (isMap(item) ? "object" : "string")) ?? schema?.items;
      if (!isMap(item)) record(item, [...path, i], child);
      walk(item, child, [...path, i]);
    });
    if (isMap(node)) for (const { key, value } of node.items) {
      const name = key?.value;
      if (typeof name !== "string" || !Object.hasOwn(schema?.properties ?? {}, name)) continue;
      const child = schema.properties[name];
      record(key, [...path, name], child, schema.required?.includes(name));
      walk(value, child, [...path, name]);
    }
  }
  walk(root.contents, schemas[document.languageId], []);
  return { fields, diagnostics };
}

connection.onCompletion(async ({ textDocument, position }) => {
  const document = documents.get(textDocument.uri);
  const directories = document.languageId === "project" && await completeDirectory(document, position);
  if (directories) return directories;
  const result = await yaml.doComplete(document, position, false);
  const properties = schemas[document.languageId];
  const required = properties?.type === "array" ? properties.items.required : properties?.required;
  // Property snippets have relative indentation. Send literal key edits so
  // snippet expansion and autoindent cannot each add the surrounding indent.
  for (const item of result.items) {
    if (required?.includes(item.label) || (document.languageId === "project" && item.label === "url")) item.sortText = "0" + item.label;
    const edit = item.textEdit;
    if (!edit || !edit.newText.startsWith(item.label + ":")) continue;
    const indent = " ".repeat(edit.range.start.character);
    const text = edit.newText.replace(/\$\{\d+:([^}]*)\}|\$\{\d+\}|\$\d+/g, "$1").replaceAll("\n", "\n" + indent);
    edit.newText = item.insertText = text;
    item.insertTextFormat = 1;
    item.insertTextMode = 1;
  }
  return result;
});
connection.onHover(({ textDocument, position }) => yaml.doHover(documents.get(textDocument.uri), position));
documents.onDidChangeContent(async ({ document }) => {
  const { uri, version } = document;
  const diagnostics = await yaml.doValidation(document, false);
  if (documents.get(uri)?.version !== version) return;
  const info = fields(document);
  connection.sendNotification("ubipi/fields", { uri, version, fields: info.fields });
  connection.sendDiagnostics({ uri, version, diagnostics: diagnostics.concat(info.diagnostics) });
});
documents.listen(connection);
connection.listen();
