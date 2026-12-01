import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { listDirectories } from "@/lib/directory/config";
import { directoryResolveTimeoutMs } from "@/lib/connector/dataplane";
import { listGroupMappingsLite } from "@/lib/directory/mappings";
import { computeReconcile } from "@/lib/directory/reconcile";
import { resolveUserDirectory, type Lookup } from "@/lib/directory/resolve";
import { lookupInDirectory } from "@/lib/directory/sync";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { withTenantRoute } from "@/lib/tenant/request";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HOW: Record<string, string> = {
  bound: "the directory this user is bound to",
  domain: "the email's domain belongs to it",
  probe: "the only directory that knows this email",
};

// Dry-run: shows which directory a sign-in would use and what the user WOULD
// get. Never writes. With directoryId, asks that one directory only. Because
// the target user is not being deprovisioned here, the decision is computed
// as if directoryManaged=true so admins can see "would deprovision".
export const POST = withTenantRoute(async (req: NextRequest) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;

  const body = await req.json().catch(() => null);
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  if (!email) return NextResponse.json({ ok: false, error: "Enter an email address." }, { status: 400 });
  const only = typeof body?.directoryId === "string" && body.directoryId ? body.directoryId : null;

  const all = await listDirectories();
  const dirs = only ? all.filter((d) => d.id === only) : all.filter((d) => d.enabled);
  if (dirs.length === 0) return NextResponse.json({ ok: false, error: only ? "That directory no longer exists." : "Turn a directory on and save it first." });

  const user = only ? null : await db.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { directoryId: true } });
  const deadline = Date.now() + 3 * directoryResolveTimeoutMs();
  const lookups = new Map<string, Lookup>();
  const r = await resolveUserDirectory(
    { email, directoryId: user?.directoryId ?? null },
    // A single chosen directory is asked even when it is off: this is a preview.
    dirs.map((d) => (only ? { ...d, enabled: true } : d)),
    async (d) => {
      const l = await lookupInDirectory(all.find((x) => x.id === d.id)!, email, deadline);
      lookups.set(d.id, l);
      return l;
    },
  );
  const name = (id: string) => all.find((d) => d.id === id)?.name ?? id;

  if (r.kind === "unknown") {
    const first = r.errored.map((id) => lookups.get(id)?.error).find(Boolean);
    return NextResponse.json({ ok: false, error: `${r.reason}${first ? `: ${first}` : ""}` });
  }
  if (r.kind === "ambiguous") {
    return NextResponse.json({ ok: true, found: true, ambiguous: true, directories: r.directoryIds.map(name), groups: [], decision: null });
  }
  if (r.kind !== "found") {
    return NextResponse.json({ ok: true, found: false, displayName: null, groups: [], decision: { deprovision: true, role: null, grantSiteIds: [] }, checked: r.kind === "absent" ? r.checked.map(name) : [] });
  }
  const groups = r.lookup.memberOf ?? [];
  const decision = computeReconcile(groups, await listGroupMappingsLite(r.directoryId), { directoryManaged: true });
  return NextResponse.json({
    ok: true,
    found: true,
    displayName: r.lookup.displayName ?? null,
    directory: name(r.directoryId),
    why: only ? "the directory you chose" : HOW[r.how],
    groups,
    decision,
  });
}, { budgetMs: SLOW_SCOPE_BUDGET_MS });
