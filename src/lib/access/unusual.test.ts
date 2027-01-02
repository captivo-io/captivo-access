import { describe, it, expect } from "vitest";
import { ownOnly, networkOf, unusual, unusualText, type Opened } from "./unusual";

const at = (d: string) => new Date(d);
// Twelve working days, two connections each, 09:00 and 15:00 in Istanbul.
const habit: Opened[] = Array.from({ length: 12 }, (_, i) => `2026-12-${String(i + 7).padStart(2, "0")}`)
  .flatMap((d) => [{ at: at(`${d}T06:00:00Z`), ip: "203.0.113.5" }, { at: at(`${d}T12:00:00Z`), ip: "203.0.200.9" }]);
const Z = "Europe/Istanbul";
const now = (t: string, ip: string | null = "203.0.113.5") => ({ at: at(t), ip });

describe("unusual", () => {
  it("says nothing about the usual network and hours", () => {
    expect(unusual(now("2026-12-22T08:00:00Z"), habit, Z)).toEqual([]);
    expect(unusual(now("2026-12-22T08:00:00Z", "203.0.77.1"), habit, Z)).toEqual([]);
  });
  it("tells of a network not seen before, once", () => {
    const n = now("2026-12-22T08:00:00Z", "198.51.100.7");
    expect(unusual(n, habit, Z)).toEqual(["network"]);
    expect(unusual(now("2026-12-22T08:01:00Z", "198.51.9.9"), [...habit, n], Z)).toEqual([]);
  });
  it("tells of an hour far from any other, in the workspace's zone, across midnight", () => {
    expect(unusual(now("2026-12-22T00:30:00Z"), habit, Z)).toEqual(["hour"]); // 03:30
    expect(unusual(now("2026-12-22T04:30:00Z"), habit, Z)).toEqual([]); // 07:30, within two hours of 09:00
    const late = habit.map((o) => ({ ...o, at: new Date(o.at.getTime() + 14.5 * 3_600_000) })); // 23:30 and 05:30
    expect(unusual(now("2026-12-24T22:10:00Z"), late, Z)).toEqual([]); // 01:10
  });
  it("needs a habit to compare with", () => {
    expect(unusual(now("2026-12-22T00:30:00Z", "198.51.100.7"), habit.slice(0, 4), Z)).toEqual([]);
    expect(unusual(now("2026-12-10T12:30:00Z", "198.51.100.7"), habit.slice(0, 7), Z)).toEqual([]); // known for three days
    expect(unusual(now("2026-12-22T00:30:00Z"), habit.slice(0, 18), Z)).toEqual([]); // nine days
  });
  it("forgets after 90 days, and an unknown address is not a new one", () => {
    const old = { at: at("2026-08-01T08:00:00Z"), ip: "198.51.100.7" };
    expect(unusual(now("2026-12-22T08:00:00Z", "198.51.100.7"), [old, ...habit], Z)).toEqual(["network"]);
    expect(unusual(now("2026-12-22T08:00:00Z", null), habit, Z)).toEqual([]);
  });
  it("writes what it found", () => {
    expect(unusualText(["network", "hour"], true)).toHaveLength(3);
    expect(unusualText(["hour"], false).join(" ")).toMatch(/around this hour/);
  });
});

describe("networkOf", () => {
  it("takes the block an address is in", () => {
    expect(networkOf("10.6.39.39")).toBe("10.6");
    expect(networkOf("::ffff:10.6.1.1")).toBe("10.6");
    expect(networkOf("2001:0db8:1::5")).toBe("2001:db8");
    expect(networkOf("2001:db8:9:9:9:9:9:9")).toBe("2001:db8");
    expect(networkOf("2001::1")).toBe("2001:0");
    expect(networkOf("::1")).toBe("0:0");
    expect(networkOf("fe80::1%eth0")).toBe("fe80:0");
    for (const x of [null, "", "x", "1.2.3"]) expect(networkOf(x)).toBeNull();
  });
});

describe("ownOnly", () => {
  const at = (h: number) => new Date(Date.UTC(2027, 0, 1, h));
  it("drops a disowned network up to when it was disowned, and nothing else", () => {
    const past = [{ at: at(1), ip: "198.51.100.7" }, { at: at(2), ip: "203.0.113.5" }, { at: at(3), ip: null }, { at: at(9), ip: "198.51.1.1" }];
    expect(ownOnly(past, [{ at: at(5), ip: "198.51.100.7" }])).toEqual(past.slice(1));
    expect(ownOnly(past, [{ at: at(5), ip: null }])).toEqual(past);
  });
});
