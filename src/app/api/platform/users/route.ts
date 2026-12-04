import { NextResponse } from "next/server";
import { platformRoute } from "@/lib/platform/route";
import { findUsers, FIND_USER_MIN } from "@/lib/platform/sql";
import { checkRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Cross-tenant user lookup by e-mail (substring, matched literally). Platform
 * operators only, at least two characters, rate-limited per operator: it reads
 * every tenant's directory, so it must not double as a bulk export.
 */
export const GET = platformRoute(async ({ req, actor }) => {
  const email = (req.nextUrl.searchParams.get("email") ?? "").trim();
  if (email.length < FIND_USER_MIN) return NextResponse.json({ error: "too_short", min: FIND_USER_MIN }, { status: 400 });
  if (!checkRateLimit(`platform-find-user:${actor.id}`, 30, 60_000)) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  const users = await findUsers(email);
  return NextResponse.json(
    { users: users.map((u) => ({ ...u, createdAt: new Date(u.createdAt).toISOString() })) },
    { headers: { "cache-control": "no-store" } },
  );
});
