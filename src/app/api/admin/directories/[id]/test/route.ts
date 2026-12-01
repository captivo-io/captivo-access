import { NextRequest, NextResponse } from "next/server";
import { getDirectory, recordDirectoryTest } from "@/lib/directory/config";
import { testDirectory } from "@/lib/connector/dataplane";
import { callDirectory } from "@/lib/directory/route";
import { directoryAdmin } from "@/lib/directory/admin-guard";
import { withTenantRoute } from "@/lib/tenant/request";
import { SLOW_SCOPE_BUDGET_MS } from "@/lib/tenant/scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One test may take the data plane's whole 20 s; a second connector is tried
// only when the first failed fast enough to leave it that long.
const TEST_DEADLINE_MS = 26_000;
const TEST_ATTEMPT_MS = 20_000;

// Tests the SAVED directory through its connectors (bind + base-DN search),
// failing over to the next bound connector when one is offline or cannot
// reach the directory. Save first, then test.
export const POST = withTenantRoute(async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const g = await directoryAdmin();
  if (g.error) return g.error;
  const dir = await getDirectory((await params).id);
  if (!dir) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!dir.host || !dir.baseDN || !dir.bindDN) {
    return NextResponse.json({ ok: false, error: "Host, base DN and bind DN are required — save them first." });
  }
  const { result, connectorId, tried } = await callDirectory(
    dir,
    (base) => testDirectory(base),
    (error) => ({ ok: false, error }),
    { deadline: Date.now() + TEST_DEADLINE_MS, minAttemptMs: TEST_ATTEMPT_MS },
  );
  const via = dir.connectors.find((c) => c.id === connectorId)?.name ?? null;
  const base = result.error ?? (result.baseDnFound ? "Bound OK; base DN found." : "Bound OK; base DN not found.");
  const detail = via ? `${base} (through ${via})` : base;
  await recordDirectoryTest(dir.id, !!result.ok && !result.error && !!result.baseDnFound, detail);
  return NextResponse.json({ ...result, detail, connector: via, tried: tried.length });
}, { budgetMs: SLOW_SCOPE_BUDGET_MS });
