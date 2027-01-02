import { NextRequest, NextResponse } from "next/server";
import { readNotMe, reportNotMe } from "@/lib/access/not-me";
import { checkRateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request-ip";
import { withTenantRoute } from "@/lib/tenant/request";

// The button behind a "was this you?" link. Opening the link changes nothing:
// mail filters open links too.
export const POST = withTenantRoute(async (req: NextRequest) => {
  const ip = clientIp(req.headers) ?? null;
  if (!checkRateLimit(`${ip ?? "unknown"}:/api/auth/not-me`, 10, 60_000)) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const n = typeof body.token === "string" && body.token.length < 2000 ? await readNotMe(body.token) : null;
  if (!n) return NextResponse.json({ error: "link_invalid" }, { status: 410 });
  await reportNotMe(n, ip);
  return NextResponse.json({ ok: true });
});
