import { NextRequest, NextResponse } from "next/server";
import { getDirectory } from "@/lib/directory/config";
import { directoryResolveTimeoutMs, searchDirectoryGroups } from "@/lib/connector/dataplane";
import { callDirectory } from "@/lib/directory/route";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { withTenantRoute } from "@/lib/tenant/request";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_QUERY = 64;

// Groups of ONE directory matching ?q=, for its Group mappings picker. Read-only.
export const GET = withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;

  const query = (req.nextUrl.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY);
  if (query.length < 2) return NextResponse.json({ ok: true, groups: [] });

  const dir = await getDirectory((await params).id);
  if (!dir) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!dir.enabled || dir.connectors.length === 0) {
    return NextResponse.json({ ok: false, groups: [], error: "Turn the directory on and bind a connector to search its groups." });
  }
  const { result: r } = await callDirectory(
    dir,
    (base) => searchDirectoryGroups({ ...base, query }),
    (error) => ({ groups: [], error }),
    { deadline: Date.now() + 3 * directoryResolveTimeoutMs(), minAttemptMs: directoryResolveTimeoutMs() },
  );
  if (r.error) return NextResponse.json({ ok: false, groups: [], error: r.error });
  return NextResponse.json({ ok: true, groups: r.groups, truncated: !!r.truncated });
}, { budgetMs: SLOW_SCOPE_BUDGET_MS });
