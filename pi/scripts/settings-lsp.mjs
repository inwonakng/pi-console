import { createConnection, TextDocuments, TextDocumentSyncKind } from "vscode-languageserver/node";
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
    validate: true, completion: true, hover: true, hoverSchemaSource: false, indentation: "  ",
  });
  yaml.registerCustomSchemaProvider(async uri => "ubipi-schema:///" + documents.get(uri).languageId);
  return { capabilities: {
    textDocumentSync: TextDocumentSyncKind.Full, hoverProvider: true,
    completionProvider: { triggerCharacters: [" ", ":", "-"] },
  } };
});
connection.onCompletion(({ textDocument, position }) => yaml.doComplete(documents.get(textDocument.uri), position, false));
connection.onHover(({ textDocument, position }) => yaml.doHover(documents.get(textDocument.uri), position));
documents.onDidChangeContent(async ({ document }) => {
  const { uri, version } = document;
  const diagnostics = await yaml.doValidation(document, false);
  if (documents.get(uri)?.version === version) connection.sendDiagnostics({ uri, version, diagnostics });
});
documents.listen(connection);
connection.listen();
