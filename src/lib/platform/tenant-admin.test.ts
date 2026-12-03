import { beforeEach, describe, expect, it, vi } from "vitest";

// Ending a whole workspace's sign-ins names each one to the data plane by its
// token hash, in batches, so the browser sessions opened with them close at
// once (they do not carry their workspace).

const h = vi.hoisted(() => ({ rows: [] as Array<{ tokenHash: string }>, calls: [] as Array<{ sel: Record<string, unknown>; reason: string }>, scoped: [] as string[] }));
vi.mock("@/lib/tenant/scope", () => ({ withTenant: async (id: string, fn: () => Promise<unknown>) => { h.scoped.push(id); return fn(); } }));
vi.mock("@/lib/db", () => ({
  db: {
    session: {
      findMany: async () => h.rows,
      deleteMany: async () => { const count = h.rows.length; h.rows = []; return { count }; },
    },
  },
}));
vi.mock("@/lib/gateway/ticket-revoke", () => ({ revokeTickets: async (sel: Record<string, unknown>, reason: string) => { h.calls.push({ sel, reason }); } }));
vi.mock("@/lib/auth/invite", () => ({ createInvite: vi.fn() }));
vi.mock("@/lib/email/templates", () => ({ inviteEmail: vi.fn() }));
vi.mock("@/lib/email/mailer", () => ({ sendMail: vi.fn() }));
vi.mock("@/lib/settings/platform", () => ({ getPlatformSettings: vi.fn() }));

import { forceLogoutTenant, REVOKE_BATCH } from "./tenant-admin";

beforeEach(() => { h.rows = []; h.calls = []; h.scoped = []; });

describe("forceLogoutTenant", () => {
  it("names the workspace and every sign-in it ended", async () => {
    h.rows = [{ tokenHash: "a" }, { tokenHash: "b" }];
    expect(await forceLogoutTenant("t1")).toBe(2);
    expect(h.scoped).toEqual(["t1"]);
    expect(h.calls).toEqual([{ sel: { tenantId: "t1", tokenHashes: ["a", "b"] }, reason: "session_ended" }]);
  });

  it("splits a large workspace into messages the data plane accepts", async () => {
    h.rows = Array.from({ length: REVOKE_BATCH * 2 + 3 }, (_, i) => ({ tokenHash: `h${i}` }));
    expect(await forceLogoutTenant("t1")).toBe(REVOKE_BATCH * 2 + 3);
    expect(h.calls.map((c) => (c.sel.tokenHashes as string[]).length)).toEqual([REVOKE_BATCH, REVOKE_BATCH, 3]);
    expect(h.calls[0].sel.tenantId).toBe("t1");
    expect(h.calls.slice(1).every((c) => c.sel.tenantId === undefined)).toBe(true);
  });

  it("with no sign-ins still revokes the workspace's tickets", async () => {
    expect(await forceLogoutTenant("t1")).toBe(0);
    expect(h.calls).toEqual([{ sel: { tenantId: "t1", tokenHashes: [] }, reason: "session_ended" }]);
  });
});
