import { describe, expect, it } from "vitest";
import { packEvents, recBody } from "../batch";

const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("recording batches", () => {
  it("keeps a small batch in one body", () => {
    const events = [{ type: 3, t: 1 }, { type: 3, t: 2 }];
    expect(packEvents(events, 1000)).toEqual([JSON.stringify(events)]);
  });

  it("splits a big batch into bodies under the limit, in order, losing nothing", () => {
    const events = Array.from({ length: 200 }, (_, i) => ({ type: 3, i, text: "ğüşİöç".repeat(20) }));
    const parts = packEvents(events, 4096);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(bytes(p)).toBeLessThanOrEqual(4096);
    expect(parts.flatMap((p) => JSON.parse(p))).toEqual(events);
  });

  it("sends an event bigger than the limit on its own", () => {
    const big = { type: 2, data: "x".repeat(5000) };
    const parts = packEvents([{ a: 1 }, big, { b: 2 }], 1000);
    expect(parts.map((p) => JSON.parse(p))).toEqual([[{ a: 1 }], [big], [{ b: 2 }]]);
  });

  it("builds the body the data-plane expects", () => {
    expect(JSON.parse(recBody('k"1', 7, '[{"a":1}]'))).toEqual({ recordingKey: 'k"1', seq: 7, events: [{ a: 1 }] });
  });
});
