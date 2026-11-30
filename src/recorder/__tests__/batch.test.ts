import { describe, expect, it } from "vitest";
import { packEvents, recBodies, recBody, splitText } from "../batch";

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

  it("sends an event too big for a body as text pieces that join back into its line", () => {
    const big = { type: 2, data: 'x"é\\😀\n'.repeat(3000) };
    const bodies = recBodies("k", 5, [{ a: 1 }, big, { b: 2 }], 4096);
    for (const b of bodies) expect(bytes(b)).toBeLessThanOrEqual(4096 + 64);
    const parsed = bodies.map((b) => JSON.parse(b));
    expect(parsed.map((p) => p.seq)).toEqual(parsed.map((_, i) => 5 + i));
    // What the data-plane stores: events + "\n", or a text piece as is.
    const stored = parsed.map((p) => ("text" in p ? p.text : JSON.stringify(p.events) + "\n")).join("");
    const lines = stored.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.flat()).toEqual([{ a: 1 }, big, { b: 2 }]);
    const texts = parsed.filter((p) => "text" in p);
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.slice(0, -1).every((p) => !p.text.endsWith("\n"))).toBe(true);
    expect(texts[texts.length - 1].text.endsWith("\n")).toBe(true);
  });

  it("never cuts a character in two", () => {
    const s = "a😀".repeat(1000);
    const pieces = splitText(s, 7);
    expect(pieces.join("")).toBe(s);
    for (const p of pieces) {
      expect(p).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
      expect(bytes(JSON.stringify(p)) - 2).toBeLessThanOrEqual(7);
    }
  });

  it("builds the body the data-plane expects", () => {
    expect(JSON.parse(recBody('k"1', 7, '[{"a":1}]'))).toEqual({ recordingKey: 'k"1', seq: 7, events: [{ a: 1 }] });
  });
});
