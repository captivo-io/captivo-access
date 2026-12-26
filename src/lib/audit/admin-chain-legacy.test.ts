import { describe, expect, it } from "vitest";
import { computeAdminHash, verifyAdminChain, type AdminStored } from "./admin-chain";
import { GENESIS_PREV_HASH } from "./chain";

function row(metadata: unknown, stored: unknown, action = "grant.update"): AdminStored {
  const base = { seq: 1n, timestamp: new Date("2026-12-01T10:00:00.000Z"), actorId: "a", actorEmail: "a@x.test", action, targetType: "grant", targetId: "g", summary: "s", clientIp: null };
  return { ...base, metadata: stored, prevHash: GENESIS_PREV_HASH, hash: computeAdminHash(GENESIS_PREV_HASH, { ...base, metadata }) };
}
const end = "2026-12-28T12:01:37.309Z";

describe("fields left empty in the metadata of admin rows", () => {
  it("a row written before 2.111.0 with one verifies", () => {
    expect(verifyAdminChain([row({ endsAt: end, startsAt: undefined }, { endsAt: end })]).ok).toBe(true);
    expect(verifyAdminChain([row({ endsAt: undefined, startsAt: undefined, checkoutMinutes: null }, { checkoutMinutes: null })]).ok).toBe(true);
    // Versions that had no start date wrote endsAt alone.
    expect(verifyAdminChain([row({ endsAt: undefined }, {})]).ok).toBe(true);
  });

  it("a changed or removed value is still found", () => {
    const written = { endsAt: end, startsAt: undefined };
    for (const stored of [{ endsAt: "2027-12-28T12:01:37.309Z" }, {}, { endsAt: end, startsAt: end }]) {
      expect(verifyAdminChain([row(written, stored)])).toMatchObject({ ok: false, reason: "hash_mismatch" });
    }
    expect(verifyAdminChain([{ ...row(written, { endsAt: end }), summary: "other" }]).ok).toBe(false);
    expect(verifyAdminChain([row({ x: undefined }, {}, "user.update")]).ok).toBe(false);
  });
});
