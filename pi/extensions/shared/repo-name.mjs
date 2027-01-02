// A name is a project-local label, never a path or a remote.
export function repoName(url) {
  const leaf = url.replace(/\/+$/, "").split(/[/:]/).pop().replace(/\.git$/, "");
  return leaf.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 128) || "repo";
}
