import { describe, expect, it } from "vitest";
import type { GrantWindow } from "./classify";
import { accessEnd } from "./until";

const NOW = new Date("2026-07-27T12:00:00Z"); // a Monday, 15:00 in Istanbul
const g = (o: Partial<GrantWindow> = {}): GrantWindow => ({ status: "ACTIVE", startsAt: null, endsAt: null, requiresApproval: false, approvedAt: null, schedule: null, ...o });
const hours = (start: string, end: string, days = [1, 2, 3, 4, 5]) => ({ timezone: "Europe/Istanbul", days, start, end });
const at = (r: ReturnType<typeof accessEnd>) => r && `${r.at.toISOString()} ${r.reason}`;

describe("accessEnd", () => {
  it("has none for a grant without an end, whatever the others say", () => {
    expect(accessEnd([g()], NOW)).toBeNull();
    expect(accessEnd([g({ endsAt: new Date("2026-07-27T13:00:00Z") }), g()], NOW)).toBeNull();
  });
  it("is the grant's end, to the moment the access check says no", () => {
    expect(at(accessEnd([g({ endsAt: new Date("2026-07-27T13:00:00Z") })], NOW))).toBe("2026-07-27T13:00:00.001Z expired");
  });
  it("is the end of today's hours, in the schedule's zone, last minute included", () => {
    expect(at(accessEnd([g({ schedule: hours("09:00", "18:00") })], NOW))).toBe("2026-07-27T15:01:00.000Z off_schedule");
    expect(at(accessEnd([g({ schedule: hours("09:00", "18:00"), endsAt: new Date("2026-07-27T13:00:00Z") })], NOW))).toBe("2026-07-27T13:00:00.001Z expired");
  });
  it("goes on into a window or a grant that follows", () => {
    expect(at(accessEnd([g({ schedule: hours("00:00", "23:59", [1, 2]) })], NOW))).toBe("2026-07-28T21:00:00.000Z off_schedule");
    const next = g({ startsAt: new Date("2026-07-27T12:30:00Z"), endsAt: new Date("2026-07-27T14:00:00Z") });
    expect(at(accessEnd([g({ endsAt: new Date("2026-07-27T13:00:00Z") }), next], NOW))).toBe("2026-07-27T14:00:00.001Z expired");
  });
  it("names an end days away, and none for open all week", () => {
    expect(at(accessEnd([g({ endsAt: new Date("2026-08-27T13:00:00Z") })], NOW))).toBe("2026-08-27T13:00:00.001Z expired");
    expect(accessEnd([g({ schedule: hours("00:00", "23:59", [0, 1, 2, 3, 4, 5, 6]) })], NOW)).toBeNull();
  });
  it("counts only grants that allow: a withdrawn one holds nothing open", () => {
    expect(at(accessEnd([g({ status: "REVOKED" }), g({ endsAt: new Date("2026-07-27T13:00:00Z") })], NOW))).toBe("2026-07-27T13:00:00.001Z expired");
  });
});
