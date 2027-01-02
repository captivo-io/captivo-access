import { NextRequest, NextResponse } from "next/server";
import { appendAuditEvents, type AuditInput } from "@/lib/audit/append";
import { requireDataplaneSecret, resolveTenantBySite, resolveTenantByHostname } from "@/lib/tenant/internal";
import { withTenant } from "@/lib/tenant/scope";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { noteSessionsClosed } from "@/lib/vault/rotation-pass";
import { openings, tellUnusual } from "@/lib/access/unusual-tell";
import { deliverTicketNotes, queueSessionNotes } from "@/lib/ticketing/notes";

// Resources whose session just ended: password rotation may be due (lib/vault/rotation-pass.ts).
function closedSites(events: AuditInput[]): string[] {
  return events.filter((e) => e.siteId && e.reason?.startsWith("session_close")).map((e) => e.siteId!);
}

async function noteClosed(events: AuditInput[]): Promise<void> {
  const ids = closedSites(events);
  if (ids.length) await noteSessionsClosed(ids).catch((e) => console.error("vault: noting closed sessions failed", e));
}

/** Work notes for ticketed sessions: queued in the scope, sent after it (not awaited). */
async function noteTickets(events: AuditInput[]): Promise<boolean> {
  return (await queueSessionNotes(events).catch((e) => { console.error("ticketing: queueing notes failed", e); return 0; })) > 0;
}

function sendTicketNotes(tenantId: string | null): void {
  void deliverTicketNotes(tenantId).catch((e) => console.error("ticketing: sending notes failed", e));
}

/** Not awaited: the log never waits for a look at somebody's habits. */
function lookForUnusual(tenantId: string | null, events: AuditInput[]): void {
  if (openings(events).length) void tellUnusual(tenantId, events);
}

// The hosted data-plane is shared across ALL tenants, so a single batch can
// interleave events from many of them — unlike the other internal/* endpoints
// (see internal.ts), this route is intentionally NOT wrapped in
// withTenantFrom (single resolved tenant for the whole request). Instead each
// event resolves its own tenant and the batch is grouped + appended per group,
// since the per-tenant audit chain (appendAuditEvents keys on
// currentTenantId()) requires each event to land under its own tenant.
//
// An event of a resource deleted meanwhile (its sessions end after it) goes to
// the workspace the data plane saw the resource in. Its host never decides:
// that is the resource's target, which its admin typed and which may be another
// workspace's host name.
async function resolveEventTenant(e: LogEvent): Promise<string | null> {
  // NUL is refused by PostgreSQL; neither an id nor a host has one.
  if (e.siteId) {
    if (e.siteId.includes("\0")) return null;
    const tid = await resolveTenantBySite(e.siteId);
    if (tid) return tid;
    return e.tenantId && !e.tenantId.includes("\0") ? e.tenantId : null;
  }
  if (e.host && !e.host.includes("\0")) return resolveTenantByHostname(e.host);
  return null;
}

// How long one call may keep trying before it hands the rest back: the data
// plane's client gives up at 10 s, and what it does not hear about it sends again.
const TRY_FOR_MS = 6_000;

type LogEvent = AuditInput & { tenantId?: string };
type Indexed = { i: number; e: LogEvent };

/**
 * Appends a group; when that fails, its halves, down to the event that cannot
 * be stored. One bad event costs itself, not the batch it came in. Returns the
 * stored and pushes the indexes of the rest to `failed`.
 */
async function appendOrSplit(group: Indexed[], append: (events: AuditInput[]) => Promise<number>, failed: number[], until: number): Promise<AuditInput[]> {
  if (Date.now() > until) {
    failed.push(...group.map((x) => x.i));
    return [];
  }
  try {
    await append(group.map((x) => x.e));
    return group.map((x) => x.e);
  } catch (err) {
    if (group.length === 1) {
      console.error("audit: event not stored", err);
      failed.push(group[0].i);
      return [];
    }
    const mid = group.length >> 1;
    return [
      ...(await appendOrSplit(group.slice(0, mid), append, failed, until)),
      ...(await appendOrSplit(group.slice(mid), append, failed, until)),
    ];
  }
}

async function handler(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { events?: LogEvent[] } | null;
  // Not JSON is not "no events": the sender keeps its batch.
  if (!body) return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  const events = Array.isArray(body.events) ? body.events : [];
  const failed: number[] = [];
  const until = Date.now() + TRY_FOR_MS;

  // Flag off (self-host): a single implicit "default" tenant, no per-event resolution.
  if (!multiTenantEnabled()) {
    const stored = await appendOrSplit(events.map((e, i) => ({ i, e })), appendAuditEvents, failed, until);
    await noteClosed(stored);
    if (await noteTickets(stored)) sendTicketNotes(null);
    lookForUnusual(null, stored);
    return NextResponse.json({ inserted: stored.length, failed });
  }

  const groups = new Map<string, Indexed[]>();
  let dropped = 0;
  for (const [i, e] of events.entries()) {
    let tid: string | null;
    try {
      tid = await resolveEventTenant(e);
    } catch (err) {
      console.error("audit: event's workspace not resolved", err);
      failed.push(i);
      continue;
    }
    if (!tid) {
      dropped++;
      continue;
    }
    const group = groups.get(tid);
    if (group) group.push({ i, e });
    else groups.set(tid, [{ i, e }]);
  }

  let inserted = 0;
  for (const [tid, group] of groups) {
    const stored = await appendOrSplit(group, (evs) => withTenant(tid, () => appendAuditEvents(evs)), failed, until);
    inserted += stored.length;
    if (!stored.length) continue;
    lookForUnusual(tid, stored);
    // In a scope of its own: a statement that fails in a transaction undoes all
    // of it, and these notes must not undo the log.
    try {
      const notes = await withTenant(tid, async () => {
        await noteClosed(stored);
        return noteTickets(stored);
      });
      if (notes) sendTicketNotes(tid);
    } catch (err) {
      console.error("audit: follow-up of closed sessions failed", err);
    }
  }

  return NextResponse.json({ inserted, dropped, failed });
}

// requireDataplaneSecret is the outermost gate: an unauthenticated caller never
// reaches per-event tenant resolution (SECURITY DEFINER, RLS-bypass) or any DB
// work — closing the pre-auth enumeration oracle the other internal/* routes
// guard against (see internal.ts's requireDataplaneSecret doc comment).
export const POST = requireDataplaneSecret(handler);
