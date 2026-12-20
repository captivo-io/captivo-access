import { describe, expect, it } from "vitest";
import { formatDisplay } from "./display";

const AT = "2026-12-03T07:06:07Z";

describe("console date format", () => {
  it("prints day, short month, year, 24h time and the zone offset (en-GB)", () => {
    expect(formatDisplay(AT, "datetime", "Europe/Istanbul")).toBe("3 Dec 2026, 10:06 GMT+3");
    expect(formatDisplay(AT, "full", "Europe/Istanbul")).toBe("3 Dec 2026, 10:06:07 GMT+3");
  });

  it("has date-only, time-only and compact forms", () => {
    expect(formatDisplay(AT, "date", "Europe/Istanbul")).toBe("3 Dec 2026");
    expect(formatDisplay(AT, "shortdate", "Europe/Istanbul")).toBe("3 Dec 2026");
    expect(formatDisplay(AT, "time", "Europe/Istanbul")).toBe("10:06");
    expect(formatDisplay(AT, "short", "Europe/Istanbul")).toBe("3 Dec, 10:06");
  });

  it("uses 24-hour time past noon and labels UTC", () => {
    expect(formatDisplay("2026-12-03T21:30:00Z", "datetime", "UTC")).toMatch(/^3 Dec 2026, 21:30 (GMT|UTC)/);
  });

  it("prints nothing for an invalid value", () => {
    expect(formatDisplay("not a date")).toBe("");
  });
});

describe("workspace times and offsets", () => {
  const at = new Date("2026-12-03T07:06:00Z");
  it("formatWorkspaceTime: the zone with its offset, or UTC labelled UTC", async () => {
    const { formatWorkspaceTime } = await import("./display");
    expect(formatWorkspaceTime(at, "datetime", "Europe/Istanbul")).toBe("3 Dec 2026, 10:06 GMT+3");
    expect(formatWorkspaceTime(at, "datetime", null)).toBe("3 Dec 2026, 07:06 UTC");
    expect(formatWorkspaceTime(at, "datetime", "UTC")).toBe("3 Dec 2026, 07:06 UTC");
  });
  it("offsetName / offsetMinutes / formatClock", async () => {
    const { offsetName, offsetMinutes, formatClock } = await import("./display");
    expect(offsetName("Asia/Kolkata", at)).toBe("GMT+5:30");
    expect(offsetMinutes("America/St_Johns", at)).toBe(-210);
    expect(offsetMinutes("UTC", at)).toBe(0);
    expect(formatClock(at, "Europe/Istanbul")).toBe("10:06 GMT+3");
  });
});
