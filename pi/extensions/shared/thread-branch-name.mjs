const HEADS = "refs/heads/";
const LEGACY = /^refs\/heads\/ubipi\/[a-z0-9]+(?:-[a-z0-9]+)*\/(?:[a-z0-9]+-)+[a-z0-9]{8}$/;
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function nameSlug(name) {
  return name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "");
}

export function threadBranchName(name, id) {
  if (!UUID.test(id)) throw new Error("A thread branch needs a lowercase UUID.");
  return `${nameSlug(name) || "thread"}-${id.slice(-8)}`;
}

export function isNamedThreadBranch(ref) {
  return typeof ref === "string" && ref.length <= HEADS.length + 49 && /^refs\/heads\/(?:[a-z0-9]+-)+[0-9a-f]{8}$/.test(ref);
}

/** Branches published before names lost their `ubipi/<project>/` prefix. */
export function isLegacyThreadBranch(ref) {
  return typeof ref === "string" && ref.length <= 256 && LEGACY.test(ref);
}

/** Shape is enough to request a checkout, never to authorize deletion. */
export function isThreadBranchRef(ref) {
  return isNamedThreadBranch(ref) || isLegacyThreadBranch(ref);
}

/** The branch named in one of our published commits, read with Git's trailer parser. */
export function hasBranchTrailer(trailers, ref) {
  const named = trailers.split("\n").filter(line => /^Ubipi-Branch:/i.test(line));
  return named.length === 1 && named[0] === `Ubipi-Branch: ${ref}`;
}
