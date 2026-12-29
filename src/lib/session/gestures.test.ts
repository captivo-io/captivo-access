import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Gestures, HOLD_MS, type GestureActions, type TouchMode } from "./gestures";

let calls: string[];
let pans = false;
const names = ["tap", "rightTap", "point", "scrollStart", "scroll", "pan", "zoom", "dragStart", "dragMove", "dragEnd", "keyboard", "hold"] as const;
function make(mode: TouchMode) {
  const act = { pans: () => pans } as unknown as GestureActions;
  for (const n of names) (act as unknown as Record<string, unknown>)[n] = (...a: unknown[]) => { calls.push([n, ...a].join(" ")); };
  return new Gestures(act, mode);
}
const f = (...p: [number, number][]) => p.map(([x, y], id) => ({ id, x, y }));
const kinds = () => calls.map((c) => c.split(" ")[0]);

describe("touch gestures", () => {
  beforeEach(() => { vi.useFakeTimers(); calls = []; pans = false; });
  afterEach(() => vi.useRealTimers());

  it("tap, and a second one close by is a repeat (double-click)", () => {
    const g = make("touch");
    g.start(f([10, 10]), 0); g.end(0, 80);
    g.start(f([18, 14]), 200); g.end(0, 260);
    g.start(f([18, 14]), 2000); g.end(0, 2050);
    expect(calls).toEqual(["tap 10 10 false", "tap 18 14 true", "tap 18 14 false"]);
  });
  it("hold is a right-click when released, a drag when moved", () => {
    const g = make("touch");
    g.start(f([10, 10]), 0); vi.advanceTimersByTime(HOLD_MS); g.end(0, 600);
    expect(calls).toEqual(["hold 10 10", "rightTap 10 10"]);
    calls = [];
    g.start(f([10, 10]), 2000); vi.advanceTimersByTime(HOLD_MS); g.move(f([40, 10])); g.end(0, 3000);
    expect(calls).toEqual(["hold 10 10", "dragStart 10 10", "dragMove 40 10 30 0", "dragEnd"]);
  });
  it("tap, then press and move drags", () => {
    const g = make("touch");
    g.start(f([10, 10]), 0); g.end(0, 60); g.start(f([10, 10]), 160); g.move(f([10, 60])); g.end(0, 400);
    expect(kinds()).toEqual(["tap", "dragStart", "dragMove", "dragEnd"]);
  });
  it("one finger scrolls, moves the view when there is more to see, or moves the pointer", () => {
    const swipe = (m: TouchMode) => { calls = []; const g = make(m); g.start(f([50, 50]), 0); g.move(f([50, 80])); g.end(0, 100); return kinds(); };
    expect(swipe("touch")).toEqual(["scrollStart", "scroll"]);
    pans = true;
    expect(swipe("touch")).toEqual(["pan"]);
    expect(swipe("trackpad")).toEqual(["point"]);
  });
  it("two fingers: scroll, pinch or right-click", () => {
    const g = make("trackpad");
    g.start(f([50, 50]), 0); g.start(f([50, 50], [90, 50]), 10); g.move(f([50, 80], [90, 80])); g.end(1, 90); g.end(0, 100);
    expect(calls).toEqual(["scrollStart 70 50", "scroll 30"]);
    calls = [];
    g.start(f([50, 50]), 1000); g.start(f([50, 50], [90, 50]), 1010); g.move(f([30, 50], [110, 50])); g.move(f([0, 50], [160, 50])); g.end(0, 1200);
    expect(calls).toEqual(["zoom 1 70 50", "pan 0 0", "zoom 2 80 50", "pan 10 0"]);
    calls = [];
    g.start(f([50, 50]), 2000); g.start(f([50, 50], [90, 50]), 2010); g.end(1, 2080); g.end(0, 2090);
    expect(kinds()).toEqual(["rightTap"]);
  });
  it("three fingers open the keyboard; a cancelled drag lets the button go", () => {
    const g = make("touch");
    g.start(f([1, 1], [50, 1]), 5000); g.start(f([1, 1], [50, 1], [99, 1]), 5009); g.end(2, 5090); g.end(0, 5100);
    expect(calls).toEqual(["keyboard"]);
    calls = [];
    g.start(f([10, 10]), 9000); vi.advanceTimersByTime(HOLD_MS); g.move(f([40, 10])); g.cancel();
    expect(kinds()).toEqual(["hold", "dragStart", "dragMove", "dragEnd"]);
  });
});
