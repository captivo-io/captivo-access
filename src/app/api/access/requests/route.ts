import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { db } from "@/lib/db";
import { createAccessRequest, listUserGrants } from "@/lib/access/grants";
import { classifyGrant } from "@/lib/access/evaluate";
import { canExtend } from "@/lib/access/extend";
import { parseSchedule, validateSchedule, type Schedule } from "@/lib/access/schedule";
import { grantCapError } from "@/lib/access/grant-edit";
import { resolvedMaxGrantDays, resolvedRequireRequestJustification } from "@/lib/settings/platform";
import { sendMail, getAdminEmails } from "@/lib/email/mailer";
import { approvalRequestEmail } from "@/lib/email/templates";
import { notifyEmailEnabled } from "@/lib/notifications/gate";
import { withTenantRoute } from "@/lib/tenant/request";
import { consoleBaseUrl } from "@/lib/tenant/console-url";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";
import { pushToCapability } from "@/lib/mobile/push";
import { postWebhook } from "@/lib/notifications/webhook";
import { requestEvent } from "@/lib/notifications/webhook-body";
import { gateTicket } from "@/lib/ticketing/system";
import { ticketApprovalAudit } from "@/lib/ticketing/audit";
import { accessDecisionEmail } from "@/lib/email/templates";
import { workspaceTimeZone } from "@/lib/settings/timezone";
import { formatWorkspaceTime } from "@/lib/time/display";
import { workspaceView } from "@/lib/mobile/views";
import { afterCommit } from "@/lib/tenant/context";

function parseDate(value: unknown): { ok: true; value: Date | null } | { ok: false } {
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { ok: false };
  return { ok: true, value: d };
}

