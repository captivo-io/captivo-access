/**
 * The Content-Security-Policy of every page the console renders (set in
 * middleware.ts, per request). Edge-safe: no Node imports.
 *
 * Scripts: only this origin's files and inline scripts carrying the request's
 * nonce. Next.js reads the nonce from the request's own CSP header and puts it
 * on its hydration scripts; the root layout puts it on the theme script. So an
 * injected inline script or event handler does not run.
 *
 * Styles keep 'unsafe-inline': React style attributes, the chart library and
 * the terminal emulator set inline styles, and a style cannot run code.
 *
 * The rest:
 * - img-src / media-src blob: and data: for uploaded logo previews, QR codes,
 *   the remote-desktop canvas images and recording playback;
 * - frame-src 'self': the live viewer (/live) and the isolated browser
 *   (/kasm-tunnel) are framed from this origin, and the isolated browser from
 *   its own host when it has one; nothing else is;
 * - form-action 'self' https: -- the sign-out form's answer is a redirect to
 *   Captivo ID or the workspace's own identity provider (lib/auth/sign-out.ts),
 *   which browsers check against form-action; any https origin, never http;
 * - frame-ancestors 'none', except the live viewer, which the Sessions page
 *   frames from this origin ('self');
 * - connect-src 'self' covers fetch and the same-host WebSockets
 *   (/guac-view, /web-view).
 */
export type CspOptions = {
  /** May this page be framed by this origin (the live viewer)? Otherwise by nobody. */
  framedBySelf?: boolean;
  /** The isolated browser's own host, where it has one (lib/http/viewer-host.ts). */
  viewer?: string | null;
  /** next dev evaluates code for its overlay and fast refresh. */
  dev?: boolean;
};

export function buildCsp(nonce: string, opts: CspOptions = {}): string {
  const script = ["'self'", `'nonce-${nonce}'`];
  if (opts.dev) script.push("'unsafe-eval'");
  return [
    "default-src 'self'",
    `script-src ${script.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    `frame-src 'self'${opts.viewer ? ` ${opts.viewer}` : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' https:",
    `frame-ancestors ${opts.framedBySelf ? "'self'" : "'none'"}`,
  ].join("; ");
}

/** A fresh nonce for one response: 16 random bytes, base64. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** Paths the live viewer is served under: framed by the console's own Sessions page. */
export function framedBySelf(pathname: string): boolean {
  return pathname === "/live" || pathname.startsWith("/live/");
}

/**
 * Route handlers under /api answer JSON, files and redirects and set their own
 * headers (a logo carries a sandboxing CSP of its own; the one HTML answer, the
 * sign-out failure page, sets its own too). Everything else is a page.
 */
export function isPagePath(pathname: string): boolean {
  return !(pathname === "/api" || pathname.startsWith("/api/") || pathname.startsWith("/_next/"));
}

/** The policy for the sign-out failure page (api/auth/logout): no script at all, its inline styles, its form. */
export const STATIC_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self' https:; base-uri 'none'; frame-ancestors 'none'";
