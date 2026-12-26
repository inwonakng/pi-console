import { isCollection, isMap, isScalar, parseDocument, YAMLMap, YAMLSeq } from "yaml";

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

/** Add values at paths that are missing, keeping everything else in a hand-edited file. A comment follows a short value and
 * stands above any other. */
export function completeYaml(source, additions) {
	const document = load(source);
	for (const { path, value, comment } of additions) {
		if (document.hasIn(path)) continue;
		let parent = document.contents;
		for (const [index, key] of path.slice(0, -1).entries()) {
			let next = parent.get(key, true);
			if (!isCollection(next)) {
				if (next && next.value !== null) throw new Error(`"${key}" must be written out, not an alias`);
				const comment = next?.comment;
				next = typeof path[index + 1] === "number" ? new YAMLSeq() : new YAMLMap();
				next.commentBefore = comment;
				parent.set(key, next);
			}
			parent = next;
		}
		const key = path.at(-1), node = document.createNode(value);
		if (!isMap(parent)) { parent.set(key, node); continue; }
		const pair = document.createPair(key, node);
		parent.items.push(pair);
		if (!comment) continue;
		if (isScalar(node) && !String(value).includes("\n")) node.comment = ` ${comment}`;
		else pair.key.commentBefore = comment.replace(/^/gm, " ");
	}
	return document.toString({ lineWidth: 0 });
}
