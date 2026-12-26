/**
 * The endpoints that are called by programs, not by the console's pages. They
 * authenticate with a secret, a bearer token or a signed token of their own and
 * never read a console cookie, so a request from "elsewhere" is their normal
 * case and they are exempt from the same-origin rule. Everything else that
 * changes something is not: a new route is covered unless it is listed here,
 * and machine-paths.test.ts keeps this list to routes that read no cookie.
 * Edge-safe and pure.
 */
const MACHINE_PREFIXES = [
  "/api/internal/", // data plane and reverse proxy: x-dataplane-secret, tls-check
  "/api/cron/", // scheduler: CRON_SECRET
  "/api/connector/", // connector enrollment: one-time code
  "/api/agent/", // agent API and MCP: API token
  "/api/mobile/", // mobile app: bearer token
  "/api/center/", // Captivo ID service calls: x-captivo-service
];
const MACHINE_PATHS = new Set(["/api/auth/oidc/backchannel"]); // signed logout token
// A page inside a machine prefix: the app sign-in's confirmation, posted by a browser with its cookies.
const PAGE_PATHS = new Set(["/api/mobile/auth/finish"]);

export function needsSameOrigin(pathname: string): boolean {
  return PAGE_PATHS.has(pathname) || !MACHINE_PATHS.has(pathname) && !MACHINE_PREFIXES.some((p) => pathname.startsWith(p));
}
