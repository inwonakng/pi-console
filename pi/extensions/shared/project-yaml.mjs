import { parseDocument } from "yaml";

// Report where a problem is without quoting the file, which may hold a credential.
function load(source) {
	const document = parseDocument(source);
	const problem = document.errors[0] ?? document.warnings[0];
	if (problem) throw new Error(`${problem.code} at line ${problem.linePos?.[0].line ?? "unknown"}`);
	return document;
}

export function parseYaml(source) {
	const document = load(source);
	try { return document.toJS(); }
	catch { throw new Error("unresolved or excessive aliases"); }
}

/** Set top-level keys, keeping comments and formatting elsewhere in a hand-edited file. */
export function updateYaml(source, changes) {
	const document = load(source);
	for (const [key, value] of Object.entries(changes)) {
		if (value === undefined) document.delete(key);
		else document.set(key, document.createNode(value));
	}
	return document.toString({ lineWidth: 0 });
}
