import { NextResponse } from "next/server";
import { platformRoute } from "@/lib/platform/route";
import { listTenants } from "@/lib/platform/tenants";
import { isValidTenantSlug } from "@/lib/tenant/constants";
import { checkRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * The New tenant dialog's slug state: "available", "taken" (any tenant holds it,
 * a deleted one too: the slug stays reserved until the purge) or "invalid".
 * Creating the tenant checks again; this only saves a round trip.
 */
export const GET = platformRoute(async ({ req, actor }) => {
  if (!checkRateLimit(`platform-slug:${actor.id}`, 120, 60_000)) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  const slug = (req.nextUrl.searchParams.get("slug") ?? "").trim().toLowerCase();
  if (!isValidTenantSlug(slug)) return NextResponse.json({ slug, state: "invalid" });
  const taken = (await listTenants()).some((t) => t.slug === slug);
  return NextResponse.json({ slug, state: taken ? "taken" : "available" }, { headers: { "cache-control": "no-store" } });
});
