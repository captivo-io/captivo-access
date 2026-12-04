import { NextResponse } from "next/server";
import { platformRoute } from "@/lib/platform/route";
import { parseActivityFilter, queryActivity } from "@/lib/platform/activity";

export const dynamic = "force-dynamic";

// The Activity page's rows for its filters (kind, tenant, q, rows ∈ 50/100/250).
export const GET = platformRoute(async ({ req }) => {
  const f = parseActivityFilter(req.nextUrl.searchParams);
  const rows = await queryActivity(f);
  return NextResponse.json({ filter: f, rows }, { headers: { "cache-control": "no-store" } });
});
