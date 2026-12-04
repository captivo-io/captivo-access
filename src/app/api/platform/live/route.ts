import { NextResponse } from "next/server";
import { platformRoute } from "@/lib/platform/route";
import { platformSnapshot, recentActivity } from "@/lib/platform/overview";
import { adminRow, accessRow } from "@/lib/platform/activity";

export const dynamic = "force-dynamic";

/**
 * What the console polls every 20 seconds while it is visible: the scheduler
 * heartbeat, the open alert count and the newest admin events and access
 * decisions. Polling rather than a stream: the console already refreshes this
 * way elsewhere, and a held-open stream per operator tab would keep a database
 * scope open for nothing. DNS and TLS are not probed here (cached answers only).
 */
export const GET = platformRoute(async () => {
  const [snap, feed] = await Promise.all([platformSnapshot({ health: "peek" }), recentActivity(7, 5)]);
  return NextResponse.json(
    {
      at: new Date().toISOString(),
      heartbeatAt: snap.scheduler.heartbeatAt?.toISOString() ?? null,
      opsAt: snap.scheduler.opsAt?.toISOString() ?? null,
      alerts: snap.alerts.length,
      admin: feed.admin.map(adminRow),
      access: feed.access.map(accessRow),
    },
    { headers: { "cache-control": "no-store" } },
  );
});
