// Adding a passkey while signed in, and the one-identity-centre rule
// (lib/auth/id-linked.ts): a user linked to Captivo ID adds passkeys in their
// Captivo account; here only an owner's emergency passkey, on the same terms
// as turning one on. Everyone else is unchanged.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ linked: false, refusal: null as string | null, recoverUser: null as null | Record<string, unknown> }));
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (f: unknown) => f }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: () => true }));
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => ({ id: "u1", email: "ada@acme.test", name: "Ada", role: "ADMIN", centerRole: "OWNER", captivoSub: null }) }));
vi.mock("@/lib/auth/webauthn", () => ({ genRegistrationOptions: async () => ({ challenge: "c" }) }));
vi.mock("@/lib/auth/challenge", () => ({ setChallenge: async () => {} }));
vi.mock("@/lib/auth/recover-token", () => ({ readRecoverToken: async () => "u1" }));
vi.mock("@/lib/db", () => ({ db: { passkey: { findMany: async () => [] }, user: { findUnique: async () => h.recoverUser } } }));
vi.mock("@/lib/auth/local-sign-in", () => ({ userLinkedNow: async () => h.linked, emergencyEnableRefusal: async () => h.refusal }));

import { POST } from "./route";

const call = (body: unknown) => POST(new NextRequest("https://acme.test/api/auth/registration/options", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));

beforeEach(() => { h.linked = false; h.refusal = null; h.recoverUser = { id: "u1", email: "ada@acme.test", name: "Ada", status: "ACTIVE", role: "ADMIN", centerRole: null, captivoSub: null, passkeys: [] }; });

describe("registration options, mode add", () => {
  it("unchanged for a user who is not linked", async () => {
    expect((await call({ mode: "add" })).status).toBe(200);
  });
  it("a linked user may not add an ordinary passkey here", async () => {
    h.linked = true;
    const res = await call({ mode: "add" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "managed_by_captivo" });
  });
  it("an owner adds an emergency passkey only on the emergency terms", async () => {
    h.linked = true;
    expect((await call({ mode: "add", emergency: true })).status).toBe(200);
    h.refusal = "reauth_required";
    const res = await call({ mode: "add", emergency: true });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "reauth_required" });
  });
});

describe("registration options, mode recover", () => {
  it("unchanged for a user who is not linked", async () => {
    expect((await call({ mode: "recover" })).status).toBe(200);
  });
  it("a linked user does not recover with a passkey here", async () => {
    h.linked = true;
    expect((await call({ mode: "recover" })).status).toBe(401);
  });
});
