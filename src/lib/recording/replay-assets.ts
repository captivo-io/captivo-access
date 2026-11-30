// Icon and text fonts in a replayed web recording.
//
// The recording player rebuilds the page on the console's host, while the
// page's fonts live on the app's host. Browsers fetch fonts in CORS mode
// without cookies, so the proxy could not tell who asked, redirected to
// sign-in and sent no CORS header: every icon font came out blank (CyberArk
// PVWA, Proxmox's FontAwesome). Instead of opening the proxy to anonymous font
// requests, the events route points each font URL on the recording's own app
// host at the console's asset route, which checks the viewer and fetches the
// font through the proxy with the viewer's own session.

const FONT_EXT = /\.(?:woff2?|ttf|otf|eot)$/i;

/** Whether u is an absolute https font URL on host (case-insensitive, default port). */
export function isReplayFontUrl(u: string, host: string): boolean {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname.toLowerCase() === host.toLowerCase() &&
    (url.port === "" || url.port === "443") &&
    FONT_EXT.test(url.pathname)
  );
}

/** The console URL that serves a font of recording id. */
export function replayFontHref(id: string, u: string): string {
  return `/api/admin/recordings/${encodeURIComponent(id)}/asset?u=${encodeURIComponent(u)}`;
}

const CSS_URL = /url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g;

/** Rewrites the font URLs on host inside one piece of CSS text. */
export function rewriteCssFonts(css: string, host: string, id: string): string {
  if (!css.includes("url(")) return css;
  return css.replace(CSS_URL, (whole, q: string, u: string) =>
    isReplayFontUrl(u, host) ? `url(${q}${replayFontHref(id, u)}${q})` : whole,
  );
}

/**
 * Rewrites font URLs everywhere CSS can sit in rrweb events: inlined
 * stylesheets (_cssText), <style> text, style attributes, CSSOM rule inserts
 * and declarations. A deep walk over string values covers all of them without
 * knowing each event shape; strings without url( are left untouched.
 */
export function rewriteReplayFonts<T>(events: T[], host: string, id: string): T[] {
  if (!host) return events;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return rewriteCssFonts(v, host, id);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return events.map((e) => walk(e) as T);
}
