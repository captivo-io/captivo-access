/** Favourites first; within each half the order stays as it came. */
export function favoritesFirst<T extends { siteId: string }>(rows: readonly T[], favorites: ReadonlySet<string>): T[] {
  return [...rows.filter((r) => favorites.has(r.siteId)), ...rows.filter((r) => !favorites.has(r.siteId))];
}
