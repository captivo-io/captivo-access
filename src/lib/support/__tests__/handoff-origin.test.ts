import { describe, it, expect, vi, beforeEach } from "vitest";

const handoff = vi.fn();
const sessionCreate = vi.fn(async () => ({ id: "sup_s1", expiresAt: new Date(Date.now() + 3600e3) }));
vi.mock("@/lib/db", () => ({
  db: {
    supportHandoff: { findFirst: (...a: unknown[]) => handoff(...a), updateMany: vi.fn(async () => ({ count: 1 })) },
    user: { findFirst: vi.fn(async () => ({ id: "sup", status: "ACTIVE" })) },
    session: { create: (...a: unknown[]) => sessionCreate(...(a as [])), delete: vi.fn(async () => ({})) },
  },
  base: {},
}));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: vi.fn(async () => {}) }));
vi.mock("@/lib/gateway/ticket-revoke", () => ({ revokeTickets: vi.fn(async () => {}) }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));

import { startSupportSession } from "../session";

const req = { headers: new Headers({ "user-agent": "ua" }) } as never;
const h = (o: Record<string, unknown> = {}) => ({ id: "h1", usedAt: null, expiresAt: new Date(Date.now() + 60_000), actorEmail: "ops@captivo.test", reason: "ticket 42", originSessionId: "op_s1", ...o });

beforeEach(() => vi.clearAllMocks());

describe("support handoff and the operator's sign-in", () => {
  it("the support session carries the operator's sign-in", async () => {
    handoff.mockResolvedValue(h());
    expect((await startSupportSession("tok", req)).ok).toBe(true);
    expect(sessionCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ supportOriginId: "op_s1" }) }));
  });

  it("a handoff that names no sign-in (from before 2.96.0) is refused", async () => {
    handoff.mockResolvedValue(h({ originSessionId: null }));
    expect(await startSupportSession("tok", req)).toEqual({ ok: false, error: "no_origin" });
    expect(sessionCreate).not.toHaveBeenCalled();
  });
});
