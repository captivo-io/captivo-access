import { NextRequest, NextResponse } from "next/server";
import { withTenantRoute, withDeferredTenantRoute, inTenant } from "@/lib/tenant/request";
import { requirePlatformAdmin } from "@/lib/platform/auth";
import { getTenant, PlatformError, type PlatformTenant } from "@/lib/platform/tenants";
import { clientIp } from "@/lib/request-ip";
import { isSameOriginRequest } from "@/lib/http/same-origin";
import type { AdminActor } from "@/lib/audit/admin";

export interface TenantRouteCtx { req: NextRequest; actor: AdminActor; tenant: PlatformTenant; ip: string | null }
export interface PlatformRouteCtx { req: NextRequest; actor: AdminActor; ip: string | null; params: Record<string, string> }

/**
 * The order of the gates is the point. Who you are comes first, so a person who
 * is not a platform operator gets the same 404 from every platform route, with
 * nothing in it that says the route exists. Then where the request came from: a
 * state-changing request made by another page is refused with 403 even when it
 * carries an operator's cookie (lib/http/same-origin.ts).
 */
async function gate(req: NextRequest) {
  const admin = await requirePlatformAdmin();
  if (!isSameOriginRequest(req)) return { admin, refused: NextResponse.json({ error: "cross_site" }, { status: 403 }) };
  return { admin, refused: null };
}

// Route wrapper for /api/platform/tenants/[id]/*: platform-admin gate, same-origin
// check on writes, tenant lookup (404 when unknown), PlatformError → 400 {error: code}.
export function tenantRoute(handler: (ctx: TenantRouteCtx) => Promise<Response>) {
  return withTenantRoute(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const { admin, refused } = await gate(req);
    if (refused) return refused;
    const { id } = await params;
    const tenant = await getTenant(id);
    if (!tenant) return NextResponse.json({ error: "not_found" }, { status: 404 });
    try {
      return await handler({ req, actor: { id: admin.id, email: admin.email }, tenant, ip: clientIp(req.headers) ?? null });
    } catch (e) {
      if (e instanceof PlatformError) return NextResponse.json({ error: e.code }, { status: e.code === "not_found" ? 404 : 400 });
      throw e;
    }
  });
}

// Same gate for every other platform route; dynamic segments arrive in `params`.
export function platformRoute(handler: (ctx: PlatformRouteCtx) => Promise<Response>) {
  return withTenantRoute(async (req: NextRequest, ctx?: { params?: Promise<Record<string, string>> }) => {
    const { admin, refused } = await gate(req);
    if (refused) return refused;
    const params = (await ctx?.params) ?? {};
    try {
      return await handler({ req, actor: { id: admin.id, email: admin.email }, ip: clientIp(req.headers) ?? null, params });
    } catch (e) {
      if (e instanceof PlatformError) return NextResponse.json({ error: e.code }, { status: e.code === "not_found" ? 404 : 400 });
      throw e;
    }
  });
}

/**
 * For a route whose slow part is the network (DNS and TLS probes): the scope is
 * a database transaction with a 5 s budget, and holding it across a handful of
 * 4 s TLS handshakes would either break the budget or hold a pooled connection
 * for nothing. So the gate runs in a scope, the handler wraps its own reads and
 * writes in `scoped`, and the probing happens between them, outside any scope.
 */
export function platformSplitRoute(handler: (ctx: PlatformRouteCtx & { scoped: <T>(fn: () => Promise<T>) => Promise<T> }) => Promise<Response>) {
  return withDeferredTenantRoute(async (tenantId: string | null, req: NextRequest, ctx?: { params?: Promise<Record<string, string>> }) => {
    const scoped = <T,>(fn: () => Promise<T>) => inTenant(tenantId, fn);
    const { admin, refused } = await scoped(() => gate(req));
    if (refused) return refused;
    const params = (await ctx?.params) ?? {};
    try {
      return await handler({ req, actor: { id: admin.id, email: admin.email }, ip: clientIp(req.headers) ?? null, params, scoped });
    } catch (e) {
      if (e instanceof PlatformError) return NextResponse.json({ error: e.code }, { status: e.code === "not_found" ? 404 : 400 });
      throw e;
    }
  });
}

/**
 * Disruptive actions (suspend, end sessions, revoke an invite) are confirmed in
 * the console before they are sent, and the server insists on the confirmation
 * too: a request that does not say `confirm: true` is refused, so a script, a
 * replayed request or a button wired up without its dialog cannot do it silently.
 * Delete goes further and wants the slug typed (see the delete route).
 */
export function confirmed(body: unknown): boolean {
  return !!body && typeof body === "object" && (body as { confirm?: unknown }).confirm === true;
}

export const CONFIRM_REQUIRED = () => NextResponse.json({ error: "confirm_required" }, { status: 400 });

/** The request body as an object; anything else (bad JSON, an array) is {}. */
export async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  const b = await req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}
