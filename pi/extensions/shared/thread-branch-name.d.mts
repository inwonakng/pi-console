export const UUID: RegExp;
export const OID: RegExp;
export function nameSlug(name: string): string;
export function threadBranchName(name: string, id: string): string;
export function isNamedThreadBranch(ref: unknown): ref is string;
export function isLegacyThreadBranch(ref: unknown): ref is string;
export function isThreadBranchRef(ref: unknown): ref is string;
export function hasBranchTrailer(trailers: string, ref: string): boolean;
