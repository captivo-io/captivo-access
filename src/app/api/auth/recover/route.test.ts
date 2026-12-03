// The recovery app (TOTP) and the one-identity-centre rule: a user linked to
// Captivo ID is told to recover there, only after a correct code; everyone
// else is unchanged.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ linked: false, tokens: [] as string[], retired: [] as string[], audits: [] as unknown[] }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: () => true }));
vi.mock("@/lib/crypto", () => ({ decrypt: () => "secret" }));
vi.mock("@/lib/auth/totp", () => ({ verifyTotp: (code: string) => code === "123456" }));
vi.mock("@/lib/auth/recover-token", () => ({ setRecoverToken: async (id: string) => { h.tokens.push(id); } }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async (a: unknown) => { h.audits.push(a); } }));
vi.mock("@/lib/db", () => ({
  db: {
    user: { findFirst: async () => ({ id: "u1", email: "ada@acme.test", name: "Ada", status: "ACTIVE", role: "STAFF", centerRole: "MEMBER", captivoSub: null, totp: { secret: "enc", confirmedAt: new Date() } }) },
    totpSecret: { updateMany: async () => ({ count: 1 }) },
  },
}));
vi.mock("@/lib/auth/local-sign-in", () => ({
  userLinkedNow: async () => h.linked,
  retireLocalSignIn: async (u: { id: string }) => { h.retired.push(u.id); return { first: true }; },
}));

import { POST } from "./route";

const call = (totp: string) => POST(new NextRequest("https://acme.test/api/auth/recover", { method: "POST", body: JSON.stringify({ email: "ada@acme.test", totp }), headers: { "content-type": "application/json" } }));

beforeEach(() => { h.linked = false; h.tokens = []; h.retired = []; h.audits = []; });

describe("recovery code", () => {
  it("unchanged for a user who is not linked", async () => {
    expect((await call("123456")).status).toBe(200);
    expect(h.tokens).toEqual(["u1"]);
  });
  it("a linked user with a correct code is told to use Captivo; nothing granted; retired", async () => {
    h.linked = true;
    const res = await call("123456");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "use_captivo" });
    expect(h.tokens).toEqual([]);
    expect(h.retired).toEqual(["u1"]);
  });
  it("a wrong code says nothing about the account", async () => {
    h.linked = true;
    const res = await call("000000");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "recover_failed" });
    expect(h.retired).toEqual([]);
  });
});
