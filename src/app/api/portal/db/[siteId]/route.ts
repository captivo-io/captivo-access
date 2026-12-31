import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/current-user";
import { consoleSignIn } from "@/lib/gateway/ticket-sign-in";
import { issueDbTicket } from "@/lib/database/issue";
import { withTenantRoute } from "@/lib/tenant/request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Connection details for the signed-in user's own database client
// (lib/database/issue.ts). Each click makes a new ticket; earlier ones keep
// working until they end.
export const POST = withTenantRoute(async (req: Request, ctx: { params: Promise<{ siteId: string }> }) => {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  // This user's own sign-in, not whatever another cookie names.
  const signIn = await consoleSignIn(user.id);
  const session = signIn && "sessionId" in signIn ? await db.session.findUnique({ where: { id: signIn.sessionId }, select: { id: true, expiresAt: true } }) : null;
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { siteId } = await ctx.params;
  const r = await issueDbTicket(user, session, siteId, req);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
});
