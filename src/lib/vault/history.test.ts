import { describe, expect, it } from "vitest";
import { HISTORY_KEEP, historyAfterReplacing, readHistory } from "./history";

const row = (over: Record<string, unknown> = {}) => ({
  secret: "cv1:AAAA",
  sealedTo: "keyA",
  extraSeals: { keyB: "cv1:BBBB" },
  secretSource: null,
  secretKind: "PASSWORD",
  targetHost: "10.0.0.5",
  targetPort: 3389,
  username: "ACME\\Administrator",
  history: null,
  ...over,
});

describe("password history", () => {
  it("keeps the replaced password with every seal and the target it was sealed for", () => {
    const h = historyAfterReplacing(row(), "rotated", new Date("2026-11-29T19:23:22Z"));
    expect(readHistory(h)).toEqual([
      { at: "2026-11-29T19:23:22.000Z", why: "rotated", target: { host: "10.0.0.5", port: 3389, username: "ACME\\Administrator" }, seals: { keyA: "cv1:AAAA", keyB: "cv1:BBBB" } },
    ]);
  });

  it("puts the newest first and keeps no more than the limit", () => {
    let history: unknown = null;
    for (let i = 0; i < HISTORY_KEEP + 3; i++) {
      history = historyAfterReplacing(row({ secret: `cv1:S${i}`, extraSeals: null, history }), "replaced", new Date(2026, 10, 1 + i));
    }
    const kept = readHistory(history);
    expect(kept).toHaveLength(HISTORY_KEEP);
    expect(kept[0].seals.keyA).toBe(`cv1:S${HISTORY_KEEP + 2}`);
  });

  it("keeps nothing for a password that is not sealed, a vault reference or a key", () => {
    expect(historyAfterReplacing(row({ sealedTo: null, secret: "legacy", extraSeals: null }), "replaced")).toBeUndefined();
    expect(historyAfterReplacing(row({ secretSource: "hashicorp" }), "replaced")).toBeUndefined();
    expect(historyAfterReplacing(row({ secretKind: "KEY" }), "replaced")).toBeUndefined();
  });

  it("does not record the same value twice in a row", () => {
    const once = historyAfterReplacing(row(), "replaced");
    expect(historyAfterReplacing(row({ history: once }), "replaced")).toBeUndefined();
  });

  it("ignores malformed entries when reading", () => {
    expect(readHistory([{ at: 1 }, null, "x", { at: "t", why: "rotated", target: { host: "h", port: 1, username: "u" }, seals: { k: "plain" } }])).toEqual([]);
    expect(readHistory(undefined)).toEqual([]);
  });
});
