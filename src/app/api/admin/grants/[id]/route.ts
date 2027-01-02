import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { endMovedEarlier, hoursChanged } from "@/lib/access/grants";
import { grantEndsAtError, grantCapError } from "@/lib/access/grant-edit";
import { resolvedMaxGrantDays } from "@/lib/settings/platform";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { withTenantRoute } from "@/lib/tenant/request";
import { validateSchedule, type Schedule } from "@/lib/access/schedule";
import { validCheckoutMinutes } from "@/lib/vault/checkout-limits";
import { givesMore, type GrantTerms } from "@/lib/access/two-approvals";

const NOTE_MAX = 500;

export const PATCH = withTenantRoute(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const admin = await getCurrentUser();
  if (!admin) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!can(admin.role, "configure")) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { id } = await ctx.params;

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const hasEndsAt = typeof body.endsAt === "string" && body.endsAt.trim() !== "";
  const hasNote = "note" in body; // note may be intentionally cleared to ""
  const hasCheckout = typeof body.passwordCheckout === "boolean";
  const hasStartsAt = typeof body.startsAt === "string" && body.startsAt.trim() !== "";
  const hasSchedule = "schedule" in body; // null clears the recurring hours
  if (!hasEndsAt && !hasNote && !hasCheckout && !hasStartsAt && !hasSchedule) return NextResponse.json({ error: "nothing_to_update" }, { status: 400 });

  const grant = await db.accessGrant.findUnique({ where: { id }, select: { status: true, startsAt: true, endsAt: true, schedule: true, approvedAt: true, requiresApproval: true, checkoutDenied: true, checkoutMinutes: true, firstApprovedAt: true, site: { select: { twoApprovals: true } } } });
  if (!grant) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (grant.status !== "ACTIVE") return NextResponse.json({ error: "not_active" }, { status: 409 });

  const data: { firstApprovedAt?: null; firstApprovedById?: null; startsAt?: Date; endsAt?: Date; schedule?: Schedule | typeof Prisma.DbNull; note?: string | null; checkoutDenied?: boolean; checkoutMinutes?: number | null } = {};
  const now = new Date();
  // The start can move only while it is still ahead: a grant that already began
  // has been used, and moving its start would rewrite what the log shows.
  let startsAt = grant.startsAt;
  if (hasStartsAt) {
    if (grant.startsAt && grant.startsAt <= now) return NextResponse.json({ error: "already_started" }, { status: 409 });
    const moved = new Date((body.startsAt as string).trim());
    if (Number.isNaN(moved.getTime())) return NextResponse.json({ error: "invalid_starts_at" }, { status: 400 });
    if (moved <= now) return NextResponse.json({ error: "starts_at_in_past" }, { status: 400 });
    startsAt = moved;
    data.startsAt = moved;
  }
  if (hasStartsAt || hasEndsAt) {
    const endsAt = hasEndsAt ? new Date((body.endsAt as string).trim()) : grant.endsAt;
    if (endsAt) {
      const err = hasEndsAt ? grantEndsAtError(endsAt, startsAt, now) : endsAt <= (startsAt as Date) ? "ends_at_before_start" : null;
      if (err) return NextResponse.json({ error: err }, { status: 400 });
    }
    const capErr = grantCapError(startsAt, endsAt, now, await resolvedMaxGrantDays());
    if (capErr) return NextResponse.json({ error: capErr }, { status: 400 });
    if (hasEndsAt && endsAt) data.endsAt = endsAt;
  }
  if (hasSchedule) {
    if (body.schedule === null) data.schedule = Prisma.DbNull;
    else {
      const v = validateSchedule(body.schedule);
      if (!v.ok) return NextResponse.json({ error: "invalid_schedule" }, { status: 400 });
      data.schedule = v.schedule;
    }
  }
  if (hasNote) {
    if (typeof body.note !== "string") return NextResponse.json({ error: "invalid_note" }, { status: 400 });
    const note = body.note.trim();
    if (note.length > NOTE_MAX) return NextResponse.json({ error: "note_too_long" }, { status: 400 });
    data.note = note || null;
  }

  if (hasCheckout) {
    const on = body.passwordCheckout === true;
    const minutes = on && body.checkoutMinutes != null ? validCheckoutMinutes(body.checkoutMinutes) : null;
    if (on && body.checkoutMinutes != null && minutes === null) return NextResponse.json({ error: "invalid_checkout_minutes" }, { status: 400 });
    data.checkoutDenied = !on;
    data.checkoutMinutes = minutes;
  }

  // Two approvals: what two people approved is not widened by one. While it still
  // waits, a wider window starts the approvals again.
  if (grant.site.twoApprovals && givesMore(grant, { ...data, ...("schedule" in data ? { schedule: data.schedule === Prisma.DbNull ? null : data.schedule } : {}) } as Partial<GrantTerms>)) {
    if (!grant.requiresApproval || grant.approvedAt) return NextResponse.json({ error: "two_approvals" }, { status: 409 });
    data.firstApprovedAt = null;
    data.firstApprovedById = null;
  }

  // Conditional update: only if still ACTIVE, closing the check→write race
  // (mirrors the repo's deleteMany/updateMany idiom). count 0 ⇒ raced to non-active.
  const res = await db.accessGrant.updateMany({ where: { id, status: "ACTIVE", approvedAt: grant.approvedAt }, data });
  if (res.count === 0) return NextResponse.json({ error: "not_active" }, { status: 409 });
  await endMovedEarlier(id, grant.endsAt, data.endsAt, { userId: admin.id });
  if (hasSchedule) await hoursChanged(id, grant.schedule, data.schedule === Prisma.DbNull ? null : (data.schedule as Schedule), { userId: admin.id });
  await recordAdminAction({
    actor: { id: admin.id, email: admin.email },
    action: "grant.update",
    targetType: "grant", targetId: id,
    summary: `Updated access grant ${id}`,
    metadata: { endsAt: data.endsAt ? data.endsAt.toISOString() : undefined, startsAt: data.startsAt ? data.startsAt.toISOString() : undefined, ...(hasSchedule ? { schedule: body.schedule ?? null } : {}), ...(hasCheckout ? { passwordCheckout: !data.checkoutDenied, checkoutMinutes: data.checkoutMinutes ?? null } : {}) },
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});
