import { describe, it, expect } from "vitest";
import { certLifeLeft, healthProblems, peekHealth } from "./health";

describe("certLifeLeft", () => {
  const issued = new Date("2026-11-09T00:00:00Z");
  const expires = new Date("2027-02-07T00:00:00Z");
  it("is the share of the lifetime still ahead, from the served certificate's own dates", () => {
    const mid = issued.getTime() + (expires.getTime() - issued.getTime()) / 2;
    expect(certLifeLeft({ certIssuedAt: issued, certExpiresAt: expires }, mid)).toBeCloseTo(0.5);
    expect(certLifeLeft({ certIssuedAt: issued, certExpiresAt: expires }, expires.getTime() + 1)).toBe(0);
    expect(certLifeLeft({ certIssuedAt: issued, certExpiresAt: expires }, issued.getTime() - 1)).toBe(1);
  });
  it("is null without both dates", () => {
    expect(certLifeLeft({ certIssuedAt: null, certExpiresAt: expires })).toBeNull();
    expect(certLifeLeft({ certIssuedAt: expires, certExpiresAt: issued })).toBeNull();
  });
});

describe("peekHealth", () => {
  it("never probes: an unknown slug is simply absent", () => {
    expect(peekHealth(["never-probed"]).size).toBe(0);
  });
});

describe("healthProblems", () => {
  it("still reads a missing record and certificate", () => {
    expect(healthProblems({ slug: "a", host: "", dns: "missing", dnsAddresses: [], cert: "missing", certExpiresAt: null, certIssuedAt: null, certDaysLeft: null, checkedAt: new Date() })).toEqual(["DNS record missing", "certificate not served"]);
  });
});
