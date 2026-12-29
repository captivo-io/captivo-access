// Turns fingers on a remote screen into mouse actions. Two ways of working:
//   touch     what is under the finger is what gets clicked
//   trackpad  the finger moves the pointer, as on a laptop
// In both: hold = right-click, hold then move (or tap, then press and move) =
// drag, two fingers = scroll, pinch = zoom, two-finger tap = right-click,
// three-finger tap = keyboard. No DOM here; shell/mobile-touch.ts feeds it.

export type TouchMode = "touch" | "trackpad";
export interface Finger { id: number; x: number; y: number }

export interface GestureActions {
  /** `repeat`: a second tap at the same place, to be sent to the same spot so it is a double-click. */
  tap(x: number, y: number, repeat: boolean): void;
  rightTap(x: number, y: number): void;
  /** Trackpad mode: move the pointer by this much. */
  point(dx: number, dy: number): void;
  scrollStart(x: number, y: number): void;
  scroll(dy: number): void;
  pan(dx: number, dy: number): void;
  zoom(factor: number, x: number, y: number): void;
  dragStart(x: number, y: number): void;
  dragMove(x: number, y: number, dx: number, dy: number): void;
  dragEnd(): void;
  keyboard(): void;
  /** A hold was recognised (feedback for the user). */
  hold(x: number, y: number): void;
  /** Touch mode: whether one finger moves the view (there is more to see) instead of scrolling. */
  pans(): boolean;
}

export const HOLD_MS = 450;
const REPEAT_MS = 350;
const REPEAT_PX = 32;
const MOVE_PX = 9;
const MULTI_TAP_MS = 450;
const PINCH_PX = 22;

type State = "idle" | "press" | "held" | "point" | "scroll" | "pan" | "drag" | "two" | "scroll2" | "pinch" | "three" | "done";

const middle = (f: Finger[]) => ({ x: (f[0].x + f[1].x) / 2, y: (f[0].y + f[1].y) / 2, dist: Math.hypot(f[0].x - f[1].x, f[0].y - f[1].y) });

export class Gestures {
  mode: TouchMode;
  private state: State = "idle";
  private origin = { x: 0, y: 0 };
  private last = { x: 0, y: 0 };
  private pair = { x: 0, y: 0, dist: 1 };
  private startedAt = 0;
  private repeat = false;
  private lastTap = { at: -Infinity, x: 0, y: 0 };
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private act: GestureActions, mode: TouchMode) { this.mode = mode; }

  start(fingers: Finger[], now: number): void {
    if (this.state === "drag" || this.state === "done") return;
    if (this.state === "idle") this.startedAt = now; // several fingers may land at once
    if (fingers.length === 1) {
      const { x, y } = fingers[0];
      this.state = "press";
      this.origin = { x, y };
      this.last = { x, y };
      this.repeat = now - this.lastTap.at < REPEAT_MS && Math.hypot(x - this.lastTap.x, y - this.lastTap.y) < REPEAT_PX;
      this.clearTimer();
      this.timer = setTimeout(() => { this.state = "held"; this.act.hold(x, y); }, HOLD_MS);
      return;
    }
    this.clearTimer();
    if (fingers.length === 2) {
      this.state = "two";
      this.pair = middle(fingers);
      this.origin = { x: this.pair.x, y: this.pair.y };
    } else {
      this.state = "three";
      this.origin = { x: fingers[0].x, y: fingers[0].y };
    }
  }

  move(fingers: Finger[]): void {
    if (fingers.length === 0) return;
    const f = fingers[0];
    const far = Math.hypot(f.x - this.origin.x, f.y - this.origin.y);
    switch (this.state) {
      case "press":
        if (far < MOVE_PX) return;
        this.clearTimer();
        if (this.repeat) { this.beginDrag(); break; }
        if (this.mode === "trackpad") this.state = "point";
        else if (this.act.pans()) this.state = "pan";
        else { this.state = "scroll"; this.act.scrollStart(this.origin.x, this.origin.y); }
        break;
      case "held":
        if (far < MOVE_PX) return;
        this.beginDrag();
        break;
      case "three":
        if (far > 3 * MOVE_PX) this.state = "done";
        return;
      case "two": {
        if (fingers.length < 2) return;
        const m = middle(fingers);
        if (Math.abs(m.dist - this.pair.dist) > PINCH_PX) { this.state = "pinch"; this.pair = m; }
        else if (Math.hypot(m.x - this.origin.x, m.y - this.origin.y) > MOVE_PX) {
          this.state = "scroll2";
          this.act.scrollStart(this.origin.x, this.origin.y);
          this.pair = { ...m, x: this.origin.x, y: this.origin.y };
        } else return;
        break;
      }
    }

    if (this.state === "pinch" || this.state === "scroll2") {
      if (fingers.length < 2) return;
      const m = middle(fingers);
      if (this.state === "scroll2") this.act.scroll(m.y - this.pair.y);
      else {
        this.act.zoom(m.dist / Math.max(1, this.pair.dist), m.x, m.y);
        this.act.pan(m.x - this.pair.x, m.y - this.pair.y);
      }
      this.pair = m;
      return;
    }

    const dx = f.x - this.last.x, dy = f.y - this.last.y;
    this.last = { x: f.x, y: f.y };
    if (this.state === "point") this.act.point(dx, dy);
    else if (this.state === "pan") this.act.pan(dx, dy);
    else if (this.state === "scroll") this.act.scroll(dy);
    else if (this.state === "drag") this.act.dragMove(f.x, f.y, dx, dy);
  }

  /** `remaining`: fingers still down. The gesture is over when none is. */
  end(remaining: number, now: number): void {
    this.clearTimer();
    if (remaining > 0) return;
    const { x, y } = this.origin;
    const state = this.state;
    const quick = now - this.startedAt < MULTI_TAP_MS;
    this.state = "idle";
    if (state === "press") {
      this.act.tap(x, y, this.repeat);
      this.lastTap = { at: now, x, y };
      return;
    }
    this.lastTap = { at: -Infinity, x: 0, y: 0 };
    if (state === "held" || (state === "two" && quick)) this.act.rightTap(x, y);
    else if (state === "three" && quick) this.act.keyboard();
    else if (state === "drag") this.act.dragEnd();
  }

  cancel(): void {
    this.clearTimer();
    if (this.state === "drag") this.act.dragEnd();
    this.state = "idle";
  }

  private beginDrag(): void {
    this.state = "drag";
    this.act.dragStart(this.origin.x, this.origin.y);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
