import { db } from "@/lib/db";
import type { AuditInput } from "@/lib/audit/append";
import { recordAdminAction } from "@/lib/audit/admin";
import { getAdminEmails, sendMail } from "@/lib/email/mailer";
import { unusualAccessEmail, wasItYouEmail } from "@/lib/email/templates";
import { postWebhook } from "@/lib/notifications/webhook";
import { unusualEvent } from "@/lib/notifications/webhook-body";
import { pushToCapability } from "@/lib/mobile/push";
import { getPlatformSettings } from "@/lib/settings/platform";
import { workspaceTimeZone } from "@/lib/settings/timezone";
import { consoleBaseUrl } from "@/lib/tenant/console-url";
import { afterCommit } from "@/lib/tenant/context";
import { withTenant } from "@/lib/tenant/scope";
import { formatWorkspaceTime } from "@/lib/time/display";
import { NOT_ME_DAYS, NOT_RECOGNIZED, notMeToken } from "./not-me";
import { LOOK_BACK_DAYS, ownOnly, unusual, unusualText, type Opened } from "./unusual";

const OPEN = { decision: "ALLOW" as const, reason: { startsWith: "session_open" } };
/** Enough to find a usual network and hour for nearly everybody, without reading 90 days each time. */
const RECENT = 200, MOST = 5000;
/** The data plane sends again what it could not deliver; older news than this is no alarm. */
const STALE_MS = 24 * 3_600_000;

export const openings = (events: AuditInput[]): AuditInput[] =>
  events.filter((e) => e.userId && e.siteId && e.timestamp && e.decision === "ALLOW" && e.reason?.startsWith("session_open"));

/**
 * Tells the admins about connections that are unlike the person's own earlier
 * ones, where the workspace turned that on. Runs after the access log is
 * written and decides nothing: the connection goes on. Not awaited by the log.
 */
export async function tellUnusual(tenantId: string | null, events: AuditInput[], now = new Date()): Promise<void> {
  for (const e of openings(events)) {
    if (now.getTime() - new Date(e.timestamp!).getTime() > STALE_MS) continue;
    try {
      await (tenantId ? withTenant(tenantId, () => check(e)) : check(e));
    } catch (err) {
      console.error("access: looking for unusual access failed", err);
    }
  }
}

async function check(e: AuditInput): Promise<void> {
  if ((await getPlatformSettings()).notifyUnusualAccess !== true) return;
  // Agents run on machines that come and go, and support has its own record.
  const person = await db.user.findFirst({ where: { id: e.userId!, role: { not: "PLATFORM" }, agentTokens: { none: {} } }, select: { id: true, name: true, email: true } });
  const row = person && await db.auditEvent.findFirst({
    where: { userId: person.id, siteId: e.siteId!, timestamp: new Date(e.timestamp!), ...OPEN },
    orderBy: { seq: "desc" }, select: { seq: true, timestamp: true, clientIp: true, siteId: true, siteName: true },
  });
  if (!row) return;
  const zone = (await workspaceTimeZone()) ?? "UTC";
  const mine: Opened = { at: row.timestamp, ip: row.clientIp };
  // Before this one in the log: of two at the same moment only the first is new.
  const before = async (take: number) => (await db.auditEvent.findMany({
    where: { userId: person.id, seq: { lt: row.seq }, timestamp: { gte: new Date(row.timestamp.getTime() - LOOK_BACK_DAYS * 86_400_000) }, ...OPEN },
    orderBy: { timestamp: "desc" }, take, select: { timestamp: true, clientIp: true, siteId: true },
  })).map((r) => ({ at: r.timestamp, ip: r.clientIp, siteId: r.siteId }));
  const denied = (await db.adminAuditEvent.findMany({
    where: { action: NOT_RECOGNIZED, targetId: person.id, timestamp: { gte: new Date(row.timestamp.getTime() - LOOK_BACK_DAYS * 86_400_000) } },
    take: 100, orderBy: { seq: "desc" }, select: { timestamp: true, metadata: true },
  })).map((d) => ({ at: d.timestamp, ip: (d.metadata as { ip?: string | null } | null)?.ip ?? null }));
  const recent = await before(RECENT);
  let past = ownOnly(recent, denied);
  if (recent.length === RECENT && unusual(mine, past, zone).length > 0) past = ownOnly(await before(MOST), denied);
  const what = unusual(mine, past, zone);
  if (what.length === 0) return;

  const site = row.siteName ?? "a deleted resource";
  const name = person.name || person.email;
  const why = unusualText(what, !past.some((p) => p.siteId === row.siteId));
  const consoleUrl = await consoleBaseUrl();
  const o = { person: name, email: person.email, site, ip: row.clientIp, when: formatWorkspaceTime(row.timestamp, "datetime", zone), why, consoleUrl };
  await db.notification.create({ data: { type: "unusual_access", siteId: row.siteId, siteName: site, detail: `${name}${row.clientIp ? ` from ${row.clientIp}` : ""}. ${why.join(" ")}` } });
  await recordAdminAction({
    actor: { id: "system", email: null }, action: "access.unusual", targetType: "user", targetId: person.id,
    summary: `Unusual access: ${name} connected to "${site}"${row.clientIp ? ` from ${row.clientIp}` : ""}. ${why.join(" ")}`,
    metadata: { siteId: row.siteId, unusual: what, seq: String(row.seq) }, clientIp: row.clientIp,
  });
  const to = await getAdminEmails();
  if (to.length > 0) {
    const m = unusualAccessEmail(o);
    await afterCommit(() => sendMail({ to, subject: m.subject, html: m.html, text: m.text }));
  }
  if ((await getPlatformSettings()).notifyUnusualPerson === true && consoleUrl) {
    const link = `${consoleUrl}/not-me/${await notMeToken(person.id, row.seq)}`;
    const m = wasItYouEmail({ site, ip: row.clientIp, when: o.when, network: what.includes("network"), hour: what.includes("hour"), link, days: NOT_ME_DAYS });
    await afterCommit(() => sendMail({ to: person.email, subject: m.subject, html: m.html, text: m.text }));
  }
  await postWebhook(unusualEvent(o));
  await pushToCapability("read_console", { title: "Unusual access", body: `${name}: ${site}${row.clientIp ? `, from ${row.clientIp}` : ""}`, data: { type: "unusual_access", siteId: row.siteId ?? "", origin: consoleUrl } });
}
