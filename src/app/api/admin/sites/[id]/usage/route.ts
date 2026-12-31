import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";
import { db } from "@/lib/db";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { withTenantRoute } from "@/lib/tenant/request";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";
import { compareSemver } from "@/lib/updates/semver";
import { callConnector } from "@/lib/vault/rotation";
import { acceptUsage, USAGE_MIN_CONNECTOR } from "@/lib/vault/usage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const holder = { select: { id: true, status: true, version: true, vaultPublicKey: true } } as const;

// What on a Windows resource's server signs in with a saved password: read
// through the resource's administrator account. Read-only, and not stored: the
// answer is as old as the click.
export const POST = withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const u = await getCurrentUser();
  if (!u) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!can(u.role, "configure")) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { id } = await params;
  const site = await db.site.findUnique({
    where: { id },
    select: {
      name: true,
      connector: holder,
      connectorGroup: { select: { members: { orderBy: { createdAt: "asc" }, select: { connector: holder } } } },
      vaultCredential: { select: { protocol: true, targetHost: true, targetPort: true, username: true, guacParams: true, reconcileUsername: true, reconcileKind: true, reconcileSeals: true } },
    },
  });
  const c = site?.vaultCredential;
  if (!site || !c) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (c.protocol !== "RDP") return NextResponse.json({ error: "usage_windows_only", detail: "This can be read on a Windows server reached over remote desktop." }, { status: 400 });
  const seals = c.reconcileSeals && typeof c.reconcileSeals === "object" && !Array.isArray(c.reconcileSeals) ? (c.reconcileSeals as Record<string, string>) : {};
  if (!c.reconcileUsername || Object.keys(seals).length === 0) return NextResponse.json({ error: "usage_needs_account", detail: "Add the server's administrator account in Administrator rights during sessions first." }, { status: 409 });
  const pick = (site.connectorGroup ? site.connectorGroup.members.map((m) => m.connector) : [site.connector])
    .find((h) => h.status === "ONLINE" && h.vaultPublicKey && seals[h.vaultPublicKey] && h.version && compareSemver(h.version, USAGE_MIN_CONNECTOR) !== -1);
  if (!pick) return NextResponse.json({ error: "usage_waiting", detail: `Needs an online connector on ${USAGE_MIN_CONNECTOR} or later that holds the administrator account.` }, { status: 409 });
  const port = String(c.targetPort);
  const domain = (c.guacParams as { domain?: unknown } | null)?.domain;
  const ans = await callConnector(pick.id, {
    op: "usage", method: "windows", host: c.targetHost, port, username: c.username,
    ...(typeof domain === "string" && domain.trim() ? { domain: domain.trim() } : {}),
    reconcile: { host: c.targetHost, port, username: c.reconcileUsername, sealed: seals[pick.vaultPublicKey!], secretKey: c.reconcileKind === "KEY" },
  } as Record<string, unknown>);
  if (ans.error || ans.outcome !== "ok") return NextResponse.json({ error: "usage_failed", detail: ans.error ?? "The connector could not read the server." }, { status: 502 });
  const report = acceptUsage(ans as { uses?: unknown; unread?: unknown });
  const mine = report.uses.filter((x) => x.mine).length;
  await recordAdminAction({ actor: { id: u.id, email: u.email }, action: "resource.usage_scan", targetType: "resource", targetId: id, summary: `Looked up what on ${c.targetHost} uses a saved account password from "${site.name}" (${mine} for ${c.username}, ${report.uses.length} in all)`, clientIp: clientIp(req.headers) ?? null });
  return NextResponse.json({ ...report, account: c.username, host: c.targetHost });
}, { budgetMs: SLOW_SCOPE_BUDGET_MS });
