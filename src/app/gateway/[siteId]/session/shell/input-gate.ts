// Decides when the remote session receives the user's keyboard and mouse.
//
// Guacamole.Keyboard listens on the whole document (capture phase) and cancels
// every key its handler takes, so while it is attached no key reaches anything
// else on the page: Tab cannot move focus, Enter cannot press a button. Its
// listener only acts while onkeydown/onkeyup are set, so taking the handlers off
// hands the keyboard back to the page.
//
// Holds pause input while an overlay needs the keyboard (the clipboard panel,
// the Controls panel). stop() ends input for good once the session failed or was
// ended: the error and "session ended" dialogs must get the keyboard and mouse.

export type KeyHandler = (keysym: number) => boolean | void;
export interface GateKeyboard { reset(): void; onkeydown: KeyHandler | null; onkeyup: KeyHandler | null }
export type MouseHandler = (state: unknown) => void;
export interface GateMouse { onmousedown: MouseHandler | null; onmouseup: MouseHandler | null; onmousemove: MouseHandler | null }

export class InputGate {
  private holds = new Set<string>();
  private stopped = false;
  private kb: GateKeyboard | null = null;
  private keys: { kd: KeyHandler; ku: KeyHandler } | null = null;
  private mouse: GateMouse | null = null;

  get isStopped(): boolean { return this.stopped; }
  /** True while key presses are forwarded to the remote. */
  get keyboardOn(): boolean { return !this.stopped && this.holds.size === 0; }

  attachKeyboard(kb: GateKeyboard, kd: KeyHandler, ku: KeyHandler): void {
    this.kb = kb;
    this.keys = { kd, ku };
    this.apply();
  }

  attachMouse(mouse: GateMouse, send: MouseHandler): void {
    this.mouse = mouse;
    if (this.stopped) return;
    mouse.onmousedown = send;
    mouse.onmouseup = send;
    mouse.onmousemove = send;
  }

  /** Forget the devices (the viewer is being torn down); their handlers are cleared. */
  detach(): void {
    this.silenceKeyboard();
    this.silenceMouse();
    this.kb = null;
    this.keys = null;
    this.mouse = null;
  }

  hold(reason: string): void { this.holds.add(reason); this.apply(); }
  free(reason: string): void { this.holds.delete(reason); this.apply(); }

  /** The session is over: no more input to the remote, keyboard and mouse back to the page. */
  stop(): void {
    this.stopped = true;
    this.apply();
    this.silenceMouse();
  }

  private apply(): void {
    if (!this.kb || !this.keys) return;
    if (this.keyboardOn) {
      this.kb.onkeydown = this.keys.kd;
      this.kb.onkeyup = this.keys.ku;
    } else {
      this.silenceKeyboard();
    }
  }

  // reset() first releases Ctrl/Alt/Shift already sent to the remote (through
  // onkeyup, so the handlers must still be set) so no modifier sticks.
  private silenceKeyboard(): void {
    const kb = this.kb;
    if (!kb || (!kb.onkeydown && !kb.onkeyup)) return;
    try { kb.reset(); } catch { /* a closed client ignores the releases */ }
    kb.onkeydown = null;
    kb.onkeyup = null;
  }

  private silenceMouse(): void {
    const m = this.mouse;
    if (!m) return;
    m.onmousedown = null;
    m.onmouseup = null;
    m.onmousemove = null;
  }
}
