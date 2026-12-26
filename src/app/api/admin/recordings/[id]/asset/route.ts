import { request as httpRequest } from "node:http";
import { getCurrentUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";
import { db } from "@/lib/db";
import { isReplayFontUrl, isReplayStyleUrl, replayFontType, rewriteCss, type ReplayAssetKind } from "@/lib/recording/replay-assets";
import { managerBaseUrlFromHeaders } from "@/lib/url";
import { inTenant, withDeferredTenantRoute } from "@/lib/tenant/request";
import { clientIp } from "@/lib/request-ip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A font or stylesheet used by a replayed web recording, served from the
 * console's own origin (see lib/recording/replay-assets.ts for why).
 *
 * Only for someone who may watch recordings, only for this recording, and only
 * for a file on the recording's own app host: a font file, or a response the
 * app itself labels text/css (so this never hands back the app's pages). A
 * stylesheet's own URLs are rewritten so its fonts come here too. The file is
 * fetched through the browser proxy with the viewer's own cookies, so the proxy makes its usual
 * access decision for that person; nothing here widens who can reach the app.
 *
 * The check runs in a tenant scope; the fetch runs outside one. The scope is a
 * transaction with a 5 s budget, and a replay asks for every font and sheet at
 * once through the app's connector: holding a pooled connection across that
 * wait expired the transaction and the asset came back as a 500.
 */
const PROXY = (() => {
  const explicit = process.env.DATAPLANE_PROXY_URL;
  if (explicit) return new URL(explicit);
  const u = new URL(process.env.DATAPLANE_URL || "http://access-dataplane:3102");
  u.port = "3103";
  return u;
})();

export const GET = withDeferredTenantRoute(async (tenantId, req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const gate = await inTenant(tenantId, async () => {
    const admin = await getCurrentUser();
    if (!admin) return { status: 401 } as const;
    if (!can(admin.role, "configure")) return { status: 403 } as const;
    const rec = await db.sessionRecording.findUnique({ where: { id }, select: { host: true, format: true } });
    if (!rec || rec.format !== "RRWEB" || !rec.host) return { status: 404 } as const;
    return { status: 200, host: rec.host } as const;
  });
  if (gate.status !== 200) return new Response(null, { status: gate.status });
  const rec = { host: gate.host };

  const q = new URL(req.url).searchParams;
  const kind: ReplayAssetKind = q.get("k") === "style" ? "style" : "font";
  const u = q.get("u") ?? "";
  if (!(kind === "font" ? isReplayFontUrl(u, rec.host) : isReplayStyleUrl(u, rec.host))) {
    return new Response(null, { status: 400 });
  }
  const target = new URL(u);
  const host = rec.host;

  const consoleOrigin = managerBaseUrlFromHeaders(req.headers, { fallbackOrigin: new URL(req.url).origin });
  const headers: Record<string, string> = {
    host: rec.host,
    accept: kind === "style" ? "text/css,*/*;q=0.1" : "*/*",
    // Marks this as the recording player's subresource (dataplane replayAsset):
    // audited as a replay, not as the viewer using the app.
    "sec-fetch-dest": kind,
    // The console's address and no more: the app is not told which recording is watched.
    referer: `${consoleOrigin}/`,
    "x-forwarded-proto": "https",
  };
  const cookie = req.headers.get("cookie");
  if (cookie) headers.cookie = cookie;
  // The viewer's address, so the proxy's source-IP rules see the person, not the console.
  const ip = clientIp(req.headers);
  if (ip) Object.assign(headers, { "x-forwarded-for": ip });

  return await new Promise<Response>((resolve) => {
    const up = httpRequest(
      {
        hostname: PROXY.hostname,
        port: PROXY.port || 80,
        path: target.pathname + target.search,
        method: "GET",
        headers,
        timeout: 15_000,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (status !== 200) {
          res.resume();
          resolve(new Response(null, { status: status === 304 ? 304 : 404 }));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > 10 * 1024 * 1024) { res.destroy(); return; }
          chunks.push(c);
        });
        res.on("end", () => {
          const type = String(res.headers["content-type"] || "application/octet-stream");
          // The app's bytes on the console's origin: never a page, whatever the
          // app calls them. The type is ours and the sandbox runs nothing.
          const cache = {
            "cache-control": "private, max-age=3600",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "cross-origin-resource-policy": "same-origin",
          };
          if (kind === "font") {
            resolve(new Response(Buffer.concat(chunks), { status: 200, headers: { "content-type": replayFontType(target.pathname), ...cache } }));
            return;
          }
          if (!/^text\/css\b/i.test(type)) {
            resolve(new Response(null, { status: 404 }));
            return;
          }
          const css = rewriteCss(Buffer.concat(chunks).toString("utf8"), { host, id, origin: consoleOrigin }, target.href);
          resolve(new Response(css, { status: 200, headers: { "content-type": "text/css; charset=utf-8", ...cache } }));
        });
        res.on("error", () => resolve(new Response(null, { status: 502 })));
        // Destroyed over the size cap: no "end" follows (a later resolve is a no-op).
        res.on("close", () => resolve(new Response(null, { status: 502 })));
      },
    );
    up.on("timeout", () => up.destroy(new Error("timeout")));
    up.on("error", () => resolve(new Response(null, { status: 502 })));
    up.end();
  });
});
