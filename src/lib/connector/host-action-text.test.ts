import { describe, expect, it } from "vitest";
import { hostActionText, sinceText, stalledFor, STALL_AFTER_MS } from "./host-action-text";
import type { HostActionStatus } from "./telemetry";

const at = "2026-12-03T08:32:36.000Z";
const t0 = Date.parse(at);
const st = (over: Partial<HostActionStatus> = {}): HostActionStatus =>
  ({ id: "act_1", action: "update", state: "preparing", version: "2.92.2", from: "2.86.0", detail: "downloading 2.92.2", at, ...over }) as HostActionStatus;

describe("update band text", () => {
  it("names the image being downloaded when the updater says which", () => {
    expect(hostActionText(st({ detail: "downloading 2.92.2: kasm-browser (3/4)" }), t0)).toBe("Updating to 2.92.2: downloading kasm-browser (3 of 4).");
  });

  it("keeps the old line for an updater that only names the version", () => {
    expect(hostActionText(st(), t0 + 60_000)).toBe("Updating to 2.92.2: downloading.");
  });

  it("says when the signatures are being checked, and why an update stopped there", () => {
    expect(hostActionText(st({ detail: "checking the release signatures of 2.92.2" }), t0)).toBe("Updating to 2.92.2: checking the release signatures.");
    expect(hostActionText(st({ state: "failed", detail: "the release signature of x could not be verified; nothing was changed: it has no release signature" }), t0)).toContain("nothing was changed");
  });

  it("says so when a download has not moved for a long time, instead of downloading forever", () => {
    const text = hostActionText(st(), t0 + 80 * 60_000);
    expect(text).toContain("No progress for 1 h 20 min: the updater on the host may have stopped.");
    expect(text).toContain("keeps running its current version");
    expect(text).toContain("docker logs captivo-updater");
    expect(stalledFor(st(), t0 + STALL_AFTER_MS - 1)).toBeNull();
    expect(stalledFor(st(), t0 + STALL_AFTER_MS)).toBe(STALL_AFTER_MS);
  });

  it("never calls a finished or waiting update stalled", () => {
    for (const state of ["done", "failed", "rolled_back", "waiting_idle"] as const) {
      expect(stalledFor(st({ state }), t0 + 10 * 60 * 60_000)).toBeNull();
    }
    expect(stalledFor(st({ at: undefined }), t0 + 10 * 60 * 60_000)).toBeNull();
  });

  it("writes durations plainly", () => {
    expect(sinceText(40 * 60_000)).toBe("40 min");
    expect(sinceText(120 * 60_000)).toBe("2 h");
    expect(sinceText(30_000)).toBe("1 min");
  });
});
