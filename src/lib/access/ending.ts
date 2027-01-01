import { db } from "@/lib/db";
import { accessEndingEmail } from "@/lib/email/templates";
import { notifyEmailEnabled } from "@/lib/notifications/gate";
import { workspaceTimeZone } from "@/lib/settings/timezone";
import { consoleBaseUrl } from "@/lib/tenant/console-url";
import { formatWorkspaceTime } from "@/lib/time/display";
import { tellEnding, TELL_BEFORE_MS } from "./extend";

export interface EndingMail { to: string; subject: string; html: string; text: string }

/**
 * The mails to people whose access ends within a day, one per person. Runs in
 * one workspace's scope; the caller sends them once that scope has closed. Each
 * grant is marked first, so a mail is never sent twice.
 */
export async function endingMails(now = new Date()): Promise<EndingMail[]> {
  if (!(await notifyEmailEnabled("access_ending"))) return [];
  const select = { id: true, userId: true, siteId: true, status: true, startsAt: true, endsAt: true, requiresApproval: true, approvedAt: true, schedule: true, createdAt: true, endingToldFor: true } as const;
  const soon = await db.accessGrant.findMany({
    where: { status: "ACTIVE", endsAt: { gt: now, lte: new Date(now.getTime() + TELL_BEFORE_MS) }, user: { status: "ACTIVE", role: { not: "PLATFORM" }, agentTokens: { none: {} } } },
    select: { ...select, user: { select: { email: true } }, site: { select: { name: true } } },
    orderBy: { endsAt: "asc" },
  });
  if (soon.length === 0) return [];
  const all = await db.accessGrant.findMany({ where: { status: "ACTIVE", userId: { in: [...new Set(soon.map((g) => g.userId))] } }, select });
  const zone = (await workspaceTimeZone().catch(() => null)) ?? "UTC";
  const base = await consoleBaseUrl().catch(() => "");
  const byUser = new Map<string, { site: string; endsText: string }[]>();
  for (const g of soon) {
    if (!tellEnding({ ...g, toldFor: g.endingToldFor }, all.filter((o) => o.userId === g.userId), now)) continue;
    const marked = await db.accessGrant.updateMany({ where: { id: g.id, status: "ACTIVE", endsAt: g.endsAt, endingToldFor: g.endingToldFor }, data: { endingToldFor: g.endsAt } });
    if (marked.count === 0) continue;
    const list = byUser.get(g.user.email) ?? [];
    list.push({ site: g.site.name, endsText: formatWorkspaceTime(g.endsAt!, "datetime", zone) });
    byUser.set(g.user.email, list);
  }
  return [...byUser].map(([to, items]) => ({ to, ...accessEndingEmail({ items, consoleUrl: base }) }));
}
