// One account takes a handful of recovery codes, whatever address they come
// from; the answer is the same for an address nobody has.
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/crypto", () => ({ decrypt: () => "secret" }));
vi.mock("@/lib/auth/totp", () => ({ verifyTotp: (code: string) => code === "123456" }));
vi.mock("@/lib/auth/recover-token", () => ({ setRecoverToken: async () => {} }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async () => {} }));
vi.mock("@/lib/auth/local-sign-in", () => ({ userLinkedNow: async () => false, retireLocalSignIn: async () => {} }));
vi.mock("@/lib/db", () => ({
  db: {
    user: { findFirst: async ({ where }: { where: { email: string } }) => (where.email.endsWith("@acme.test") ? { id: where.email, email: where.email, status: "ACTIVE", totp: { secret: "enc", confirmedAt: new Date() } } : null) },
    totpSecret: { updateMany: async () => ({ count: 1 }) },
  },
}));

import { POST } from "./route";

let n = 0;
const call = async (email: string, totp: string) => {
  n++;
  const res = await POST(new NextRequest("https://acme.test/api/auth/recover", { method: "POST", body: JSON.stringify({ email, totp }), headers: { "x-forwarded-for": `198.51.100.${n}`, "x-real-ip": `198.51.100.${n}` } }));
  return res.status;
};

describe("recovery attempts per account", () => {
  it("stops after five, for known and unknown addresses alike", async () => {
    for (const email of ["ada@acme.test", "nobody@elsewhere.test"]) {
      const seen = [];
      for (let i = 0; i < 6; i++) seen.push(await call(email, "000000"));
      expect(seen, email).toEqual([401, 401, 401, 401, 401, 429]);
    }
    expect(await call("ada@acme.test", "123456")).toBe(429);
    expect(await call("grace@acme.test", "123456")).toBe(200);
  });
});
