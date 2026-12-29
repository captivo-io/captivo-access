import { describe, expect, it } from "vitest";
import { canPan, clampView, desktopSize, fitScale, HOME, panBy, reveal, zoomAt } from "./view";

const g = { area: { width: 400, height: 800 }, content: { width: 400, height: 250 } };

describe("the remote screen inside a phone's visible area", () => {
  it("fits and centres", () => {
    expect(fitScale({ width: 1280, height: 800 }, { width: 640, height: 800 })).toBe(0.5);
    expect(clampView(HOME, g)).toEqual({ zoom: 1, x: 0, y: 275 });
    expect(canPan(HOME, g)).toBe(false);
  });
  it("keeps the pinched point in place", () => {
    const v = zoomAt(clampView(HOME, g), 4, 100, 400, g);
    expect(v.zoom).toBe(4);
    expect(v.x).toBe(-300);
    expect(v.y).toBe(-100);
  });
  it("never leaves a gap, and never zooms past the limits", () => {
    expect(panBy({ zoom: 4, x: -300, y: -100 }, 9999, -9999, g)).toEqual({ zoom: 4, x: 0, y: -200 });
    expect(zoomAt({ zoom: 4, x: 0, y: 0 }, 100, 0, 0, g).zoom).toBe(5);
    expect(zoomAt({ zoom: 2, x: 0, y: 0 }, 0.01, 0, 0, g)).toEqual({ zoom: 1, x: 0, y: 275 });
  });
  it("shows the pointer above the keyboard", () => {
    const kb = { area: { width: 400, height: 300 }, content: { width: 400, height: 780 } };
    const v = reveal(clampView(HOME, kb), 200, 700, kb);
    expect(700 + v.y).toBeLessThanOrEqual(300 - 48);
    expect(v.y).toBeGreaterThanOrEqual(300 - 780);
    expect(reveal(v, 200, 700, kb)).toEqual(v);
  });
  it("gives a desktop enough room in the shape of the phone", () => {
    expect(desktopSize({ width: 390, height: 664 })).toEqual({ width: 800, height: 1362 });
    expect(desktopSize({ width: 750, height: 340 })).toEqual({ width: 1324, height: 600 });
    expect(desktopSize({ width: 1024, height: 1366 })).toEqual({ width: 1024, height: 1366 });
  });
});
