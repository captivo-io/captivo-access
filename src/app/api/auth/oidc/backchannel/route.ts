import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { revokeTickets } from "@/lib/gateway/ticket-revoke";
import { recordAdminAction } from "@/lib/audit/admin";
import { withTenantRoute } from "@/lib/tenant/request";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";
import { claimJti, LogoutTokenError, providerFor, sessionsWhere, unverifiedIssuer, verifyLogoutToken } from "@/lib/auth/backchannel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// OIDC Back-Channel Logout 1.0: the identity provider (Captivo ID, or the
// workspace's own provider) tells this console that a session there ended.
// The sign-ins it names end here the way signing out ends them: the row, the
// tickets issued from it (an SSH command, an .rdp file) and the browser
// sessions opened with it (lib/gateway/ticket-revoke.ts), at once.
//
// The answer is the specification's: 200 when the token was valid (whether or
// not a sign-in matched; an already-ended sign-in is not an error), 400 when it
// was not, never cached. 404 on a console that has no identity provider at
// all (self-hosted without its own). The token, its checks and the replay
// cache are in lib/auth/backchannel.ts.

const NO_STORE = { "cache-control": "no-store" };
const bad = (reason: string) => {
  console.warn(`[backchannel] logout token refused: ${reason}`);
  return NextResponse.json({ error: "invalid_request" }, { status: 400, headers: NO_STORE });
};

async function handler(req: Request): Promise<Response> {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  if (!type.startsWith("application/x-www-form-urlencoded")) {
    // Before reading anything: a console without a provider is not listening.
    if ((await providerFor(null)) === "none") return NextResponse.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
    return bad("content_type");
  }
  const form = new URLSearchParams(await req.text());
  const token = form.get("logout_token") ?? "";

  let provider;
  try {
    provider = await providerFor(unverifiedIssuer(token));
  } catch (e) {
    // The provider's discovery or keys could not be read: the token cannot be
    // checked now. A 5xx lets the provider try again.
    console.warn(`[backchannel] provider not reachable: ${e instanceof Error ? e.message : String(e)}`);
    return NextResponse.json({ error: "temporarily_unavailable" }, { status: 503, headers: NO_STORE });
  }
  if (provider === "none") return NextResponse.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  if (provider === "unknown") return bad("unknown_issuer");

  let claims;
  try {
    claims = await verifyLogoutToken(token, { issuer: provider.issuer, audience: provider.clientId, keys: provider.keys });
  } catch (e) {
    return bad(e instanceof LogoutTokenError ? e.message : "verify_failed");
  }
  if (!(await claimJti(claims))) return bad("replayed_jti");

  const rows = await db.session.findMany({
    where: sessionsWhere(provider, claims),
    select: { id: true, tokenHash: true, userId: true, user: { select: { email: true } } },
  });
  if (rows.length) {
    await db.session.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
    await revokeTickets({ signInIds: rows.map((r) => r.id), tokenHashes: rows.map((r) => r.tokenHash) }, "signed_out");
    const byUser = new Map<string, { email: string | null; n: number }>();
    for (const r of rows) {
      const u = byUser.get(r.userId) ?? { email: r.user?.email ?? null, n: 0 };
      u.n++;
      byUser.set(r.userId, u);
    }
    for (const [userId, u] of byUser) {
      await recordAdminAction({
        actor: { id: userId, email: u.email },
        action: "auth.signed_out_at_idp",
        targetType: "user",
        targetId: userId,
        summary: `Signed out at ${provider.label}`,
        metadata: { sessions: u.n, by: claims.sid ? "sid" : "sub", idp: provider.idp },
      });
    }
  }
  return new NextResponse(null, { status: 200, headers: NO_STORE });
}

// Tenant-scoped by the console host it is sent to (Captivo ID sends each
// sign-in's token to the console it was made on). Budgeted for the provider's
// discovery and keys, which are fetched on the first token.
export const POST = withTenantRoute(handler, { budgetMs: SLOW_SCOPE_BUDGET_MS });
