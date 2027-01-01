import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/secure-compare";
import { recordCronRun } from "@/lib/cron/heartbeat";
import { forEachTenantId, inTenant } from "@/lib/cron/for-each-tenant";
import { runReviewPass } from "@/lib/review/store";
import { endingMails, endingNotTold } from "@/lib/access/ending";
import { sendMail } from "@/lib/email/mailer";
import { accessReviewEmail } from "@/lib/email/templates";
import { pushToCapability } from "@/lib/mobile/push";
import { SLOW_SCOPE_BUDGET_MS, withTenant } from "@/lib/tenant/scope";
import { workspaceTimeZone } from "@/lib/settings/timezone";
import { formatWorkspaceTime } from "@/lib/time/display";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function cronAuthorized(req: NextRequest): boolean {
  const s = process.env.CRON_SECRET;
  return !!s && timingSafeEqualStr(req.headers.get("authorization"), `Bearer ${s}`);
}

// Hourly: opens scheduled access reviews, closes the ones past due (applying
// their decisions), and reminds reviewers a week and a day before. Mail and
// push go out after each tenant's scope closes. The same pass tells people
// whose access ends within a day, where the workspace turned that on: it runs
// hourly on every installation, and a job of its own would need a new scheduler file.
export async function POST(req: NextRequest) {
  if (!cronAuthorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const results = await forEachTenantId(async (tenantId) => {
    // The deadline is written in the workspace's zone (UTC, labelled, when it has none).
    const run = async () => { await recordCronRun("access-reviews"); const p = await runReviewPass(); const ending = await endingMails(); return { ...p, ending, zone: (await workspaceTimeZone().catch(() => null)) ?? "UTC" }; };
    const pass = await (tenantId === null ? run() : withTenant(tenantId, run, { budgetMs: SLOW_SCOPE_BUDGET_MS }));
    for (const m of pass.mail) {
      const dueText = formatWorkspaceTime(m.due, "datetime", pass.zone);
      const e = accessReviewEmail({ kind: m.kind, name: m.name, dueText, pending: m.pending, url: m.url });
      if (m.to.length) await sendMail({ to: m.to, subject: e.subject, html: e.html, text: e.text }).catch(() => undefined);
      await inTenant(tenantId, () => pushToCapability("approve_grants", { title: e.subject, body: `${m.pending} grant${m.pending === 1 ? "" : "s"} to review`, data: { type: "access_review", url: m.url } })).catch(() => undefined);
    }
    for (const m of pass.ending) {
      const r = await sendMail({ to: m.to, subject: m.subject, html: m.html, text: m.text }).catch(() => ({ sent: false }));
      if (!r.sent) await inTenant(tenantId, () => endingNotTold(m)).catch(() => undefined);
    }
    return { opened: pass.opened, closed: pass.closed, mailed: pass.mail.length, ending: pass.ending.length };
  });
  return NextResponse.json(results.length === 1 ? results[0] : { results });
}
