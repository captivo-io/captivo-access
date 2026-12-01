import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { getDirectory } from "@/lib/directory/config";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { withTenantRoute } from "@/lib/tenant/request";
import { isSealedValue } from "@/lib/vault/seal";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The account password rotation uses to RESET a directory account's password
// (it holds the "Reset password" right): when the account cannot change its
// own (minimum password age, history) or its saved password no longer matches.
// Sealed in the browser for "reconcile,<dc host>,<port>,<user>" to the keys of
// THIS directory's bound connectors only. A seal for any other key is dropped
// here: a connector in another network never holds this account.

type Ctx = { params: Promise<{ id: string }> };

export const PUT = withTenantRoute(async (req: NextRequest, { params }: Ctx) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const dir = await getDirectory((await params).id);
  if (!dir) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const username = typeof b.username === "string" ? b.username.trim() : "";
  if (!username || username.length > 256 || /[\r\n]/.test(username)) return NextResponse.json({ error: "invalid_user" }, { status: 400 });
  if (!dir.host || dir.host !== String(b.host ?? "") || dir.port !== Number(b.port)) return NextResponse.json({ error: "directory_changed" }, { status: 409 });
  const keys = new Set(dir.connectors.filter((c) => c.vaultPublicKey).map((c) => c.vaultPublicKey!));
  const seals: Record<string, string> = {};
  for (const [k, v] of Object.entries((b.seals ?? {}) as Record<string, unknown>)) {
    if (!keys.has(k)) continue;
    if (!isSealedValue(v)) return NextResponse.json({ error: "invalid_sealed_secret" }, { status: 400 });
    seals[k] = v;
  }
  if (Object.keys(seals).length === 0) return NextResponse.json({ error: "vault_key_changed" }, { status: 409 });
  await db.directory.update({ where: { id: dir.id }, data: { resetUsername: username, resetSeals: seals as Prisma.InputJsonValue } });
  await recordAdminAction({
    actor: { id: g.admin.id, email: g.admin.email },
    action: "config.directory_reset_account", targetType: "directory", targetId: dir.id,
    summary: `Set the password reset account for rotation in ${dir.name} to ${username}`,
    metadata: { connectorIds: dir.connectors.filter((c) => c.vaultPublicKey && seals[c.vaultPublicKey]).map((c) => c.id) },
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});

export const DELETE = withTenantRoute(async (req: NextRequest, { params }: Ctx) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const dir = await getDirectory((await params).id);
  if (!dir) return NextResponse.json({ error: "not_found" }, { status: 404 });
  await db.directory.update({ where: { id: dir.id }, data: { resetUsername: "", resetSeals: Prisma.DbNull } });
  await recordAdminAction({
    actor: { id: g.admin.id, email: g.admin.email },
    action: "config.directory_reset_account", targetType: "directory", targetId: dir.id,
    summary: `Removed the password reset account for rotation from ${dir.name}`,
    clientIp: clientIp(req.headers) ?? null,
  });
  return NextResponse.json({ ok: true });
});
