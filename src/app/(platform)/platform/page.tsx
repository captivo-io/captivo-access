import { withRequestTenant } from "@/lib/tenant/request";
import { requirePlatformAdmin } from "@/lib/platform/auth";
import { activeTenantSlugs, platformSnapshot, platformStatus, recentActivity } from "@/lib/platform/overview";
import { tenantsHealth } from "@/lib/platform/health";
import { operatorSummary } from "@/lib/platform/admins";
import { signInsHourly } from "@/lib/platform/sql";
import { adminRow, accessRow } from "@/lib/platform/activity";
import { managerVersion } from "@/lib/version";
import { PageHead, StripCell, formatBytesShort } from "../_shell/ui";
import { CountUp } from "../_shell/client";
import { NewTenantButton, StatusCard, SessionsCard, AlertsCard, FeedCards, type AlertJSON } from "./overview-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Platform overview" };

export default async function OverviewPage() {
  // DNS and TLS are probed between two short scopes, never inside one (lib/platform/route.ts).
  const slugs = await withRequestTenant(async () => { await requirePlatformAdmin(); return activeTenantSlugs(); });
  await tenantsHealth(slugs).catch(() => null);
  const { snap, ops, hourly, feed } = await withRequestTenant(async () => {
    await requirePlatformAdmin();
    const [snap, ops, hourly, feed] = await Promise.all([
      platformSnapshot({ health: "peek" }),
      operatorSummary(),
      signInsHourly().catch(() => null),
      recentActivity(7, 5),
    ]);
    return { snap, ops, hourly, feed };
  });
  const now = Date.now();
  const status = platformStatus(snap, ops, now);
  const t = snap.totals;
  const rec = formatBytesShort(t.recordingBytes);
  const alerts: AlertJSON[] = snap.alerts.map((a) => ({ level: a.level, kind: a.kind, text: a.text, href: a.href ?? null, tenant: a.tenant ?? null }));
  const danger = snap.alerts.filter((a) => a.level === "danger").length;

  return (
    <>
      <PageHead page="overview" title="Overview" description="Everything running on this platform, at a glance." actions={<NewTenantButton />} />
      <StatusCard status={status} heartbeatAt={snap.scheduler.heartbeatAt?.toISOString() ?? null} version={managerVersion()} />
      <div className="pc-strip">
        <StripCell i={0} label="Tenants" dot="#2E84F5" value={<CountUp value={t.tenants} />} note={`${t.active} active · ${t.suspended} suspended · ${t.deleted} deleted`} href="/platform/tenants" />
        <StripCell i={1} label="Users" dot="#7A5AF5" value={<CountUp value={t.users} />} note={`${t.vendors} vendor${t.vendors === 1 ? "" : "s"}`} href="/platform/tenants" />
        <StripCell i={2} label="Sessions · 24h" dot="#16C7F0" value={<CountUp value={t.sessions24h} />} note="console + portal sessions" href="/platform/activity?q=auth.sign_in" />
        <StripCell i={3} label="Connectors" dot="#f2a33a" value={<CountUp value={t.connectorsOnline} />} unit={`/ ${t.connectors}`} note={t.connectors === 0 ? "none yet" : t.connectorsOnline < t.connectors ? `${t.connectors - t.connectorsOnline} offline` : "all online"} href="/platform/tenants?status=problems" tone={t.connectorsOnline < t.connectors ? "attn" : undefined} />
        <StripCell i={4} label="Resources" dot="#12a86b" value={<CountUp value={t.sites} />} note={`${t.grantsActive} active grants · ${t.requestsPending} pending`} href="/platform/tenants" />
        <StripCell i={5} label="Recordings" dot="#2E84F5" value={<CountUp value={Number(rec.value)} decimals={rec.value.includes(".") ? 1 : 0} />} unit={rec.unit} note={`${t.recordings} session${t.recordings === 1 ? "" : "s"}`} href="/platform/tenants" />
        <StripCell i={6} label="Alerts" dot="#e5484d" value={<CountUp value={snap.alerts.length} />} note={snap.alerts.length ? (danger ? `${danger} need action` : "see below") : "nothing open"} href="/platform#alerts" tone={danger ? "bad" : undefined} />
      </div>
      <div className="pc-grid-ov">
        <SessionsCard hours={hourly?.map((h) => ({ hour: h.hour.toISOString(), n: h.signIns })) ?? null} />
        <AlertsCard alerts={alerts} />
      </div>
      <FeedCards admin={feed.admin.map(adminRow)} access={feed.access.map(accessRow)} />
    </>
  );
}
