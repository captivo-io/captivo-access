import { requireUser } from "@/lib/current-user";
import { newestVersion } from "@/lib/connector/route";
import { db } from "@/lib/db";
import { listUserGrants } from "@/lib/access/grants";
import { siteTile } from "@/lib/access/grant-rows";
import { classifyGrant } from "@/lib/access/evaluate";
import { canExtend } from "@/lib/access/extend";
import { loadTicketSystem, systemLabel } from "@/lib/ticketing/system";
import { shownTicketMode } from "@/lib/ticketing/rules";
import { recordingEnabled } from "@/lib/recording/enabled";
import { effectiveRecordSessions } from "@/lib/recording/mode";
import { listRecordings } from "@/lib/recording/query";
import { portalDescription } from "@/lib/portal/favorites";
import { remaining } from "@/lib/portal/time-remaining";
import { securityStatus } from "@/lib/portal/security-status";
import { launchHref } from "@/lib/portal/launch-href";
import { nativeRdpMode } from "@/lib/gateway/native-rdp";
import { parseGuacParams } from "@/lib/gateway/guac-params";
import { moderationRequired } from "@/lib/moderation/rules";
import { nativeSshMode } from "@/lib/gateway/native-ssh";
import { tunnelBlock } from "@/lib/gateway/tcp-tunnel";
import { databaseBlock, dbEngineOf } from "@/lib/database/params";
import { checkoutBlock } from "@/lib/vault/checkout";
import { kubeBlock } from "@/lib/kubernetes/params";
import { resolvedRequireRequestJustification, resolvedRecordingMode } from "@/lib/settings/platform";
import { PortalHome, type CardVM, type RecentVM } from "./portal-home";
import { withRequestTenant } from "@/lib/tenant/request";

export const dynamic = "force-dynamic";
export const metadata = { title: "My access" };

