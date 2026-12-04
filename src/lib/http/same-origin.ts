import { bareHost } from "@/lib/auth/session-cookie";

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Whether a state-changing request was made by a page of this same origin.
 *
 * The console's session cookie is SameSite=Lax, and Lax does not stop a POST
 * from a SIBLING host: every tenant console and every proxied vendor app lives
 * under the same registrable domain as the platform console, so for the browser
 * they are "same-site". The routes read their body with req.json(), which parses
 * a text/plain form post just as well, so a hidden form on any of those hosts
 * could otherwise act with an operator's cookie.
 *
 * Browsers send Sec-Fetch-Site on every request; it must say "same-origin".
 * Where it is missing, Origin must name this host. A request with neither is
 * refused: every browser that can hold the operator's cookie sends one of them
 * on a POST, and nothing else calls these routes (they take no bearer token).
 * Safe methods pass: they change nothing, and CORS already keeps a cross-origin
 * page from reading the answer.
 */
export function isSameOriginRequest(req: Request): boolean {
  if (SAFE.has(req.method.toUpperCase())) return true;
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = req.headers.get("origin");
  if (!origin || origin === "null") return false;
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!host) return false;
  try {
    return bareHost(new URL(origin).host) === bareHost(host.split(",")[0].trim());
  } catch {
    return false;
  }
}
