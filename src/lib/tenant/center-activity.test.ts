import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

const { activitySeries, activityWindowStart, ACTIVITY_HOURS } = await import("./center-activity");

describe("activityWindowStart", () => {
  it("opens 23 hours before the start of the tenant's current hour", () => {
    const now = new Date("2026-12-03T14:37:12.345Z");
    expect(activityWindowStart(now, "Europe/Istanbul").toISOString()).toBe("2026-12-02T15:00:00.000Z");
    expect(activityWindowStart(now, "UTC").toISOString()).toBe("2026-12-02T15:00:00.000Z");
  });

  it("a half-hour zone starts its buckets at :30 UTC", () => {
    // 14:37Z is 20:07 in Kolkata; that hour started at 14:30Z.
    const now = new Date("2026-12-03T14:37:12.345Z");
    expect(activityWindowStart(now, "Asia/Kolkata").toISOString()).toBe("2026-12-02T15:30:00.000Z");
    // 14:20Z is 19:50 there; that hour started at 13:30Z.
    expect(activityWindowStart(new Date("2026-12-03T14:20:00Z"), "Asia/Kolkata").toISOString()).toBe("2026-12-02T14:30:00.000Z");
  });

  it("an unknown zone falls back to UTC instead of throwing", () => {
    const now = new Date("2026-12-03T14:37:12.345Z");
    expect(activityWindowStart(now, "Not/AZone").toISOString()).toBe("2026-12-02T15:00:00.000Z");
  });
});

describe("activitySeries", () => {
  it("is always 24 integers, oldest first, empty hours as 0", () => {
    const s = activitySeries([{ b: 0, c: 3 }, { b: 23, c: BigInt(5) }]);
    const parts = s.split(",");
    expect(parts).toHaveLength(ACTIVITY_HOURS);
    expect(parts[0]).toBe("3");
    expect(parts[23]).toBe("5");
    expect(parts.slice(1, 23).every((p) => p === "0")).toBe(true);
  });

  it("drops buckets outside the window (a start time in the future)", () => {
    expect(activitySeries([{ b: 24, c: 7 }, { b: -1, c: 2 }])).toBe(new Array(24).fill("0").join(","));
  });

  it("no rows is a flat series, not an empty string", () => {
    expect(activitySeries([])).toBe(new Array(24).fill("0").join(","));
  });
});
