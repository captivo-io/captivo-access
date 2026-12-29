import type { DomKeyInit } from "@/lib/session/dom-key";

export type ViewerKey = DomKeyInit & { shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean };

/** What the console can do with the isolated browser's page in its frame. */
export interface Viewer {
  /** The frame the page is in, once it is there; null when it is gone. */
  attach: (frame: HTMLIFrameElement | null) => void;
  /** Calls back once when KasmVNC is connected; returns how to stop waiting. */
  onConnected(done: () => void): () => void;
  /** Calls back once when a connected KasmVNC lost its connection; returns how to stop waiting. */
  onLost(done: () => void): () => void;
  /** Keyboard focus on the remote screen. */
  focus(): void;
  key(down: boolean, init: ViewerKey): void;
  /** The same without moving the focus: the key came from a text field of the console. */
  type(down: boolean, init: ViewerKey): void;
  /** Calls back with where the remote screen was touched: 0 at its top, 1 at its bottom. */
  onTouched(hear: (y: number) => void): () => void;
  /** Give the mouse back, should the page hold it. */
  release(): void;
}

/**
 * The page on the console's own host: we can look into the frame.
 *
 * KasmVNC names its hidden keyboard input noVNC_keyboardinput (upstream noVNC:
 * noVNC_keyboard). Never fall back to "any textarea": the first one is
 * KasmVNC's clipboard box, which swallowed every on-screen keyboard key until
 * 2.20.1.
 */
export function sameHostViewer(): Viewer {
  let frame: HTMLIFrameElement | null = null;
  const doc = (): Document | null => {
    try {
      return frame?.contentDocument ?? null;
    } catch {
      return null; // gone
    }
  };
  const input = () => (doc()?.getElementById("noVNC_keyboardinput") ?? doc()?.getElementById("noVNC_keyboard") ?? null) as HTMLElement | null;
  const press = (down: boolean, init: ViewerKey) => {
    const el = input();
    const win = frame?.contentWindow;
    if (!el || !win) return;
    const KE = (win as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent ?? KeyboardEvent;
    el.dispatchEvent(new KE(down ? "keydown" : "keyup", { ...init, which: init.keyCode, bubbles: true, cancelable: true } as KeyboardEventInit));
  };
  return {
    attach: (el) => { frame = el; },
    onConnected(done) {
      const poll = window.setInterval(() => {
        if (!doc()?.documentElement.classList.contains("noVNC_connected")) return;
        window.clearInterval(poll);
        done();
      }, 250);
      return () => window.clearInterval(poll);
    },
    onLost(done) {
      const poll = window.setInterval(() => {
        if (doc()?.documentElement.classList.contains("noVNC_connected")) return;
        window.clearInterval(poll);
        done();
      }, 500);
      return () => window.clearInterval(poll);
    },
    focus: () => input()?.focus(),
    // KasmVNC's RFB instance is module-private (no window.rfb), but its Keyboard
    // listens on the hidden input and does not reject synthetic events -- it just
    // needs a real `key` + `code` on both edges (keyup is matched by `code`).
    key(down, init) {
      const el = input();
      if (el && document.activeElement !== el) el.focus({ preventScroll: true });
      press(down, init);
    },
    type: press,
    onTouched(hear) {
      const d = doc();
      const on = (e: TouchEvent) => { const h = frame?.clientHeight; if (h && e.touches[0]) hear(e.touches[0].clientY / h); };
      d?.addEventListener("touchstart", on, { capture: true, passive: true });
      return () => d?.removeEventListener("touchstart", on, { capture: true });
    },
    release() {
      if (doc()?.pointerLockElement) doc()?.exitPointerLock?.();
    },
  };
}

/**
 * The page on a host of its own: messages, each side naming the other's origin
 * and window. dataplane/viewerhost.go (viewerTmpl) is the other side. What comes
 * from there is only ever taken as "connected".
 */
export function ownHostViewer(origin: string): Viewer {
  let frame: HTMLIFrameElement | null = null;
  const send = (m: Record<string, unknown>) => frame?.contentWindow?.postMessage(m, origin);
  const once = (word: string, done: () => void) => {
    const hear = (e: MessageEvent) => {
      if (e.origin !== origin || !e.source || e.source !== frame?.contentWindow) return;
      if ((e.data as { captivo?: unknown } | null)?.captivo !== word) return;
      window.removeEventListener("message", hear);
      done();
    };
    window.addEventListener("message", hear);
    return () => window.removeEventListener("message", hear);
  };
  return {
    attach: (el) => { frame = el; },
    onConnected: (done) => once("connected", done),
    onLost: (done) => once("lost", done),
    focus() {
      frame?.focus();
      send({ captivo: "focus" });
    },
    key: (down, init) => send({ captivo: "key", down, init }),
    type: (down, init) => send({ captivo: "type", down, init }),
    onTouched(hear) {
      const on = (e: MessageEvent) => {
        if (e.origin !== origin || !e.source || e.source !== frame?.contentWindow) return;
        const m = e.data as { captivo?: unknown; y?: unknown } | null;
        if (m?.captivo === "touched" && typeof m.y === "number" && m.y >= 0 && m.y <= 1) hear(m.y);
      };
      window.addEventListener("message", on);
      return () => window.removeEventListener("message", on);
    },
    release: () => send({ captivo: "release" }),
  };
}

/**
 * An address on the viewer host for the frame, which the manager hands out for
 * one use; null when it hands out none.
 */
export async function viewerAddress(what: { site: string } | { session: string }, params: string): Promise<string | null> {
  try {
    const res = await fetch("/api/isolated/viewer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(what), signal: AbortSignal.timeout(15_000) });
    const url = res.ok ? ((await res.json()) as { url?: unknown }).url : null;
    return typeof url === "string" ? `${url}&${params}` : null;
  } catch {
    return null;
  }
}
