import { SignJWT, jwtVerify } from "jose";
import { recordAdminAction } from "@/lib/audit/admin";
import { db } from "@/lib/db";
import { getAdminEmails, sendMail } from "@/lib/email/mailer";
import { notRecognizedEmail } from "@/lib/email/templates";
import { revokeTickets } from "@/lib/gateway/ticket-revoke";
import { pushToCapability } from "@/lib/mobile/push";
import { postWebhook } from "@/lib/notifications/webhook";
import { notRecognizedEvent } from "@/lib/notifications/webhook-body";
import { workspaceTimeZone } from "@/lib/settings/timezone";
import { consoleBaseUrl } from "@/lib/tenant/console-url";
import { afterCommit, currentTenantId } from "@/lib/tenant/context";
import { formatWorkspaceTime } from "@/lib/time/display";

/**
 * "This was not me": the link in the mail a person gets about a connection
 * unlike their own earlier ones (unusual-tell.ts). Whoever holds it can end
 * that person's sessions and sign-ins and tell the admins, nothing else, so it
 * needs no sign-in: the person may not be at a device that has one.
 */
const PURPOSE = "not-me";
export const NOT_RECOGNIZED = "access.not_recognized";
export const NOT_ME_DAYS = 7;

function secret(): Uint8Array {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET is required");
  return new TextEncoder().encode(s);
}

/** For the connection `seq` of the workspace's access log. */
export function notMeToken(userId: string, seq: bigint): Promise<string> {
  return new SignJWT({ purpose: PURPOSE, userId, seq: String(seq), tenantId: currentTenantId() })
    .setProtectedHeader({ alg: "HS256" }).setExpirationTime(`${NOT_ME_DAYS}d`).sign(secret());
}

export interface NotMe {
  user: { id: string; email: string; name: string | null };
  site: string; siteId: string | null; ip: string | null; when: string; seq: string;
  /** It was reported before. */
  done: boolean;
}

/** What a link stands for; null when it is unknown, expired or of another workspace. */
export async function readNotMe(token: string): Promise<NotMe | null> {
  let userId: string, seq: string;
  try {
    const { payload } = await jwtVerify(token, secret(), { algorithms: ["HS256"] });
    if (payload.purpose !== PURPOSE || payload.tenantId !== currentTenantId()) return null;
    if (typeof payload.userId !== "string" || typeof payload.seq !== "string") return null;
    ({ userId, seq } = payload as { userId: string; seq: string });
  } catch {
    return null;
  }
  const row = await db.auditEvent.findFirst({
    where: { userId, seq: BigInt(seq) }, select: { timestamp: true, clientIp: true, siteId: true, siteName: true },
  });
  const user = row && await db.user.findFirst({ where: { id: userId }, select: { id: true, email: true, name: true } });
  if (!row || !user) return null;
  const done = await db.adminAuditEvent.findFirst({ where: { action: NOT_RECOGNIZED, targetId: userId, metadata: { path: ["seq"], equals: seq } }, select: { id: true } });
  const when = formatWorkspaceTime(row.timestamp, "datetime", (await workspaceTimeZone()) ?? "UTC");
  return { user, site: row.siteName ?? "a deleted resource", siteId: row.siteId, ip: row.clientIp, when, seq, done: !!done };
}

/** Ends everything the person has open and tells the admins. Once per connection. */
export async function reportNotMe(n: NotMe, from: string | null): Promise<void> {
  if (n.done) return;
  const person = n.user.name || n.user.email;
  await db.session.deleteMany({ where: { userId: n.user.id } });
  // After the sign-ins are gone for good, so that nothing connects again with one.
  await afterCommit(() => revokeTickets({ userIds: [n.user.id] }, "session_ended"));
  await recordAdminAction({
    actor: { id: n.user.id, email: n.user.email }, action: NOT_RECOGNIZED, targetType: "user", targetId: n.user.id,
    summary: `${person} says the connection to "${n.site}"${n.ip ? ` from ${n.ip}` : ""} (${n.when}) was not them. Their sessions and sign-ins were ended.`,
    metadata: { siteId: n.siteId, seq: n.seq, ip: n.ip }, clientIp: from,
  });
  await db.notification.create({ data: { type: "access_not_recognized", siteId: n.siteId, siteName: n.site, detail: `${person} says the connection${n.ip ? ` from ${n.ip}` : ""} (${n.when}) was not them. Their sessions and sign-ins were ended.` } });
  const consoleUrl = await consoleBaseUrl();
  const o = { person, email: n.user.email, site: n.site, ip: n.ip, when: n.when, consoleUrl };
  const to = await getAdminEmails();
  if (to.length > 0) {
    const m = notRecognizedEmail(o);
    await afterCommit(() => sendMail({ to, subject: m.subject, html: m.html, text: m.text }));
  }
  await postWebhook(notRecognizedEvent(o));
  await pushToCapability("read_console", { title: "Not recognized", body: `${person} says the connection to ${n.site} was not them.`, data: { type: "access_not_recognized", siteId: n.siteId ?? "", origin: consoleUrl } });
}