async function AccessPageImpl() {
  const user = await requireUser();
  const now = new Date();
  const recEnabled = recordingEnabled();
  // Resolve the tenant recording policy once (this grants list is a single tenant) so the
  // vendor-facing "sessions are recorded" claim honors required/off, not the raw toggle.
  const recMode = await resolvedRecordingMode();

  const [grants, passkeyCount, recentRes, ticketSys, requireJustification, me] = await Promise.all([
    listUserGrants(user.id),
    db.passkey.count({ where: { userId: user.id } }),
    listRecordings({ userId: user.id, limit: 3, offset: 0 }),
    loadTicketSystem(),
    resolvedRequireRequestJustification(),
    db.user.findUnique({ where: { id: user.id }, select: { favoriteSites: true } }),
  ]);
  const asked = grants.map((g) => ({ ...g, siteId: g.site.id }));

  const cards: CardVM[] = [];
  const upcoming: CardVM[] = [];
  const siteName = new Map<string, string>();
  let anyRecorded = false;
  // "All sessions are recorded" only while it is true: an unrecorded resource,
  // or one that also opens in the user's own app (never recorded), makes it "some".
  const required = recEnabled && recMode === "required";
  let allRecorded = true;

  for (const g of asked) {
    const reason = classifyGrant(g, now);
    let status: CardVM["status"] | null = null;
    if (reason === "allow") status = "active";
    else if (reason === "not_yet") status = "upcoming";
    else if (reason === "off_schedule") status = "off_hours";
    else if (reason === "pending_approval") status = "pending";
    // Denied is intentionally NOT shown to the vendor (same as expired/revoked):
    // a denied card leaks the existence of resources they can't reach and surfaces
    // the admin's internal denial note. Pending requests still show as "pending".
    if (!status) continue; // expired / revoked / denied not shown

    siteName.set(g.site.id, g.site.name);
    // A TCP tunnel is never recorded (lib/gateway/tcp-tunnel.ts).
    const recorded = recEnabled && g.site.accessMode !== "TUNNEL" && effectiveRecordSessions(recMode, g.site.recordSessions);
    if (recorded) anyRecorded = true;
    else allRecorded = false;

    // Needs a moderator: only what a moderator can watch opens (lib/moderation/rules.ts).
    const moderated = moderationRequired(g.site);
    const rdpMode = nativeRdpMode({ accessMode: g.site.accessMode, nativeRdp: g.site.nativeRdp, protocol: g.site.vaultCredential?.protocol, recorded, recordingRequired: required, connectorVersion: newestVersion(g.site), singleProgram: !!parseGuacParams(g.site.vaultCredential?.guacParams).remoteApp });
    const sshMode = nativeSshMode({ accessMode: g.site.accessMode, nativeSsh: g.site.nativeSsh, protocol: g.site.vaultCredential?.protocol, recorded, recordingRequired: required, connectorVersion: newestVersion(g.site) });
    const startISO = g.startsAt ? g.startsAt.toISOString() : null;
    const endISO = g.endsAt ? g.endsAt.toISOString() : null;
    const card: CardVM = {
      id: g.id,
      siteName: g.site.name,
      description: portalDescription(g.site.description),
      hostname: g.site.hostname ?? "",
      accessMode: g.site.accessMode,
      hasLogo: g.site.logoType != null,
      tile: (({ icon, color, logoUrl, logoBg }) => ({ icon, color, logoUrl, logoBg }))(siteTile(g.site)),
      siteId: g.site.id,
      glyph: g.site.name.replace(/[^a-zA-Z0-9]/g, "").slice(0, 2).toUpperCase() || "··",
      status,
      href: launchHref(g.site.accessMode, g.site.id, g.site.hostname ?? ""),
      rdpHref: !moderated && (rdpMode === "recorded" || rdpMode === "direct") ? `/api/portal/rdp/${g.site.id}` : null,
      rdpRecorded: rdpMode === "recorded",
      sshHref: sshMode === "recorded" || (!moderated && sshMode === "direct") ? `/api/portal/ssh/${g.site.id}` : null,
      sshRecorded: sshMode === "recorded",
      sshCa: g.site.vaultCredential?.secretSource === "sshca",
      tunnelHref: g.site.accessMode === "TUNNEL" && tunnelBlock({ accessMode: g.site.accessMode, recordingRequired: required, connectorVersion: newestVersion(g.site) }) === null ? `/api/portal/ssh/${g.site.id}` : null,
      kubeHref: kubeBlock({ accessMode: g.site.accessMode, connectorVersion: newestVersion(g.site) }) === null ? `/api/portal/kube/${g.site.id}` : null,
      dbHref: databaseBlock({ accessMode: g.site.accessMode, connectorVersion: newestVersion(g.site), engine: dbEngineOf(g.site.vaultCredential?.protocol) }) === null ? `/api/portal/db/${g.site.id}` : null,
      checkoutHref: status === "active" && !g.checkoutDenied && checkoutBlock(g.site, g.site.vaultCredential) === null ? `/api/portal/checkout/${g.site.id}` : null,
      recorded,
      moderated,
      time: remaining(startISO, endISO, g.schedule ?? null, now),
      more: endISO && canExtend(g, asked, now)
        ? { endsAt: endISO, recurring: g.schedule != null, ticket: shownTicketMode(g.site.ticketMode, g.site.twoApprovals, ticketSys), system: systemLabel(ticketSys), kind: ticketSys?.kind ?? "none", checked: !!ticketSys && ticketSys.kind !== "none" && !!ticketSys.baseUrl, requireJustification }
        : null,
    };
    if (status === "upcoming") {
      card.whenIso = startISO;
      upcoming.push(card);
    } else cards.push(card);
  }

  const recent: RecentVM[] = recentRes.rows.map((r) => ({
    id: r.id,
    name: siteName.get(r.siteId) ?? r.host,
    protocol: r.protocol ?? "",
    durationText: durationText(r.startedAt, r.lastEventAt),
  }));

  const security = securityStatus({ hasPasskey: passkeyCount > 0, anyRecorded });
  const activeCount = cards.filter((c) => c.status === "active").length;

  return (
    <PortalHome
      firstName={(user.name ?? "").split(" ")[0] || "there"}
      activeCount={activeCount}
      anyRecorded={anyRecorded}
      allRecorded={allRecorded && !cards.some((c) => (c.rdpHref && !c.rdpRecorded) || (c.sshHref && !c.sshRecorded))}
      cards={cards}
      favorites={me?.favoriteSites ?? []}
      upcoming={upcoming}
      recent={recent}
      security={security}
      requireJustification={requireJustification}
    />
  );
}

export default async function AccessPage(...args: Parameters<typeof AccessPageImpl>) {
  return withRequestTenant(() => AccessPageImpl(...args));
}

function durationText(start: Date, end: Date): string {
  const mins = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return `${h}h ${m}m`;
}
