import { NextResponse } from "next/server";
import { jsonBody, platformRoute } from "@/lib/platform/route";
import { createTenant } from "@/lib/platform/tenants";
import { recordPlatformAction } from "@/lib/platform/audit";
import { SLOW_SCOPE_BUDGET_MS, withTenant } from "@/lib/tenant/scope";
import { inviteEmail } from "@/lib/email/templates";
import { sendMail } from "@/lib/email/mailer";

export const dynamic = "force-dynamic";

/**
 * Provision a tenant and its first admin's invite. The invite is e-mailed
 * through the new tenant's mail path (its own SMTP, or the platform fallback
 * when that is on); the link is always returned too, so the operator can hand
 * it over when no mail went out. Recorded in the platform audit chain and in
 * the new tenant's own.
 */
export const POST = platformRoute(async ({ req, actor, ip }) => {
  const body = await jsonBody(req);
  const name = typeof body.name === "string" ? body.name.slice(0, 120) : "";
  const slug = typeof body.slug === "string" ? body.slug.toLowerCase().trim() : "";
  const adminEmail = typeof body.adminEmail === "string" ? body.adminEmail.trim() : "";
  const adminName = typeof body.adminName === "string" ? body.adminName.slice(0, 100) : undefined;
  const result = await createTenant({ name, slug, adminEmail, adminName });
  let emailed = false;
  try {
    emailed = await withTenant(result.tenant.id, async () => {
      const m = inviteEmail({ name: adminName?.trim() || adminEmail, link: result.inviteUrl });
      return (await sendMail({ to: adminEmail, subject: m.subject, html: m.html, text: m.text })).sent;
    }, { budgetMs: SLOW_SCOPE_BUDGET_MS });
  } catch {
    emailed = false; // the link is in the answer either way
  }
  await recordPlatformAction({
    actor, action: "platform.tenant.create", tenant: { id: result.tenant.id, slug: result.tenant.slug }, clientIp: ip,
    summary: `Created tenant ${result.tenant.slug} and invited ${adminEmail}${emailed ? " (emailed)" : " (link only)"}`,
    metadata: { name: result.tenant.name, adminEmail, emailed },
  });
  return NextResponse.json({ ...result, emailed });
});