export const POST = withTenantRoute(async (req: NextRequest) => {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const siteId = typeof body.siteId === "string" ? body.siteId.trim() : "";
  if (!siteId) return NextResponse.json({ error: "site_required" }, { status: 400 });

  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (!note && (await resolvedRequireRequestJustification())) {
    return NextResponse.json({ error: "note_required" }, { status: 400 });
  }

  // More time on access the person has: it starts where that ends and keeps its hours.
  const mine = await listUserGrants(user.id);
  let extended: (typeof mine)[number] | null = null;
  if (body.extend !== undefined) {
    const asGrant = (g: (typeof mine)[number]) => ({ ...g, siteId: g.site.id });
    const g = mine.find((x) => x.id === body.extend && x.site.id === siteId);
    if (!g || !canExtend(asGrant(g), mine.map(asGrant), new Date())) return NextResponse.json({ error: "cannot_extend" }, { status: 409 });
    extended = g;
  }

  const startsAt = extended ? { ok: true as const, value: extended.endsAt } : parseDate(body.startsAt);
  const endsAt = parseDate(body.endsAt);
  if (!startsAt.ok || !endsAt.ok) return NextResponse.json({ error: "invalid_date" }, { status: 400 });
  if (startsAt.value && endsAt.value && startsAt.value > endsAt.value) {
    return NextResponse.json({ error: "invalid_date" }, { status: 400 });
  }
  if (extended && (!endsAt.value || endsAt.value <= extended.endsAt!)) return NextResponse.json({ error: "invalid_date" }, { status: 400 });

  const capErr = grantCapError(startsAt.value, endsAt.value, new Date(), await resolvedMaxGrantDays());
  if (capErr) return NextResponse.json({ error: capErr }, { status: 400 });

  let schedule: Schedule | null = null;
  if (extended) {
    schedule = extended.schedule == null ? null : parseSchedule(extended.schedule);
    if (extended.schedule != null && !schedule) return NextResponse.json({ error: "cannot_extend" }, { status: 409 });
  } else if (body.schedule !== undefined && body.schedule !== null) {
    const v = validateSchedule(body.schedule);
    if (!v.ok) return NextResponse.json({ error: "invalid_schedule" }, { status: 400 });
    schedule = v.schedule;
  }

  const site = await db.site.findUnique({ where: { id: siteId }, select: { id: true, name: true, ticketMode: true, twoApprovals: true } });
  if (!site) return NextResponse.json({ error: "invalid_site" }, { status: 400 });

  // Guard against requesting a site the user already holds (active/upcoming/pending/
  // off-hours) — the picker hides these, but block a direct API call too.
  const held = !extended && mine.some(
    (g) => g.site.id === siteId && !["revoked", "denied", "expired"].includes(classifyGrant(g, new Date())),
  );
  if (held) return NextResponse.json({ error: "already_have_access" }, { status: 409 });

  // The ticket, when the resource asks for one (or one was given): checked in
  // the workspace's ticket system, the times fitted into its change window.
  const ws = await workspaceView().catch(() => ({ slug: null as string | null }));
  const gate = await gateTicket({
    ref: body.ticket, sites: [site], who: { email: user.email, name: user.name },
    startsAt: startsAt.value, endsAt: endsAt.value, workspace: ws.slug ?? "default",
  });
  if (!gate.ok) return NextResponse.json({ error: gate.error, message: gate.message }, { status: gate.status });
  if (gate.startsAt && gate.endsAt && gate.startsAt >= gate.endsAt) {
    return NextResponse.json({ error: "ticket_window_over", message: "The ticket's change window ends before the access would start." }, { status: 400 });
  }

  // Two approvals are two people here: an approved ticket does not stand in for them.
  const byTicket = gate.approvedByTicket && !site.twoApprovals;
  const result = await createAccessRequest({
    userId: user.id,
    siteId,
    startsAt: gate.startsAt,
    endsAt: gate.endsAt,
    note,
    schedule,
    ticket: gate.ticket,
    approvedByTicket: byTicket,
    extend: extended ? { id: extended.id, endsAt: extended.endsAt! } : null,
  });
  if (!result.ok) return NextResponse.json({ error: result.reason }, { status: 409 });

  const window = { startsAt: gate.startsAt?.toISOString() ?? null, endsAt: gate.endsAt?.toISOString() ?? null, clamped: gate.clamped };
  if (byTicket && gate.ticket) {
    // Approved where the change was approved: no second approval here.
    await ticketApprovalAudit(result.id, gate.ticket.ticketRef, gate.system, `${user.name ?? user.email} → ${site.name}`);
    if (await notifyEmailEnabled("access_decisions")) {
      try {
        const m = accessDecisionEmail({ decision: "approved", siteName: site.name, consoleUrl: await consoleBaseUrl() });
        await afterCommit(() => sendMail({ to: user.email, subject: m.subject, html: m.html, text: m.text }));
      } catch {
        // Best-effort.
      }
    }
    return NextResponse.json({ id: result.id, approved: true, system: gate.system, ...window }, { status: 201 });
  }

  if (await notifyEmailEnabled("access_requests")) {
    try {
      const admins = await getAdminEmails();
      if (admins.length > 0) {
        const m = approvalRequestEmail({
          vendorName: user.name,
          vendorEmail: user.email,
          siteName: site.name,
          ticket: gate.ticket ? { ref: gate.ticket.ticketRef, verified: gate.ticket.ticketVerified } : null,
          moreTime: extended ? { endsText: formatWorkspaceTime(extended.endsAt!, "datetime", (await workspaceTimeZone().catch(() => null)) ?? "UTC") } : null,
          consoleUrl: await consoleBaseUrl(),
        });
        await afterCommit(() => sendMail({ to: admins, subject: m.subject, html: m.html, text: m.text }));
      }
    } catch {
      // Best-effort: notifying admins must never fail the request.
    }
  }

  await postWebhook(requestEvent({
    person: user.name ?? user.email, email: user.email, site: site.name, reason: note, ticket: gate.ticket?.ticketRef, moreTime: !!extended, consoleUrl: await consoleBaseUrl(),
  }));

  // Not behind the e-mail toggle: that switch is for mail, and the app's own
  // notification setting lives on the phone.
  try {
    await pushToCapability("approve_grants", {
      title: extended ? "More time asked for" : "Access request",
      body: `${user.name} asks for ${extended ? "more time on " : ""}${site.name}${gate.ticket ? ` (${gate.ticket.ticketRef})` : ""}`,
      data: { type: "access_request", grantId: result.id, origin: await consoleBaseUrl() },
      // Approve / Deny buttons on the notification (Captivo Admin 1.4.0+; older apps show it plain).
      categoryId: "access_request",
    });
  } catch {
    // Best-effort: a push never decides anything.
  }

  return NextResponse.json({ id: result.id, approved: false, unverified: gate.unverified, ...window }, { status: 201 });
}, { budgetMs: SLOW_SCOPE_BUDGET_MS });
