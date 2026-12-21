/** Snapshot one interaction, without copying live status or model-visible bodies. */
export function spawnDisplayDetails(action, runs, waitedMs) {
  return {
    action,
    ...(waitedMs === undefined ? {} : { waitedMs }),
    runs: runs.map(({ runId, slug, title, agent, role, outcome, model, permission, integration, error }) => ({
      runId, slug, title, agent, role,
      ...(outcome === undefined ? {} : { outcome }),
      ...(model && { model: { provider: model.provider, id: model.id, confirmed: model.confirmed } }),
      ...(permission && { permission: { tool: permission.tool, kind: permission.kind, decidedBy: permission.decidedBy,
        ...(permission.preview === undefined ? {} : { preview: permission.preview }) } }),
      ...(integration === undefined ? {} : { integration }),
      ...(error === undefined ? {} : { error }),
    })),
  };
}
