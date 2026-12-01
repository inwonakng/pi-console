export const TITLE_LIMIT = 80;

export function normalizeWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function cleanTitle(text: string): string {
	return normalizeWhitespace(text)
		.replace(/^["'`*_]+|["'`*_]+$/g, "")
		.replace(/^(title|session title)\s*[:\-]\s*/i, "")
		.replace(/[.?!:;,]+$/g, "")
		.slice(0, TITLE_LIMIT)
		.trim();
}

export function validSlug(value: unknown): value is string {
	return typeof value === "string" && value === value.toLowerCase()
		&& /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+){0,3}$/u.test(value);
}
