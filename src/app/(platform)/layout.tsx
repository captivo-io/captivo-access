import { notFound } from "next/navigation";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { withRequestTenant } from "@/lib/tenant/request";
import { requirePlatformAdmin } from "@/lib/platform/auth";
import { resolvedDisplayTimezone } from "@/lib/settings/timezone";
import { activeTenantSlugs, platformSnapshot } from "@/lib/platform/overview";
import { tenantsHealth } from "@/lib/platform/health";
import { consoleDomain } from "@/lib/tenant/console-domain";
import { platformConsolesBase } from "@/lib/products/platform-consoles";
import { TimezoneProvider } from "@/app/(app)/_shell/timezone-context";
import { PlatformShell } from "./_shell/platform-shell";
import type { TenantLite } from "./_shell/client";
import "../styles/platform.css";

export const dynamic = "force-dynamic";

export default async function PlatformLayout({ children }: { children: React.ReactNode }) {
  if (!multiTenantEnabled()) notFound();
  // Same timezone resolution as the tenant consoles: the operator's own override,
  // else the platform tenant's display timezone, else the browser. The tenants
  // and alerts come from the snapshot after the DNS/TLS probes, which run between
  // two short scopes and are cached for a minute (so the badge and the page agree).
  const slugs = await withRequestTenant(async () => { await requirePlatformAdmin(); return activeTenantSlugs(); });
  await tenantsHealth(slugs).catch(() => null);
  const { user, tz, snap } = await withRequestTenant(async () => {
    const user = await requirePlatformAdmin();
    const [tz, snap] = await Promise.all([resolvedDisplayTimezone(user.id), platformSnapshot({ health: "peek" }).catch(() => null)]);
    return { user, tz, snap };
  });
  const tenants: TenantLite[] = (snap?.tenants ?? []).map((t) => ({
    id: t.id, slug: t.slug, name: t.name, plan: t.plan, status: t.status, deleted: !!t.deletedAt,
    connectors: t.stats?.connectors ?? 0, connectorsOnline: t.stats?.connectorsOnline ?? 0, offline: t.offline.length,
    lastActivity: t.stats?.lastActivity?.toISOString() ?? null,
  }));
  const alerts = snap?.alerts ?? [];
  const healthTone = !snap ? "warn" : alerts.some((a) => a.level === "danger") ? "bad" : alerts.some((a) => a.kind !== "deleted") ? "warn" : "ok";
  const domain = consoleDomain();
  // The platform consoles switcher (the sidebar's lockup) links through Captivo
  // ID; without Captivo ID sign-in configured (self-hosted) the lockup is a
  // plain header.
  const idBase = platformConsolesBase(process.env);
  return (
    <TimezoneProvider tz={tz}>
      <PlatformShell user={{ name: user.name, email: user.email }} host={domain ? `platform.${domain}` : "platform"} domain={domain} tenants={tenants} alerts={alerts.length} healthTone={healthTone} idBase={idBase}>
        {children}
      </PlatformShell>
    </TimezoneProvider>
  );
}
