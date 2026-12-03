import { NextResponse, type NextRequest } from "next/server";
import { syncSessionCookies } from "@/lib/auth/cookie-sync";
import { cookieSecure } from "@/lib/auth/cookies";
import { withTenantRoute } from "@/lib/tenant/request";

export const dynamic = "force-dynamic";

// Called once per tab by the console (components/session-cookie-sync.tsx):
// moves a sign-in cookie from the deployment's shared domain to this
// workspace's own (lib/auth/cookie-sync.ts). Nothing to do on self-hosted.
export const POST = withTenantRoute(async (req: NextRequest) => {
  const setCookies = await syncSessionCookies({
    cookieHeader: req.headers.get("cookie"),
    host: req.headers.get("x-forwarded-host") ?? req.headers.get("host"),
    secure: await cookieSecure(),
  });
  const res = new NextResponse(null, { status: 204, headers: { "cache-control": "no-store" } });
  for (const c of setCookies) res.headers.append("set-cookie", c);
  return res;
});
