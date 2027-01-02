import { cookies, headers } from "next/headers";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/current-user";
import { db } from "@/lib/db";
import { nativeGatewayEnabled } from "@/lib/gateway/native";
import { isolationEnabled } from "@/lib/isolation/enabled";
import { effectiveSiteRecording } from "@/lib/recording/effective";
import { resolvedRecordingConsentRequired, resolvedClipboardDefault, resolvedIsolatedFileTransferDefault, resolvedWatermarkDefault } from "@/lib/settings/platform";
import type { GatewayProtocol } from "@/lib/gateway/paste-keys";
import { GatewaySession } from "./session-client";
import { IsolatedSession } from "./isolated-client";
import { ConsentGate } from "./consent-gate";
import { viewerOrigin } from "@/lib/http/viewer-host";
import { ModerationGate } from "./moderation-gate";
import { customerVault } from "@/lib/vault/providers";
import { moderationRequired } from "@/lib/moderation/rules";
import { withRequestTenant } from "@/lib/tenant/request";
import { TimezoneProvider } from "@/app/(app)/_shell/timezone-context";
import { resolvedDisplayTimezone, workspaceTimeZone } from "@/lib/settings/timezone";

export const dynamic = "force-dynamic";
export const metadata = { title: "Session" };

// Top-level route (outside the (app) shell) so the session is the ONLY thing on
// screen — no header, no sidebar, full viewport.
async function GatewaySessionPageImpl({ params }: { params: Promise<{ siteId: string }> }) {
  const user = await requireUser();
  const { siteId } = await params;
  const site = await db.site.findUnique({ where: { id: siteId }, select: { accessMode: true, name: true, recordSessions: true, clipboardMode: true, fileTransferMode: true, watermark: true, requireModerator: true } });
  // This full-screen session page serves native GATEWAY (RDP/SSH/VNC) and ISOLATED
  // (remote browser) resources — both stream a screen via guacd. Everything else
  // (or a disabled capability) has no session here.
  const okGateway = nativeGatewayEnabled() && site?.accessMode === "GATEWAY";
  const okIsolated = isolationEnabled() && site?.accessMode === "ISOLATED";
  if (!site || (!okGateway && !okIsolated)) {
    notFound();
  }
  const recorded = await effectiveSiteRecording(site.recordSessions);
  // Ask for recording consent once per browser session (matches web sessions):
  // skip the gate if the vendor already acknowledged this resource this session.
  const alreadyConsented = (await cookies()).get(`ca_rec_consent_${siteId}`)?.value === "1";
  const consentNeeded = recorded && !alreadyConsented && (await resolvedRecordingConsentRequired());
  // Past the okGateway/okIsolated guards, accessMode is GATEWAY or ISOLATED; narrow
  // the Prisma enum (which also has TRANSPARENT) to the union the viewers expect.
  const mode = site.accessMode === "ISOLATED" ? "ISOLATED" : "GATEWAY";
  // Resolve the inherit sentinel (null) to a concrete mode server-side so the
  // client's clipboard caps mirror the same policy guacd enforces.
  const clipboardMode = site.clipboardMode ?? (await resolvedClipboardDefault());
  const fileTransferMode = site.fileTransferMode ?? (await resolvedIsolatedFileTransferDefault());
  // Remote desktop: the watermark is laid over the page here (shell/watermark.tsx);
  // the isolated browser draws its own (KasmVNC, from the descriptor).
  const watermarkText = mode === "GATEWAY" && (site.watermark ?? (await resolvedWatermarkDefault())) ? user.email : null;
  // The remote's paste chord differs per protocol (terminal vs desktop).
  const cred = mode === "GATEWAY" ? await db.vaultCredential.findUnique({ where: { siteId }, select: { protocol: true, secretSource: true } }) : null;
  const vault = cred ? customerVault(cred.secretSource) : null;
  const protocol: GatewayProtocol = cred?.protocol === "SSH" || cred?.protocol === "VNC" ? cred.protocol : "RDP";
  // A resource that needs a moderator connects only once one admits the session (lib/moderation).
  const moderated = moderationRequired(site);
  // The watermark's clock reads in the workspace's zone (shell/watermark.tsx).
  const [tz, orgTz] = await Promise.all([resolvedDisplayTimezone(user.id), workspaceTimeZone()]);
  const zoned = (node: React.ReactNode) => <TimezoneProvider tz={tz} orgTz={orgTz}>{node}</TimezoneProvider>;
  const viewer = mode === "ISOLATED" ? viewerOrigin(await headers()) : null;
  if (consentNeeded) {
    return zoned(<ConsentGate accessMode={mode} siteId={siteId} siteName={site.name} recorded={recorded} clipboardMode={clipboardMode} fileTransferMode={fileTransferMode} protocol={protocol} watermarkText={watermarkText} vault={vault} moderated={moderated} viewerOrigin={viewer} />);
  }
  const session = mode === "ISOLATED"
    ? <IsolatedSession siteId={siteId} siteName={site.name} recorded={recorded} fileTransferMode={fileTransferMode} viewerOrigin={viewer} />
    : <GatewaySession siteId={siteId} siteName={site.name} recorded={recorded} clipboardMode={clipboardMode} protocol={protocol} watermarkText={watermarkText} vault={vault} />;
  return zoned(moderated ? <ModerationGate siteId={siteId}>{session}</ModerationGate> : session);
}

export default async function GatewaySessionPage(...args: Parameters<typeof GatewaySessionPageImpl>) {
  return withRequestTenant(() => GatewaySessionPageImpl(...args));
}
