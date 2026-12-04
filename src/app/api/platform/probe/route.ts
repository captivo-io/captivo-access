import { NextResponse } from "next/server";
import { platformSplitRoute } from "@/lib/platform/route";
import { listTenants } from "@/lib/platform/tenants";
import { clearHealthCache, healthProblems, tenantsHealth } from "@/lib/platform/health";
import { recordPlatformAction } from "@/lib/platform/audit";
import { checkRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * "Probe now": drop the cached answers and ask DNS and TLS again for every
 * active tenant namespace. The probes are bounded (4 s TLS timeout, six at a
 * time) and run outside the database scope; a second press within 15 seconds is
 * refused rather than queued.
 */
export const POST = platformSplitRoute(async ({ actor, ip, scoped }) => {
  if (!checkRateLimit("platform-probe", 1, 15_000)) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  const slugs = (await scoped(() => listTenants())).filter((t) => !t.deletedAt && t.status === "ACTIVE").map((t) => t.slug);
  clearHealthCache();
  const health = await tenantsHealth(slugs);
  const failing = slugs.filter((s) => { const h = health.get(s); return !h || healthProblems(h).length > 0; });
  await scoped(() => recordPlatformAction({ actor, action: "platform.provisioning.probe", targetType: "platform", clientIp: ip, summary: `Probed ${slugs.length} tenant namespaces (${failing.length} with problems)`, metadata: { probed: slugs.length, failing } }));
  return NextResponse.json({ ok: true, probed: slugs.length, healthy: slugs.length - failing.length, failing });
});
