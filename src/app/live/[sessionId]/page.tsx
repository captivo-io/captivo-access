import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { getCurrentUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";
import { appendAuditEvents } from "@/lib/audit/append";
import { clientIp } from "@/lib/request-ip";
import { LiveViewer } from "./live-viewer";
import { KasmLiveViewer } from "./kasm-live-viewer";
import { TermLiveViewer } from "./term-live-viewer";
import { viewerOrigin } from "@/lib/http/viewer-host";
import { findOwnSession } from "@/lib/dataplane/client";
import { withRequestTenant } from "@/lib/tenant/request";

export const dynamic = "force-dynamic";
export const metadata = { title: "Live session" };

async function LiveSessionPageImpl({ params }: { params: Promise<{ sessionId: string }> }) {
  const user = await getCurrentUser();
  if (!user || !can(user.role, "read_console")) notFound();
  const { sessionId } = await params;

  const h = await headers();
  try {
    await appendAuditEvents([
      {
        userId: user.id,
        host: "manager",
        method: "GET",
        path: `/live/${sessionId}`,
        status: 200,
        decision: "ALLOW",
        reason: "Admin opened a live session view",
        clientIp: clientIp(h),
        userAgent: h.get("user-agent") ?? undefined,
      },
    ]);
  } catch {
    /* best-effort */
  }

  const match = await findOwnSession(sessionId);
  const canControl = can(user.role, "configure");
  // Recorded native sessions: a terminal for SSH; RDP plays as a remote desktop
  // does (its connector decodes the picture). Both can be taken over where the
  // data plane offers it.
  const nativeControl = canControl && !!match?.controllable;
  if (match?.native && match.watchable && (match.protocol === "ssh" || match.protocol === "kubectl")) return <TermLiveViewer sessionId={sessionId} canControl={nativeControl} />;
  if (match?.native && match.watchable) return <LiveViewer sessionId={sessionId} canControl={nativeControl} />;
  return match?.kind === "isolated"
    ? <KasmLiveViewer sessionId={sessionId} canControl={canControl} viewerOrigin={viewerOrigin(h)} />
    : <LiveViewer sessionId={sessionId} canControl={canControl} />;
}

export default async function LiveSessionPage(...args: Parameters<typeof LiveSessionPageImpl>) {
  return withRequestTenant(() => LiveSessionPageImpl(...args));
}
