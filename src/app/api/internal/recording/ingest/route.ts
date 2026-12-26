import { isRecordingKey } from "@/lib/recording/key";
import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqualStr } from "@/lib/secure-compare";
import { contentLengthExceeds } from "@/lib/request-limits";
import { db } from "@/lib/db";
import { currentTenantId } from "@/lib/tenant/context";
import { recordingEnabled } from "@/lib/recording/enabled";
import { requireDataplaneSecret, resolveTenantBySite, withTenantFrom } from "@/lib/tenant/internal";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function dataplaneAuthorized(req: NextRequest): boolean {
  const s = process.env.DATAPLANE_SECRET;
  return !!s && timingSafeEqualStr(req.headers.get("x-dataplane-secret"), s);
}

interface IngestBody {
  userId?: string;
  siteId?: string;
  host?: string;
  recordingKey?: string;
  seq?: number;
  bytes?: number;
  /** "rrweb" | "guac" | "video" | "sql" -- which player can replay this recording. */
  format?: string;
  /** "ssh" | "rdp" | "vnc" for gateway sessions; absent for web. */
  protocol?: string;
  /**
   * The data plane stopped capturing at RECORDING_MAX_BYTES while the session went
   * on. A report of its own, with no chunk behind it: it moves no counters.
   */
  truncated?: boolean;
  /** The connector the bytes went to (a connector group's carrying member). */
  connectorId?: string;
}

async function tenantFromReq(req: NextRequest): Promise<string | null> {
  const body = (await req.clone().json().catch(() => ({}))) as IngestBody;
  return resolveTenantBySite(body.siteId ?? "");
}

async function handler(req: NextRequest) {
  if (!dataplaneAuthorized(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  if (!recordingEnabled()) return NextResponse.json({ error: "not found" }, { status: 403 });
  if (contentLengthExceeds(req, 16 << 20)) return new NextResponse(null, { status: 413 });

  try {
    const body = (await req.json().catch(() => ({}))) as IngestBody;
    const recordingKey = body.recordingKey;
    if (!recordingKey) return new NextResponse(null, { status: 204 });
    if (typeof recordingKey !== "string" || !isRecordingKey(recordingKey)) return new NextResponse(null, { status: 400 });

    // INDEX ONLY. The bytes were written to the customer's own connector by the
    // dataplane (dataplane/recrrweb.go); what arrives here is {recordingKey, seq,
    // bytes}. Never accept or store an event payload again -- that is the central
    // copy connector-local recordings removed, and it would look correct.
    const bytes = typeof body.bytes === "number" && body.bytes >= 0 ? body.bytes : 0;
    // The format decides which player the UI offers, so it has to reach the index.
    // Defaults to RRWEB because that is the only source that omitted it historically.
    const format =
      body.format === "guac" ? "GUAC" : body.format === "video" ? "VIDEO" : body.format === "sql" ? "SQL" : body.format === "term" ? "TERM" : body.format === "rdp" ? "RDP" : "RRWEB";

    const truncated = body.truncated === true;
    const connectorId = typeof body.connectorId === "string" && body.connectorId ? body.connectorId : null;

    const refused = await db.$transaction(async (tx) => {
      // A recording belongs to the user and resource it was started by.
      const known = await tx.sessionRecording.findUnique({
        where: { tenantId_recordingKey: { tenantId: currentTenantId(), recordingKey } },
        select: { userId: true, siteId: true },
      });
      if (known && (known.userId !== (body.userId ?? "") || known.siteId !== (body.siteId ?? ""))) return true;
      const row = await tx.sessionRecording.upsert({
        where: { tenantId_recordingKey: { tenantId: currentTenantId(), recordingKey } },
        create: {
          recordingKey,
          userId: body.userId ?? "",
          siteId: body.siteId ?? "",
          host: body.host ?? "",
          eventCount: truncated ? 0 : 1,
          bytes: truncated ? 0 : bytes,
          format,
          protocol: body.protocol || null,
          // Encrypted, but with the CONNECTOR's key, which the control plane does
          // not hold. Kept true so replay knows the payload is sealed.
          encrypted: true,
          truncated,
          connectorId,
          lastEventAt: new Date(),
        },
        // A truncation report carries no chunk: it marks the row and leaves the
        // chunk and byte counters where the last real chunk put them.
        update: truncated
          ? { truncated: true }
          : {
              eventCount: { increment: 1 },
              bytes: { increment: bytes },
              lastEventAt: new Date(),
            },
        select: { id: true, eventCount: true, ticketRef: true, userId: true, siteId: true },
      });
      // A new recording carries the ticket of the grant it ran under, so a
      // search for the ticket finds it.
      if (row.eventCount <= 1 && !row.ticketRef && row.userId && row.siteId) {
        const g = await tx.accessGrant.findFirst({
          where: { userId: row.userId, siteId: row.siteId, status: "ACTIVE", ticketRef: { not: null } },
          orderBy: { createdAt: "desc" },
          select: { ticketRef: true },
        });
        if (g?.ticketRef) await tx.sessionRecording.update({ where: { id: row.id }, data: { ticketRef: g.ticketRef } });
      }
      return false;
    });
    if (refused) return NextResponse.json({ error: "not_yours" }, { status: 409 });

    return new NextResponse(null, { status: 204 });
  } catch (err) {
    // Best-effort: recording must never throw — log server-side and return a
    // generic response so nothing internal leaks to the data-plane caller.
    console.error("[recording/ingest] failed to store batch:", err);
    return new NextResponse(null, { status: 500 });
  }
}

export const POST = requireDataplaneSecret(withTenantFrom(tenantFromReq)(handler));
