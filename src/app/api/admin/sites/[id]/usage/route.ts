import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import { can } from "@/lib/auth/roles";
import { db } from "@/lib/db";
import { recordAdminAction } from "@/lib/audit/admin";
import { clientIp } from "@/lib/request-ip";
import { withTenantRoute } from "@/lib/tenant/request";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";
import { callConnector, directoriesForRotation } from "@/lib/vault/rotation";
import { acceptUsage, USAGE_MIN_CONNECTOR } from "@/lib/vault/usage";
import { accountDomain, otherServers, USAGE_SITE_SELECT, usageReader, WHY_NO_ACCOUNT } from "@/lib/vault/usage-servers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SELECT = {
  ...USAGE_SITE_SELECT,
  vaultCredential: { select: { protocol: true, targetHost: true, targetPort: true, username: true, guacParams: true, rotationAccount: true, directoryId: true, reconcileUsername: true, reconcileKind: true, reconcileSeals: true } },
} as const;

const load = (id: string) => db.site.findUnique({ where: { id }, select: SELECT });
type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;
type Ctx = { params: Promise<{ id: string }> };

const refuse = (error: string, status: number, detail?: string) => NextResponse.json({ error, ...(detail ? { detail } : {}) }, { status });

/** The resource with its saved account; an answer when it is not one this can be read for. */
async function windowsSite(id: string): Promise<{ site: Loaded; c: NonNullable<Loaded["vaultCredential"]> } | NextResponse> {
  const site = await load(id);
  const c = site?.vaultCredential;
  if (!site || !c) return refuse("not_found", 404);
  if (c.protocol !== "RDP") return refuse("usage_windows_only", 400, "This can be read on a Windows server reached over remote desktop.");
  return { site, c };
}

const domainFor = async (site: Loaded) => {
  const ids = (site.connectorGroup ? site.connectorGroup.members.map((m) => m.connector) : [site.connector]).map((h) => h.id);
  return accountDomain(site.vaultCredential!, ids, await directoriesForRotation());
};
const NOT_DOMAIN = "Only a domain account whose domain is known can be looked for on other servers. Write it as DOMAIN\\name, or set the resource's domain.";

// The other Windows servers a domain account can be looked for on.
export const GET = withTenantRoute(async (_req: NextRequest, { params }: Ctx) => {
  const u = await getCurrentUser();
  if (!u) return refuse("unauthorized", 401);
  if (!can(u.role, "configure")) return refuse("forbidden", 403);
  const own = await windowsSite((await params).id);
  if (own instanceof NextResponse) return own;
  if (!(await domainFor(own.site))) return refuse("usage_not_domain", 400, NOT_DOMAIN);
  const sites = await db.site.findMany({ where: { vaultCredential: { protocol: "RDP" } }, select: SELECT });
  return NextResponse.json({ servers: otherServers(own.site, sites) });
});

// What on a Windows resource's server signs in with a saved password: read
// through the resource's administrator account. Read-only, and not stored: the
// answer is as old as the click. With {"server": id} the resource's account is
// looked for on that other resource's server, through that one's own
// administrator account.
export const POST = withTenantRoute(async (req: NextRequest, { params }: Ctx) => {
  const u = await getCurrentUser();
  if (!u) return refuse("unauthorized", 401);
  if (!can(u.role, "configure")) return refuse("forbidden", 403);
  const { id } = await params;
  const own = await windowsSite(id);
  if (own instanceof NextResponse) return own;
  const body = (await req.json().catch(() => null)) as { server?: unknown } | null;
  const server = typeof body?.server === "string" ? body.server : null;
  const at = server ? await windowsSite(server) : own;
  if (at instanceof NextResponse) return at;
  const set = (own.c.guacParams as { domain?: unknown } | null)?.domain;
  const domain = server ? await domainFor(own.site) : typeof set === "string" && set.trim() ? set.trim() : null;
  if (server && !domain) return refuse("usage_not_domain", 400, NOT_DOMAIN);
  const reader = usageReader(at.site);
  if ("why" in reader) {
    return reader.why === WHY_NO_ACCOUNT
      ? refuse("usage_needs_account", 409, "Add the server's administrator account in Administrator rights during sessions first.")
      : refuse("usage_waiting", 409, `Needs an online connector on ${USAGE_MIN_CONNECTOR} or later that holds the administrator account.`);
  }
  const host = at.c.targetHost, port = String(at.c.targetPort);
  const ans = await callConnector(reader.connectorId, {
    op: "usage", method: "windows", host, port, username: own.c.username,
    ...(domain ? { domain } : {}),
    reconcile: { host, port, username: at.c.reconcileUsername, sealed: reader.sealed, secretKey: at.c.reconcileKind === "KEY" },
  } as Record<string, unknown>);
  if (ans.error || ans.outcome !== "ok") return refuse("usage_failed", 502, ans.error ?? "The connector could not read the server.");
  const report = acceptUsage(ans as { uses?: unknown; unread?: unknown });
  const mine = report.uses.filter((x) => x.mine).length;
  await recordAdminAction({ actor: { id: u.id, email: u.email }, action: "resource.usage_scan", targetType: "resource", targetId: id, summary: `Looked up what on ${host} uses a saved account password from "${own.site.name}" (${mine} for ${own.c.username}, ${report.uses.length} in all)`, clientIp: clientIp(req.headers) ?? null });
  // On another server only this account was asked about.
  return NextResponse.json({ ...report, ...(server ? { uses: report.uses.filter((x) => x.mine) } : {}), account: own.c.username, host });
}, { budgetMs: SLOW_SCOPE_BUDGET_MS });
