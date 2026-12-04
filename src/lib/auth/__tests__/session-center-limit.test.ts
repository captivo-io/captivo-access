import { describe, it, expect, vi, beforeEach } from "vitest";

const findFirst = vi.fn();
const del = vi.fn(async () => ({}));
vi.mock("@/lib/db", () => ({
  db: {
    session: {
      findFirst: (...a: unknown[]) => findFirst(...a),
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      delete: (...a: unknown[]) => del(...(a as [])),
      deleteMany: vi.fn(async () => ({})),
    },
    user: { findUnique: vi.fn(async () => null) },
  },
  base: {},
}));
let workspaceIdle: number | null = null;
vi.mock("@/lib/policy/session-policy", async (orig) => ({
  ...(await orig<typeof import("@/lib/policy/session-policy")>()),
  getSessionPolicy: async () => ({ maxConcurrentPerUser: null, idleTimeoutMinutes: workspaceIdle, maxSessionHours: null, requireSecondFactor: false }),
}));
const live = vi.fn(async () => true);
vi.mock("@/lib/support/origin", async (orig) => ({
  ...(await orig<typeof import("@/lib/support/origin")>()),
  supportOriginLive: (...a: unknown[]) => live(...(a as [])),
}));
const revoke = vi.fn(async () => {});
vi.mock("@/lib/gateway/ticket-revoke", () => ({ revokeTickets: (...a: unknown[]) => revoke(...(a as [])) }));
const audit = vi.fn(async () => {});
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: (...a: unknown[]) => audit(...(a as [])) }));
vi.mock("@/lib/auth/captivo-id-client", () => ({ reportLastProduct: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: async () => new Headers({ host: "acme.example.test" }) }));

import { effectiveIdleMinutes, getSessionUser, sessionEnd } from "../session";

const MIN = 60_000;
const row = (o: Record<string, unknown> = {}) => ({ id: "s1", tokenHash: "h1", userId: "u1", mobile: false, expiresAt: new Date(Date.now() + 3600e3), lastSeenAt: new Date(Date.now() - 20 * MIN), user: { id: "u1", email: "ayse@acme.test", status: "ACTIVE" }, ...o });

beforeEach(() => { vi.clearAllMocks(); workspaceIdle = null; live.mockResolvedValue(true); });

describe("Captivo ID's session policy on console sessions", () => {
  it("the session ends at Captivo ID's end when that comes first", () => {
    const now = Date.UTC(2026, 11, 4, 9);
    expect(sessionEnd(now, 12 * 3600e3, null).getTime()).toBe(now + 12 * 3600e3);
    expect(sessionEnd(now, 12 * 3600e3, { expiresAt: new Date(now + 3600e3) }).getTime()).toBe(now + 3600e3);
    expect(sessionEnd(now, 3600e3, { expiresAt: new Date(now + 8 * 3600e3) }).getTime()).toBe(now + 3600e3);
  });

  it("the stricter idle timeout counts", () => {
    expect(effectiveIdleMinutes(null, null)).toBeNull();
    expect(effectiveIdleMinutes(60, null)).toBe(60);
    expect(effectiveIdleMinutes(null, 30)).toBe(30);
    expect(effectiveIdleMinutes(15, 30)).toBe(15);
    expect(effectiveIdleMinutes(0, 30)).toBe(30);
  });

  it("a sign-in with Captivo ID's idle timeout ends when idle past it, even with no workspace policy", async () => {
    findFirst.mockResolvedValue(row({ idleMinutes: 15 }));
    expect(await getSessionUser("t")).toBeNull();
    expect(del).toHaveBeenCalled();
    findFirst.mockResolvedValue(row({ idleMinutes: 30 }));
    expect((await getSessionUser("t"))?.id).toBe("u1");
  });
});

describe("support sessions end with the operator's own sign-in", () => {
  const support = (o: Record<string, unknown> = {}) => row({ user: { id: "sup", email: "platform-support@captivo.local", status: "ACTIVE" }, userId: "sup", lastSeenAt: new Date(), ...o });

  it("live origin: the support session works", async () => {
    findFirst.mockResolvedValue(support({ supportOriginId: "op_s1" }));
    expect((await getSessionUser("t"))?.id).toBe("sup");
    expect(live).toHaveBeenCalledWith("op_s1");
  });

  it("origin gone: the row, its tickets and its remote sessions end, and it is audited", async () => {
    live.mockResolvedValue(false);
    findFirst.mockResolvedValue(support({ supportOriginId: "op_s1" }));
    expect(await getSessionUser("t")).toBeNull();
    expect(del).toHaveBeenCalledWith({ where: { id: "s1" } });
    expect(revoke).toHaveBeenCalledWith({ signInIds: ["s1"], tokenHashes: ["h1"] }, "session_ended");
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "platform.support.session_end" }));
  });

  it("a support session without an origin (from before 2.96.0) is not a session", async () => {
    live.mockImplementation(async (id?: unknown) => !!id);
    findFirst.mockResolvedValue(support({ supportOriginId: null }));
    expect(await getSessionUser("t")).toBeNull();
  });

  it("an ordinary session is not asked about an origin", async () => {
    findFirst.mockResolvedValue(row());
    expect((await getSessionUser("t"))?.id).toBe("u1");
    expect(live).not.toHaveBeenCalled();
  });
});
