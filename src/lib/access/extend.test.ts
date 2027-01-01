import { describe, expect, it } from "vitest";
import { canExtend, tellEnding, type ExtendGrant } from "./extend";

const now = new Date("2027-01-10T12:00:00Z");
const at = (h: number) => new Date(now.getTime() + h * 3_600_000);
const g = (o: Partial<ExtendGrant> = {}): ExtendGrant => ({ id: "a", siteId: "s", status: "ACTIVE", startsAt: at(-240), endsAt: at(20), requiresApproval: false, approvedAt: null, schedule: null, ...o });

describe("asking for more time", () => {
  it("is open in the last week of access that has an end", () => {
    expect(canExtend(g(), [g()], now)).toBe(true);
    expect(canExtend(g({ endsAt: at(7 * 24) }), [], now)).toBe(true);
    expect(canExtend(g({ endsAt: at(7 * 24 + 1) }), [], now)).toBe(false);
    expect(canExtend(g({ endsAt: null }), [], now)).toBe(false);
  });
  it("is not open for access that is over, revoked, waiting or not begun", () => {
    for (const o of [{ endsAt: at(-1) }, { status: "REVOKED" as const }, { requiresApproval: true }, { startsAt: at(1) }]) expect(canExtend(g(o), [], now)).toBe(false);
  });
  it("is open outside the recurring hours", () => {
    expect(canExtend(g({ schedule: { timezone: "UTC", days: [1], start: "09:00", end: "10:00" } }), [], now)).toBe(true);
  });
  it("is closed when a request waits or other access lasts longer", () => {
    expect(canExtend(g(), [g({ id: "b", requiresApproval: true, startsAt: at(20), endsAt: at(44) })], now)).toBe(false);
    expect(canExtend(g(), [g({ id: "b", startsAt: at(20), endsAt: at(44) })], now)).toBe(false);
    expect(canExtend(g(), [g({ id: "b", endsAt: null })], now)).toBe(false);
  });
  it("is not closed by another resource, a refused request or access that ends sooner", () => {
    for (const o of [{ siteId: "other", endsAt: null }, { status: "DENIED" as const, endsAt: at(44) }, { endsAt: at(5) }]) expect(canExtend(g(), [g({ id: "b", ...o })], now)).toBe(true);
  });
});

describe("telling that access ends", () => {
  const t = (o: Partial<Parameters<typeof tellEnding>[0]> = {}) => tellEnding({ ...g(), createdAt: at(-240), toldFor: null, ...o }, [], now);
  it("tells once, in the last day", () => {
    expect(t()).toBe(true);
    expect(t({ endsAt: at(25) })).toBe(false);
    expect(t({ toldFor: at(20) })).toBe(false);
  });
  it("tells again when the end was moved", () => expect(t({ toldFor: at(-30) })).toBe(true));
  it("says nothing about access given for less than two days", () => {
    expect(t({ startsAt: at(-27) })).toBe(false);
    expect(t({ startsAt: null, createdAt: at(-4) })).toBe(false);
    expect(t({ startsAt: at(-28) })).toBe(true);
  });
});
