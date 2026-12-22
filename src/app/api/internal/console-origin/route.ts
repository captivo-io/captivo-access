import { NextRequest, NextResponse } from "next/server";
import { consoleOrigin } from "@/lib/http/console-origin";
import { consoleOfViewer, viewerElsewhere } from "@/lib/http/viewer-host";
import { requireDataplaneSecret } from "@/lib/tenant/internal";

export const dynamic = "force-dynamic";

/**
 * The console origin for a request that arrived on `host` ("" when that host is
 * not a console). The data plane serves session WebSockets on the console host
 * and accepts them from this origin only (dataplane/consoleorigin.go), so both
 * halves follow one rule and the data plane needs no configuration of its own.
 * For the isolated browser's own host, `viewerOf` is the console it belongs to
 * (lib/http/viewer-host.ts); for the others, `viewerElsewhere` says that the
 * page is on that host and not served here.
 */
export const POST = requireDataplaneSecret(async (req: NextRequest) => {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const host = typeof body.host === "string" ? body.host : "";
  const viewerOf = consoleOfViewer(host);
  return NextResponse.json({ origin: consoleOrigin(new Headers({ host })) ?? "", ...(viewerOf ? { viewerOf } : {}), ...(viewerElsewhere(host) ? { viewerElsewhere: true } : {}) });
});
