// The recovery app can add a passkey later, so a change to it leaves a record
// and tells the account's owner.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ before: null as { confirmedAt: Date } | null, gone: 1, audits: [] as { action: string; summary: string }[], mails: [] as { to: string; subject: string }[], mailFails: false }));
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (f: unknown) => f }));
vi.mock("@/lib/current-user", () => ({ getCurrentUser: async () => ({ id: "u1", email: "ada@acme.test", name: "Ada" }) }));
vi.mock("@/lib/auth/local-sign-in", () => ({ userLinkedNow: async () => false }));
vi.mock("@/lib/auth/totp", () => ({ verifyTotp: (code: string) => code === "123456" }));
vi.mock("@/lib/crypto", () => ({ encrypt: (s: string) => `enc:${s}` }));
vi.mock("@/lib/db", () => ({ db: { totpSecret: { findUnique: async () => h.before, upsert: async () => ({}), deleteMany: async () => ({ count: h.gone }) } } }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async (a: never) => { h.audits.push(a); return true; } }));
vi.mock("@/lib/email/mailer", () => ({ sendMail: async (m: never) => { if (h.mailFails) throw new Error("smtp"); h.mails.push(m); return { sent: true }; } }));
vi.mock("@/lib/mobile/views", () => ({ workspaceView: async () => ({ name: "Acme", slug: "acme", origin: "https://acme.test" }) }));

import { DELETE, POST } from "./route";

const req = (method: string, body?: unknown) => new NextRequest("https://acme.test/api/recovery", { method, ...(body ? { body: JSON.stringify(body) } : {}) });

beforeEach(() => { h.before = null; h.gone = 1; h.audits = []; h.mails = []; h.mailFails = false; });

describe("recovery app", () => {
  it("setting it up and replacing it are recorded and mailed, told apart", async () => {
    expect((await POST(req("POST", { code: "123456", secret: "S" }))).status).toBe(200);
    h.before = { confirmedAt: new Date() };
    expect((await POST(req("POST", { code: "123456", secret: "S2" }))).status).toBe(200);
    expect(h.audits.map((a) => a.action)).toEqual(["auth.recovery_app_set", "auth.recovery_app_set"]);
    expect(h.audits[1].summary).toContain("replaced");
    expect(h.mails.map((m) => [m.to, m.subject])).toEqual([["ada@acme.test", "Your recovery app in acme was set up"], ["ada@acme.test", "Your recovery app in acme was replaced"]]);
    expect(JSON.stringify([h.audits, h.mails])).not.toContain("S2");
  });
  it("a wrong code changes and records nothing", async () => {
    expect((await POST(req("POST", { code: "000000", secret: "S" }))).status).toBe(400);
    expect(h.audits).toEqual([]);
  });
  it("removing one is recorded; removing none is not; a mail that fails does not undo it", async () => {
    h.mailFails = true;
    expect((await DELETE(req("DELETE"))).status).toBe(200);
    expect(h.audits.map((a) => a.action)).toEqual(["auth.recovery_app_removed"]);
    h.gone = 0;
    await DELETE(req("DELETE"));
    expect(h.audits).toHaveLength(1);
  });
});
