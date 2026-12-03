import { beforeEach, describe, expect, it, vi } from "vitest";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (k: string) => (jar.has(k) ? { value: jar.get(k) } : undefined) }),
  headers: async () => new Headers({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }),
}));
const findFirst = vi.fn();
vi.mock("@/lib/db", () => ({ db: { session: { findFirst: (...a: unknown[]) => findFirst(...a) } } }));

import { consoleSignIn } from "./ticket-sign-in";
import { sha256 } from "@/lib/auth/tokens";

describe("consoleSignIn", () => {
  beforeEach(() => {
    jar.clear();
    findFirst.mockReset();
  });

  it("is the request's console session: its token and its id", async () => {
    jar.set("ca_session", "web-token");
    findFirst.mockResolvedValue({ id: "sess-1" });
    expect(await consoleSignIn("u1")).toEqual({ sessionToken: "web-token", sessionId: "sess-1" });
    const where = findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ tokenHash: sha256("web-token"), userId: "u1", mobile: false });
  });

  it("prefers a live support session, as getCurrentUser does", async () => {
    jar.set("ca_support", "support-token");
    jar.set("ca_session", "web-token");
    findFirst.mockImplementation(async (q: { where: { tokenHash: string } }) => (q.where.tokenHash === sha256("support-token") ? { id: "sess-support" } : { id: "sess-web" }));
    expect(await consoleSignIn("u1")).toEqual({ sessionToken: "support-token", sessionId: "sess-support" });
  });

  it("is null without a live console session of that user", async () => {
    expect(await consoleSignIn("u1")).toBeNull();
    jar.set("ca_session", "web-token");
    findFirst.mockResolvedValue(null);
    expect(await consoleSignIn("u1")).toBeNull();
  });
});
