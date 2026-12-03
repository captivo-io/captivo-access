import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  user: { id: "u1", email: "ada@acme.test", name: "Ada", role: "ADMIN", centerRole: "OWNER", captivoSub: "acct" } as Record<string, unknown> | null,
  key: { id: "pk1", label: "YubiKey", emergency: false } as null | { id: string; label: string; emergency: boolean },
  linked: true,
  refusal: null as string | null,
  writes: [] as unknown[],
  audits: [] as string[],
  mails: [] as string[],
}));
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (f: unknown) => f }));
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => h.user }));
vi.mock("@/lib/db", () => ({ db: { passkey: { findFirst: async () => h.key, update: async (q: unknown) => { h.writes.push(q); return {}; } } } }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async (a: { action: string }) => { h.audits.push(a.action); } }));
vi.mock("@/lib/auth/local-sign-in", () => ({
  userLinkedNow: async () => h.linked,
  emergencyEnableRefusal: async () => h.refusal,
  mailOwnersAboutEmergency: async (k: string) => { h.mails.push(k); },
}));

import { POST } from "./route";

const call = (on: unknown) =>
  POST(new NextRequest("https://acme.test/api/passkeys/pk1/emergency", { method: "POST", body: JSON.stringify({ on }), headers: { "content-type": "application/json" } }), { params: Promise.resolve({ id: "pk1" }) });

beforeEach(() => {
  h.key = { id: "pk1", label: "YubiKey", emergency: false }; h.linked = true; h.refusal = null; h.writes = []; h.audits = []; h.mails = [];
});

describe("turn a passkey into an emergency passkey", () => {
  it("an owner with a fresh Captivo sign-in: enabled again, audited, mailed", async () => {
    const res = await call(true);
    expect(res.status).toBe(200);
    expect(h.writes).toEqual([{ where: { id: "pk1" }, data: { emergency: true, disabledAt: null } }]);
    expect(h.audits).toEqual(["auth.emergency_passkey_on"]);
    expect(h.mails).toEqual(["enabled"]);
  });
  it("refused with the reason: not an owner, no fresh sign-in, already two", async () => {
    for (const r of ["owners_only", "reauth_required", "emergency_limit"]) {
      h.refusal = r;
      const res = await call(true);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: r });
    }
    expect(h.writes).toEqual([]);
  });
  it("turning off needs no fresh sign-in and disables the passkey again", async () => {
    h.key = { id: "pk1", label: "YubiKey", emergency: true };
    h.refusal = "reauth_required";
    expect((await call(false)).status).toBe(200);
    expect(h.writes).toEqual([{ where: { id: "pk1" }, data: { emergency: false, disabledAt: expect.any(Date) } }]);
    expect(h.audits).toEqual(["auth.emergency_passkey_off"]);
  });
  it("not for a user who is not linked to Captivo ID", async () => {
    h.linked = false;
    expect((await call(true)).status).toBe(400);
  });
  it("someone else's passkey is not found; a bad body is refused", async () => {
    h.key = null;
    expect((await call(true)).status).toBe(404);
    expect((await call("yes")).status).toBe(400);
  });
});
