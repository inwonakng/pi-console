import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CompletionItemKind, createConnection, TextDocuments, TextDocumentSyncKind } from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getLanguageService } from "yaml-language-server";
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
  const [, parent, typed] = /^\s*-\s+["']?(~?\/(?:.*\/)?)([^/]*)$/.exec(line) ?? [];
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
connection.onCompletion(async ({ textDocument, position }) => {
  const document = documents.get(textDocument.uri);
  const directories = document.languageId === "project" && await completeDirectory(document, position);
  if (directories) return directories;
  const result = await yaml.doComplete(document, position, false);
  // Property snippets have relative indentation. Send literal key edits so
  // snippet expansion and autoindent cannot each add the surrounding indent.
  for (const item of result.items) {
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
  if (documents.get(uri)?.version === version) connection.sendDiagnostics({ uri, version, diagnostics });
});
documents.listen(connection);
connection.listen();
