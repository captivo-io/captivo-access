import { describe, it, expect } from "vitest";
import { badgeDot, badgeLabel, barPercent, cappedKeys, contactMailto, displayPlan, NON_COUNTED_KEYS, rowLevel, usageRows } from "./plan-summary";

describe("rowLevel: the shared 80% rule", () => {
  it("is ok at 79%", () => expect(rowLevel(79, 100)).toBe("ok"));
  it("is near at exactly 80%", () => expect(rowLevel(80, 100)).toBe("near"));
  it("is full at 100%", () => expect(rowLevel(100, 100)).toBe("full"));
  it("is over past the cap", () => expect(rowLevel(6, 5)).toBe("over"));
  it("treats the Free plan's single connector in use as full", () => expect(rowLevel(1, 1)).toBe("full"));
  it("is near with 4 of 5 resources", () => expect(rowLevel(4, 5)).toBe("near"));
  it("is ok with 3 of 5 resources", () => expect(rowLevel(3, 5)).toBe("ok"));
});

describe("badgeDot", () => {
  it("shows nothing under 80%", () => expect(badgeDot([{ used: 79, max: 100 }, { used: 0, max: 1 }])).toBeNull());
  it("is amber from 80%", () => expect(badgeDot([{ used: 80, max: 100 }])).toBe("warn"));
  it("is red at a cap, and the worst row wins", () => expect(badgeDot([{ used: 4, max: 5 }, { used: 1, max: 1 }])).toBe("limit"));
  it("is red over a cap", () => expect(badgeDot([{ used: 7, max: 5 }])).toBe("limit"));
  it("shows nothing with no caps", () => expect(badgeDot([])).toBeNull());
});

describe("labels and bars", () => {
  it("names the plan and the dot", () => {
    expect(badgeLabel("free", null)).toBe("Your plan: Free");
    expect(badgeLabel("free", "warn")).toBe("Your plan: Free — usage near a limit");
    expect(badgeLabel("pro", "limit")).toBe("Your plan: Pro — a limit is reached");
  });
  it("caps the bar at 100%", () => {
    expect(barPercent(7, 5)).toBe(100);
    expect(barPercent(2, 5)).toBe(40);
  });
  it("hides an unknown plan rather than naming the wrong one", () => {
    expect(displayPlan("trial")).toBeNull();
    expect(displayPlan("enterprise")).toBe("enterprise");
  });
  it("writes the contact like Captivo ID's", () => {
    expect(contactMailto("Acme")).toBe(`mailto:support@captivo.io?subject=${encodeURIComponent("Captivo Access Pro — Acme")}`);
  });
});

describe("usageRows", () => {
  it("lists only capped counted keys, in a fixed order", () => {
    const rows = usageRows({ maxSites: 5, maxConnectors: 1, maxRecordingRetentionDays: 30 }, { maxConnectors: 1, maxSites: 2 });
    expect(rows.map((r) => [r.label, r.used, r.max])).toEqual([["Connectors", 1, 1], ["Resources", 2, 5]]);
    expect(cappedKeys({ maxSites: 5, maxRecordingRetentionDays: 30 })).toEqual(["maxSites"]);
  });
  it("leaves only retention outside the counted keys", () => {
    expect(NON_COUNTED_KEYS).toEqual(["maxRecordingRetentionDays"]);
  });
});
