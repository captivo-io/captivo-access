import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/current-user";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { getAdminEmails, sendMail } from "@/lib/email/mailer";
import { secondApprovalEmail } from "@/lib/email/templates";
import { notifyEmailEnabled } from "@/lib/notifications/gate";
import { consoleBaseUrl } from "@/lib/tenant/console-url";
import { pushToCapability } from "@/lib/mobile/push";
import { postWebhook } from "@/lib/notifications/webhook";
import { secondApprovalEvent } from "@/lib/notifications/webhook-body";
import { afterCommit } from "@/lib/tenant/context";

/**
 * Tells the others who approve that access waits for one more yes. `by` is who
 * gave the first; null when nobody has (an admin gave themselves access).
 * Best effort: it never decides anything.
 */
export async function askSecondApproval(o: { grantId: string; person: string; email: string; userId: string; siteName: string; by: { id: string; name: string; email: string } | null }): Promise<void> {
  const out = [o.email, o.by?.email].filter(Boolean);
  try {
    const consoleUrl = await consoleBaseUrl();
    if (await notifyEmailEnabled("access_requests")) {
      const to = (await getAdminEmails()).filter((e) => !out.includes(e));
      if (to.length > 0) {
        const m = secondApprovalEmail({ person: o.person, email: o.email, siteName: o.siteName, by: o.by?.name ?? null, consoleUrl });
        await afterCommit(() => sendMail({ to, subject: m.subject, html: m.html, text: m.text }));
      }
    }
    await postWebhook(secondApprovalEvent({ person: o.person, email: o.email, site: o.siteName, by: o.by?.name ?? null, consoleUrl }));
    await pushToCapability("approve_grants", {
      title: o.by ? "One more approval needed" : "Two approvals needed",
      body: `${o.person}: ${o.siteName}${o.by ? `, approved by ${o.by.name}` : ""}`,
      data: { type: "access_request", grantId: o.grantId, origin: consoleUrl },
      categoryId: "access_request",
    }, [o.userId, ...(o.by ? [o.by.id] : [])]);
  } catch {
    // Best effort.
  }
}

/** Saves the resource's switch, when the request names it, and logs a change on its own line. */
export async function setTwoApprovals(req: NextRequest, siteId: string, value: unknown): Promise<void> {
  if (typeof value !== "boolean") return;
  const r = await db.site.updateMany({ where: { id: siteId, twoApprovals: !value }, data: { twoApprovals: value } });
  if (r.count === 0) return;
  const [who, site] = await Promise.all([getCurrentUser(), db.site.findUnique({ where: { id: siteId }, select: { name: true } })]);
  await recordAdminAction({
    actor: { id: who?.id ?? "system", email: who?.email ?? null }, action: "resource.two_approvals", targetType: "resource", targetId: siteId,
    summary: value ? `Access to "${site?.name}" now needs two approvals` : `Access to "${site?.name}" no longer needs two approvals`,
    metadata: { twoApprovals: value }, clientIp: clientIp(req.headers) ?? null,
  });
}
