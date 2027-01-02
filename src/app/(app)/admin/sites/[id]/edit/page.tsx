import Link from "next/link";
import { requireAdmin } from "@/lib/current-user";
import { db } from "@/lib/db";
import { getVaultCredentialMeta } from "@/lib/vault/store";
import { egressReportOnlyUntil } from "@/lib/isolation/egress";
import { recentEgressEvents } from "@/lib/isolation/egress-events";
import { resourceContext } from "../../context";
import { EditResource } from "./edit-resource";
import { RotationPanel } from "./rotation-panel";
import { resolvedRevealRequiresReason } from "@/lib/settings/platform";
import { ElevationPanel } from "./elevation-panel";
import { DiscoveryPanel } from "./discovery-panel";
import { UsagePanel } from "./usage-panel";
import type { DiscoverPlatform } from "@/lib/vault/discovery";
import { rotationStatus } from "@/lib/vault/rotation-status";
import { withRequestTenant } from "@/lib/tenant/request";

export const dynamic = "force-dynamic";
export const metadata = { title: "Edit resource" };

// The same form as "Add resource" (design hand-off 10, 7.20), filled in.
async function EditSitePageImpl({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  const { id } = await params;
  const site = await db.site.findUnique({
    where: { id },
    select: {
      id: true, connectorId: true, connectorGroupId: true, name: true, hostname: true, upstreamUrl: true, description: true, insecureSkipVerify: true, sendPublicHost: true, recordSessions: true,
      keystrokeLogging: true, nativeRdp: true, nativeSsh: true, passwordCheckout: true, checkoutMaxMinutes: true, policyProfileId: true, commandListId: true, requireModerator: true, twoApprovals: true, clipboardMode: true, watermark: true, fileTransferMode: true, accessMode: true, logoType: true, customDomain: true,
      domainVerifiedAt: true, egressMode: true, egressHosts: true, createdAt: true, iconName: true, iconColor: true, logoBg: true, tunnelHost: true, tunnelPort: true,
    },
  });
  if (!site) {
    return (
      <main>
        <div className="page-head"><div><h1>Edit resource</h1><p><Link href="/admin/sites">← Back to resources</Link></p></div></div>
        <div className="au-empty"><b>Resource not found</b></div>
      </main>
    );
  }
  const [ctx, vault, egressEvents, rotation] = await Promise.all([
    resourceContext(),
    site.accessMode === "GATEWAY" || site.accessMode === "DATABASE" || site.accessMode === "KUBERNETES" ? getVaultCredentialMeta(site.id) : Promise.resolve(null),
    site.accessMode === "ISOLATED" ? recentEgressEvents(site.id) : Promise.resolve(undefined),
    site.accessMode === "GATEWAY" || site.accessMode === "DATABASE" ? rotationStatus(site.id) : Promise.resolve(null),
  ]);

  return (
    <main>
      <div className="page-head">
        <div>
          <div className="eyebrow"><Link href="/admin/sites">Resources</Link> · edit</div>
          <h1>{site.name}</h1>
          <p>Change how this resource is reached and what its sessions allow. Changes apply to new sessions.</p>
        </div>
      </div>
      <EditResource
        ctx={ctx}
        vault={vault ?? undefined}
        egressEvents={egressEvents}
        site={{
          id: site.id,
          connectorId: site.connectorId,
          connectorGroupId: site.connectorGroupId,
          name: site.name,
          hostname: site.hostname ?? "",
          upstreamUrl: site.upstreamUrl ?? "",
          description: site.description ?? "",
          insecureSkipVerify: site.insecureSkipVerify,
          sendPublicHost: site.sendPublicHost,
          recordSessions: site.recordSessions,
          keystrokeLogging: site.keystrokeLogging,
          nativeRdp: site.nativeRdp,
          nativeSsh: site.nativeSsh, passwordCheckout: site.passwordCheckout, checkoutMaxMinutes: site.checkoutMaxMinutes, policyProfileId: site.policyProfileId, commandListId: site.commandListId,
          requireModerator: site.requireModerator,
          twoApprovals: site.twoApprovals,
          clipboardMode: site.clipboardMode,
          watermark: site.watermark,
          fileTransferMode: site.fileTransferMode,
          egressMode: site.egressMode,
          egressHosts: site.egressHosts,
          egressReportOnlyUntil: egressReportOnlyUntil({ ...site, upstreamUrl: site.upstreamUrl })?.toISOString() ?? null,
          accessMode: site.accessMode,
          tunnelHost: site.tunnelHost,
          tunnelPort: site.tunnelPort,
          hasLogo: site.logoType != null,
          customDomain: site.customDomain,
          domainVerifiedAt: site.domainVerifiedAt?.toISOString() ?? null,
          iconName: site.iconName,
          iconColor: site.iconColor,
          logoBg: site.logoBg,
        }}
      />
      {rotation && vault?.sealed && <RotationPanel siteId={site.id} siteName={site.name} initial={rotation} reasonRequired={await resolvedRevealRequiresReason()} />}
      {rotation && vault?.sealed && (vault.protocol === "SSH" || vault.protocol === "RDP") && <ElevationPanel siteId={site.id} initial={rotation} />}
      {rotation && vault?.sealed && vault.protocol === "RDP" && <UsagePanel siteId={site.id} host={rotation.target.host} username={rotation.target.username} ready={!!rotation.reconcile} rotating={rotation.on} domain={rotation.windowsAccount?.account === "domain"} />}
      {rotation && vault?.sealed && (vault.protocol === "SSH" || vault.protocol === "POSTGRES" || vault.protocol === "MYSQL" || vault.protocol === "MSSQL" || vault.protocol === "REDIS" || vault.protocol === "MONGODB" || (vault.protocol === "RDP" && rotation.windowsAccount?.account !== "domain")) && (rotation.reconcile || vault.protocol === "REDIS" || vault.protocol === "MONGODB") && <DiscoveryPanel siteId={site.id} host={rotation.target.host} kind={vault.protocol === "RDP" ? "windows" : vault.protocol === "SSH" ? "linux" : (vault.protocol.toLowerCase() as DiscoverPlatform)} />}
    </main>
  );
}

export default async function EditSitePage(...args: Parameters<typeof EditSitePageImpl>) {
  return withRequestTenant(() => EditSitePageImpl(...args));
}
