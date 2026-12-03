import { describe, expect, it } from "vitest";
import { erasureNote } from "./erasure-note";

describe("erasure note", () => {
  it("names an offline connector and when it was last seen", () => {
    expect(erasureNote({ connectors: [{ name: "LAB Connector", online: false, lastSeenAt: "2026-11-28T20:19:49Z" }], removed: 0 }))
      .toBe("Waiting for LAB Connector (offline since Nov 28). Erased when it reconnects.");
  });
  it("says the offline ones first when some are online", () => {
    expect(erasureNote({ connectors: [{ name: "Home", online: true, lastSeenAt: null }, { name: "A", online: false, lastSeenAt: null }, { name: "B", online: false, lastSeenAt: null }], removed: 0 }))
      .toBe("Waiting for A (offline), B (offline). Erased when they reconnect.");
  });
  it("waits on an online connector's confirmation", () => {
    expect(erasureNote({ connectors: [{ name: "Home", online: true, lastSeenAt: null }], removed: 0 })).toBe("Waiting for Home to confirm.");
  });
  it("never promises an erasure a removed connector owes", () => {
    expect(erasureNote({ connectors: [], removed: 1 })).toBe("Its connector was removed, so this erasure can't be confirmed.");
    expect(erasureNote({ connectors: [], removed: 0 })).toBe("No connector is left to confirm this erasure.");
  });
  it("says so when every holder confirmed and only the row is left", () => {
    expect(erasureNote({ connectors: [], removed: 0, settled: true }))
      .toBe("Every connector holding it confirmed the erasure. It leaves this list on their next check-in.");
  });
  it("falls back to the general line without details", () => {
    expect(erasureNote(undefined)).toBe("Removed when its connector confirms");
  });
});
