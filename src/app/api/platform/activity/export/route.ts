import { NextResponse } from "next/server";
import { platformRoute } from "@/lib/platform/route";
import { activityCsv, CSV_MAX_ROWS, parseActivityFilter, queryActivity } from "@/lib/platform/activity";
import { csvEscape } from "@/lib/audit/query";
import { recordPlatformAction } from "@/lib/platform/audit";
import { checkRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * The Activity view as CSV: the same filters as the page, up to CSV_MAX_ROWS
 * rows, every cell formula-guarded. An export of cross-tenant records is itself
 * recorded in the platform audit chain.
 */
export const GET = platformRoute(async ({ req, actor, ip }) => {
  if (!checkRateLimit(`platform-activity-csv:${actor.id}`, 10, 60_000)) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  const f = parseActivityFilter(req.nextUrl.searchParams);
  const rows = await queryActivity(f, CSV_MAX_ROWS);
  await recordPlatformAction({
    actor, action: "platform.activity.export", targetType: "platform", clientIp: ip,
    summary: `Exported ${rows.length} ${f.kind === "admin" ? "admin actions" : "access decisions"} as CSV`,
    metadata: { kind: f.kind, tenant: f.tenant, q: f.q || null, rows: rows.length },
  });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  return new NextResponse(activityCsv(f.kind, rows, csvEscape), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="captivo-platform-${f.kind === "admin" ? "admin-actions" : "access-decisions"}-${stamp}.csv"`,
      "cache-control": "no-store",
    },
  });
});
