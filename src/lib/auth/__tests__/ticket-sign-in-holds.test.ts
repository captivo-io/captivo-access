import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
const update = vi.fn(async () => ({}));
const del = vi.fn(async () => ({}));
vi.mock("@/lib/db", () => ({ db: { session: { findUnique: (...a: unknown[]) => findUnique(...a), update: (...a: unknown[]) => (update as (...x: unknown[]) => unknown)(...a), delete: (...a: unknown[]) => (del as (...x: unknown[]) => unknown)(...a) } } }));
vi.mock("@/lib/policy/session-policy", async (orig) => ({ ...(await orig<object>()), getSessionPolicy: async () => ({ idleTimeoutMinutes: 15, maxSessionHours: null, maxConcurrentPerUser: null }) }));
vi.mock("@/lib/auth/captivo-id-client", () => ({ reportLastProduct: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: async () => new Headers() }));

import { ticketSignInHolds } from "../session";

const row = (over: object) => ({ id: "s1", mobile: false, expiresAt: new Date(Date.now() + 3600e3), lastSeenAt: new Date(), user: { id: "u1", status: "ACTIVE" }, ...over });

describe("ticketSignInHolds", () => {
  beforeEach(() => vi.clearAllMocks());

  it("holds while the sign-in is in use, and keeps it from going idle", async () => {
    findUnique.mockResolvedValue(row({}));
    expect(await ticketSignInHolds("s1")).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("ends with the idle timeout", async () => {
    findUnique.mockResolvedValue(row({ lastSeenAt: new Date(Date.now() - 16 * 60e3) }));
    expect(await ticketSignInHolds("s1")).toBe(false);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it("ends when the sign-in expired, is gone, or the user was disabled", async () => {
    for (const s of [null, row({ expiresAt: new Date(Date.now() - 1) }), row({ user: { id: "u1", status: "DISABLED" } })]) {
      findUnique.mockResolvedValue(s);
      expect(await ticketSignInHolds("s1")).toBe(false);
    }
  });

  it("an agent's sign-in has no idle timeout", async () => {
    findUnique.mockResolvedValue(row({ mobile: true, lastSeenAt: new Date(Date.now() - 3600e3) }));
    expect(await ticketSignInHolds("s1")).toBe(true);
  });
});
