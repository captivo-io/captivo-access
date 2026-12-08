import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  user: { id: "u1", email: "a@acme.test", role: "admin" } as { id: string; email: string; role: string } | null,
  saved: [] as unknown[],
  removed: 0,
  audit: [] as string[],
  own: null as null | { enabled: boolean; issuer: string; hasSecret: boolean; lastVerifiedOk: boolean | null; ignored: boolean },
}));
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => h.user }));
vi.mock("@/lib/auth/roles", () => ({ can: (role: string) => role === "admin" }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async (a: { action: string }) => { h.audit.push(a.action); } }));
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: <T,>(f: T) => f }));
vi.mock("@/lib/auth/oidc-config", () => ({
  saveOidcConfig: async (c: unknown) => { h.saved.push(c); },
  deleteOidcConfig: async () => { h.removed++; return true; },
  getOwnOidcConfig: async () => h.own,
}));

import { POST, DELETE } from "./route";

const post = (body: Record<string, unknown>) => POST(new NextRequest("https://acme.cloud.captivo.io/api/admin/sso", { method: "POST", body: JSON.stringify(body) }));

describe("SSO settings route", () => {
  beforeEach(() => {
    h.user = { id: "u1", email: "a@acme.test", role: "admin" };
    h.saved = []; h.removed = 0; h.audit = []; h.own = null;
    // A self-hosted console: the only place a workspace's own provider is set up.
    vi.stubEnv("CAPTIVO_DEPLOYMENT", "self-hosted");
    vi.stubEnv("CAPTIVO_ID_ISSUER", "");
  });

  it("on Cloud nothing is saved: single sign-on is set up in Captivo ID (2.101.0)", async () => {
    vi.stubEnv("CAPTIVO_DEPLOYMENT", "saas");
    vi.stubEnv("CAPTIVO_ID_ISSUER", "https://id.captivo.io");
    vi.stubEnv("CAPTIVO_ID_CLIENT_ID", "captivo-access");
    vi.stubEnv("CAPTIVO_ID_CLIENT_SECRET", "s3cret");
    const r = await post({ enabled: false, issuer: "https://acme.okta.com", clientId: "abc" });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "sso_at_captivo_id" });
    expect(h.saved).toEqual([]);
  });

  it("still saves a real provider", async () => {
    const r = await post({ enabled: false, issuer: "https://acme.okta.com", clientId: "abc" });
    expect(r.status).toBe(200);
    expect(h.saved).toHaveLength(1);
  });

  it("saves the sign-out-at-provider switch, and keeps it when it is not sent", async () => {
    await post({ enabled: false, issuer: "https://acme.okta.com", clientId: "abc", signOutAtProvider: false });
    await post({ enabled: false, issuer: "https://acme.okta.com", clientId: "abc" });
    expect(h.saved[0]).toMatchObject({ signOutAtProvider: false });
    expect((h.saved[1] as { signOutAtProvider?: boolean }).signOutAtProvider).toBeUndefined();
  });

  it("refuses to switch SSO on before its connection test passed", async () => {
    h.own = { enabled: false, issuer: "https://acme.okta.com", hasSecret: true, lastVerifiedOk: null, ignored: false };
    const r = await post({ enabled: true, issuer: "https://acme.okta.com", clientId: "abc" });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "test_required" });
    expect(h.saved).toEqual([]);
  });

  it("switches SSO on once the test passed for the same issuer", async () => {
    h.own = { enabled: false, issuer: "https://acme.okta.com/", hasSecret: true, lastVerifiedOk: true, ignored: false };
    const r = await post({ enabled: true, issuer: "https://acme.okta.com", clientId: "abc" });
    expect(r.status).toBe(200);
    expect(h.saved).toHaveLength(1);
  });

  it("needs a new test when the issuer changes, even if SSO is on", async () => {
    h.own = { enabled: true, issuer: "https://acme.okta.com", hasSecret: true, lastVerifiedOk: true, ignored: false };
    const r = await post({ enabled: true, issuer: "https://login.microsoftonline.com/x/v2.0", clientId: "abc" });
    expect(await r.json()).toEqual({ error: "test_required" });
  });

  it("keeps re-saving a provider that is already on", async () => {
    h.own = { enabled: true, issuer: "https://acme.okta.com", hasSecret: true, lastVerifiedOk: false, ignored: false };
    const r = await post({ enabled: true, issuer: "https://acme.okta.com", clientId: "abc", buttonLabel: "Okta" });
    expect(r.status).toBe(200);
  });

  it("removes the tenant's provider for an admin, and records it", async () => {
    const r = await DELETE(new NextRequest("https://acme.cloud.captivo.io/api/admin/sso", { method: "DELETE" }));
    expect(await r.json()).toEqual({ ok: true, removed: true });
    expect(h.audit).toEqual(["config.sso_remove"]);
  });

  it("does not let a non-admin remove it", async () => {
    h.user = { id: "u2", email: "m@acme.test", role: "member" };
    const r = await DELETE(new NextRequest("https://acme.cloud.captivo.io/api/admin/sso", { method: "DELETE" }));
    expect(r.status).toBe(403);
    expect(h.removed).toBe(0);
  });
});
