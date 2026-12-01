// The directory form's connector binding: which connectors reach the
// directory, in failover order. Pure, for the tests.

/**
 * The saved binding, minus connectors that can no longer be picked (deleted
 * or revoked). `missing` counts those, so the form can say the binding
 * changed and ask for a save, instead of silently keeping a dangling id.
 */
export function resolveConnectorBinding(savedIds: string[], pickable: { id: string }[]): { ids: string[]; missing: number } {
  const have = new Set(pickable.map((c) => c.id));
  const ids = savedIds.filter((id) => have.has(id));
  return { ids, missing: savedIds.length - ids.length };
}

/** Moves one id up (-1) or down (+1) in the failover order. */
export function moveConnector(ids: string[], id: string, delta: -1 | 1): string[] {
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return ids;
  const out = [...ids];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** Adds the members of a connector group after the ones already chosen, keeping order and skipping repeats. */
export function addConnectors(ids: string[], more: string[]): string[] {
  const out = [...ids];
  for (const id of more) if (!out.includes(id)) out.push(id);
  return out;
}
