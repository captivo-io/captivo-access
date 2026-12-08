/**
 * Is this console request the person doing something? (Edge-safe, pure.)
 *
 * Captivo ID is told when someone works in Access (center-activity.ts), so
 * that one day its session can stay alive while they work here and end when
 * they really stop. A tab left open must not count, so:
 *
 *   - COUNTS: opening a page (a document load or an in-app navigation) and
 *     every request that sends something (any method but GET/HEAD): a save, a
 *     grant, starting a connection.
 *   - DOES NOT COUNT: Next.js prefetching a link nobody clicked, and GET API
 *     reads, which is what the self-refreshing screens (the live sessions
 *     list, the moderation queue) and status polls are made of.
 *
 * An open remote connection counts through a different door: the data plane
 * re-checks it every minute (api/internal/session/resolve).
 *
 * The middleware sets ACTIVITY_HEADER on the request it forwards and removes
 * any copy the browser sent; the server reads it from there.
 */
export const ACTIVITY_HEADER = "x-captivo-activity";

export function isActivityRequest(req: { method: string; headers: { get(name: string): string | null } }): boolean {
  const h = req.headers;
  if (h.get("next-router-prefetch") || h.get("purpose") === "prefetch" || h.get("sec-purpose")?.includes("prefetch")) return false;
  if (req.method !== "GET" && req.method !== "HEAD") return true;
  if (h.get("sec-fetch-dest") === "document") return true;
  return h.get("rsc") === "1";
}
