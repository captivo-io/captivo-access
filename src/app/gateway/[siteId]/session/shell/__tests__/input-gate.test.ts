import { describe, it, expect, vi } from "vitest";
import { InputGate, type GateKeyboard, type GateMouse } from "../input-gate";

const keyboard = () => {
  const kb: GateKeyboard & { released: number } = { released: 0, onkeydown: null, onkeyup: null, reset: vi.fn(() => { kb.released += 1; kb.onkeyup?.(0xffe3); }) };
  return kb;
};
const mouse = (): GateMouse => ({ onmousedown: null, onmouseup: null, onmousemove: null });

describe("InputGate", () => {
  it("forwards keys until held, and releases held modifiers on the way out", () => {
    const g = new InputGate();
    const kb = keyboard();
    const kd = vi.fn(() => false), ku = vi.fn(() => false);
    g.attachKeyboard(kb, kd, ku);
    expect(kb.onkeydown).toBe(kd);
    g.hold("clipboard");
    expect(kb.onkeydown).toBeNull();
    expect(kb.onkeyup).toBeNull();
    // reset() ran while the handlers were still set, so the remote got the key-up.
    expect(ku).toHaveBeenCalledWith(0xffe3);
    g.hold("panel");
    g.free("clipboard");
    expect(kb.onkeydown).toBeNull();
    g.free("panel");
    expect(kb.onkeydown).toBe(kd);
    expect(kb.onkeyup).toBe(ku);
  });

  it("stop() hands keyboard and mouse back to the page for good", () => {
    const g = new InputGate();
    const kb = keyboard(), m = mouse();
    const send = vi.fn();
    g.attachKeyboard(kb, () => false, () => false);
    g.attachMouse(m, send);
    expect(m.onmousemove).toBe(send);
    g.stop();
    expect(g.isStopped).toBe(true);
    expect(kb.onkeydown).toBeNull();
    expect(m.onmousedown).toBeNull();
    expect(m.onmouseup).toBeNull();
    expect(m.onmousemove).toBeNull();
    // Closing an overlay after the failure must not give the keys back to the remote.
    g.hold("clipboard");
    g.free("clipboard");
    expect(kb.onkeydown).toBeNull();
  });

  it("devices attached after stop() never get handlers", () => {
    const g = new InputGate();
    g.stop();
    const kb = keyboard(), m = mouse();
    g.attachKeyboard(kb, () => false, () => false);
    g.attachMouse(m, vi.fn());
    expect(kb.onkeydown).toBeNull();
    expect(m.onmousedown).toBeNull();
  });

  it("detach() clears the handlers without stopping the gate", () => {
    const g = new InputGate();
    const kb = keyboard();
    g.attachKeyboard(kb, () => false, () => false);
    g.detach();
    expect(kb.onkeydown).toBeNull();
    expect(g.isStopped).toBe(false);
    const kb2 = keyboard();
    const kd = () => false;
    g.attachKeyboard(kb2, kd, () => false);
    expect(kb2.onkeydown).toBe(kd);
  });
});
