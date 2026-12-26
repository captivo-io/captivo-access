import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { can } from "@/lib/auth/roles";
import { db } from "@/lib/db";
import { currentTenantId } from "@/lib/tenant/context";
import { encrypt } from "@/lib/crypto";
import { withTenantRoute } from "@/lib/tenant/request";

export const POST = withTenantRoute(async (req: NextRequest) => {
  const admin = await getCurrentUser();
  if (!admin) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!can(admin.role, "configure")) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const host = typeof b.host === "string" ? b.host.trim() : "";
  const port = typeof b.port === "number" ? b.port : Number(b.port);
  const secure = b.secure === true;
  const username = typeof b.username === "string" ? b.username.trim() : "";
  const password = typeof b.password === "string" ? b.password : "";
  const fromName = typeof b.fromName === "string" ? b.fromName.trim() : "";
  const fromEmail = typeof b.fromEmail === "string" ? b.fromEmail.trim() : "";
  const enabled = b.enabled === true;

  if (!host || !Number.isFinite(port) || port <= 0 || !fromEmail) {
    return NextResponse.json({ error: "host_port_from_required" }, { status: 400 });
  }

  const existing = await db.smtpConfig.findUnique({ where: { tenantId: currentTenantId() }, select: { password: true, host: true, port: true, username: true } });
  // Blank password on save = keep the stored one, for the server it was entered
  // for: a changed address must not be handed somebody else's password.
  const sameServer = existing && existing.host.toLowerCase() === host.toLowerCase() && existing.port === port && existing.username === username;
  if (existing && !password && !sameServer) return NextResponse.json({ error: "password_again" }, { status: 400 });
  const encPassword = password ? encrypt(password) : existing?.password ?? "";
  if (!encPassword) return NextResponse.json({ error: "password_required" }, { status: 400 });

  const data = { host, port, secure, username, password: encPassword, fromName, fromEmail, enabled };
  await db.smtpConfig.upsert({ where: { tenantId: currentTenantId() }, create: { tenantId: currentTenantId(), ...data }, update: data });
  await recordAdminAction({
    actor: { id: admin.id, email: admin.email },
    action: "config.smtp_update",
    summary: "Updated SMTP settings",
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});
