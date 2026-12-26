// Fonts and stylesheets in a replayed web recording.
//
// The recording player rebuilds the page on the console's host, while the
// page's fonts and stylesheets live on the app's host. Browsers fetch fonts in
// CORS mode without cookies, so the proxy could not tell who asked, redirected
// to sign-in and sent no CORS header: every icon font came out blank (CyberArk
// PVWA, Proxmox's FontAwesome). A stylesheet rrweb could not inline stays a
// <link> to the app host, and its own fonts fail the same way. Instead of
// opening the proxy to anonymous requests, the events route points those URLs
// at the console's asset route, which checks the viewer and fetches the file
// through the proxy with the viewer's own session.
//
// The rewritten URLs are absolute on the console's origin: the player resolves
// a relative URL against the recorded page, which would send it to the app.

export type ReplayAssetKind = "font" | "style";

const FONT_EXT = /\.(?:woff2?|ttf|otf|eot)$/i;

function onHost(u: string, host: string): URL | null {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname.toLowerCase() !== host.toLowerCase()) return null;
  if (url.port !== "" && url.port !== "443") return null;
  return url;
}

/** Whether u is an absolute https font URL on host (case-insensitive, default port). */
export function isReplayFontUrl(u: string, host: string): boolean {
  const url = onHost(u, host);
  return !!url && FONT_EXT.test(url.pathname);
}

/** The content type a font file is served with: by its name, never what the app says. */
export function replayFontType(pathname: string): string {
  const ext = pathname.toLowerCase().split(".").pop() ?? "";
  return { woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", otf: "font/otf" }[ext] ?? "application/octet-stream";
}

/** Whether u is an absolute https URL on host that may be served as a stylesheet. */
export function isReplayStyleUrl(u: string, host: string): boolean {
  return !!onHost(u, host);
}

/** The console URL that serves an asset of recording id. */
export function replayAssetHref(origin: string, id: string, kind: ReplayAssetKind, u: string): string {
  return `${origin}/api/admin/recordings/${encodeURIComponent(id)}/asset?k=${kind}&u=${encodeURIComponent(u)}`;
}

export type ReplayCtx = { host: string; id: string; origin: string };

const CSS_URL = /url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g;
const CSS_IMPORT = /@import\s+(['"])([^'"]+)\1/g;

/**
 * Rewrites the URLs inside one piece of CSS text. Relative URLs are resolved
 * against base (the stylesheet's own URL) when there is one, so a sheet served
 * from the console still points at the app's images. Fonts and imported
 * stylesheets on the app host go through the console's asset route.
 */
export function rewriteCss(css: string, ctx: ReplayCtx, base?: string): string {
  if (!css.includes("url(") && !css.includes("@import")) return css;
  const abs = (u: string): string => {
    if (!base || u.startsWith("data:") || u.startsWith("#")) return u;
    try {
      return new URL(u, base).href;
    } catch {
      return u;
    }
  };
  const isImport = (css: string, at: number) => /@import\s*$/i.test(css.slice(Math.max(0, at - 16), at));
  return css
    .replace(CSS_URL, (whole, q: string, raw: string, at: number) => {
      const u = abs(raw);
      if (isReplayFontUrl(u, ctx.host)) return `url(${q}${replayAssetHref(ctx.origin, ctx.id, "font", u)}${q})`;
      if (isImport(css, at) && isReplayStyleUrl(u, ctx.host)) return `url(${q}${replayAssetHref(ctx.origin, ctx.id, "style", u)}${q})`;
      return u === raw ? whole : `url(${q}${u}${q})`;
    })
    .replace(CSS_IMPORT, (whole, q: string, raw: string) => {
      const u = abs(raw);
      return isReplayStyleUrl(u, ctx.host) ? `@import ${q}${replayAssetHref(ctx.origin, ctx.id, "style", u)}${q}` : whole;
    });
}

function isStylesheetLink(o: Record<string, unknown>): boolean {
  if (typeof o.tagName !== "string" || o.tagName.toLowerCase() !== "link") return false;
  const a = o.attributes as Record<string, unknown> | undefined;
  return !!a && typeof a.rel === "string" && /(^|\s)stylesheet(\s|$)/i.test(a.rel) && typeof a.href === "string" && typeof a._cssText !== "string";
}

/**
 * Rewrites fonts and stylesheets everywhere they can sit in rrweb events:
 * inlined stylesheets (_cssText), <style> text, style attributes, CSSOM rule
 * inserts and declarations, and <link rel=stylesheet> rrweb could not inline.
 * A deep walk over string values covers the CSS without knowing each event
 * shape; strings without url( or @import are left untouched.
 */
export function rewriteReplayAssets<T>(events: T[], ctx: ReplayCtx): T[] {
  if (!ctx.host || !ctx.origin) return events;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return rewriteCss(v, ctx);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const src = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(src)) out[k] = walk(x);
      if (isStylesheetLink(src)) {
        const a = { ...(out.attributes as Record<string, unknown>) };
        const href = a.href as string;
        if (isReplayStyleUrl(href, ctx.host)) a.href = replayAssetHref(ctx.origin, ctx.id, "style", href);
        out.attributes = a;
      }
      return out;
    }
    return v;
  };
  return events.map((e) => walk(e) as T);
}
