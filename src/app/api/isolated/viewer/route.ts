import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";
import { currentSessionToken } from "@/lib/auth/session";
import { sha256 } from "@/lib/auth/tokens";
import { db } from "@/lib/db";
import { findOwnSession, registerViewerTicket } from "@/lib/dataplane/client";
import { consoleOrigin } from "@/lib/http/console-origin";
import { viewerOrigin } from "@/lib/http/viewer-host";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The address of the isolated browser's page on its own host, for one use
 * within seconds: { site } to open a session, { session } to watch a live one.
 * It hands this sign-in's access on and adds none: the data plane checks the
 * grant, or the right to watch, on every request of the page.
 */
export const POST = withTenantRoute(async (req: Request) => {
  const user = await requireUser();
  const origin = viewerOrigin(req.headers);
  const framer = consoleOrigin(req.headers);
  if (!origin || !framer) return NextResponse.json({ error: "viewer_host_off" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const siteId = typeof body.site === "string" ? body.site : "";
  const watch = typeof body.session === "string" ? body.session : "";
  if (!siteId === !watch) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  if (watch) {
    if (!can(user.role, "read_console")) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    if ((await findOwnSession(watch))?.kind !== "isolated") return NextResponse.json({ error: "not_found" }, { status: 404 });
  } else {
    const site = await db.site.findUnique({ where: { id: siteId }, select: { accessMode: true } });
    if (site?.accessMode !== "ISOLATED") return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // The sign-in the console's own host would have used: ca_session, not a support session.
  const token = await currentSessionToken();
  const own = token && (await db.session.findFirst({ where: { tokenHash: sha256(token), userId: user.id }, select: { id: true } }));
  if (!own) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const ticket = randomBytes(32).toString("base64url");
  const ok = await registerViewerTicket({ ticket, origin, console: framer, userId: user.id, sessionToken: token, ...(watch ? { watch } : { siteId }) });
  if (!ok) return NextResponse.json({ error: "viewer_unavailable" }, { status: 503 });
  return NextResponse.json({ url: `${origin}/open?ticket=${ticket}` }, { headers: { "cache-control": "no-store" } });
});
