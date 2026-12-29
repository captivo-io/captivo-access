/* eslint-disable @typescript-eslint/no-explicit-any */
// Touch, zoom and external-mouse handling for a gateway session on a phone or
// tablet. The previous handling is kept in gateway-touch.ts and can be chosen in
// the session's Controls ("Classic touch controls").
import { Gestures, type GestureActions, type TouchMode } from "@/lib/session/gestures";
import { Contacts } from "@/lib/session/fingers";
import { canPan, clampView, desktopSize, fitScale, HOME, panBy, reveal, zoomAt, type Size, type View } from "@/lib/session/view";

const PREF = "captivo.session.touch-mode";
export type TouchPref = TouchMode | "classic";

export function readTouchPref(): TouchPref {
  try {
    const v = localStorage.getItem(PREF);
    if (v === "trackpad" || v === "classic") return v;
  } catch { /* storage unavailable */ }
  return "touch";
}
export function saveTouchPref(v: TouchPref): void {
  try { localStorage.setItem(PREF, v); } catch { /* storage unavailable */ }
}

/** The visible part of the page: `keyboard` while the key bar (and usually the device keyboard) is open. */
export interface VisibleArea { top: number; width: number; height: number; keyboard: boolean }

export interface MobileTouch {
  destroy(): void;
  setMode(mode: TouchMode): void;
  /** Send the fingers themselves to the remote computer, which must take them (RDP touch). */
  setDirect(on: boolean): void;
  resetZoom(): void;
  setArea(a: VisibleArea): void;
  /** Sends the size the remote should have; call once connected. */
  sendSize(): void;
}

const SCROLL_PX = 22; // finger travel per wheel step
const CLICK_MS = 30;

// Safari's engine keeps rectangles drawn before a layer was resized and paints
// them again with the next colour: grey blocks over a terminal once its size
// changed. Drawing one invisible pixel after the resize makes it let go of them.
function redrawCleanly(display: any): void {
  const seen = new WeakSet<object>();
  const resizeLayer = display.resize;
  display.resize = (layer: any, w: number, h: number) => {
    if (!seen.has(layer)) {
      seen.add(layer);
      const resize = layer.resize;
      layer.resize = (lw: number, lh: number) => {
        resize(lw, lh);
        const c = layer.getCanvas().getContext("2d");
        if (c) { c.fillStyle = "rgba(0,0,0,0)"; c.fillRect(0, 0, 1, 1); }
      };
    }
    resizeLayer(layer, w, h);
  };
}

export function setupMobileTouch(o: {
  client: any;
  /** Holds the stage; moved and sized to the visible area. */
  host: HTMLElement;
  /** Wraps the display element; moved to pan. */
  stage: HTMLElement;
  element: HTMLElement;
  mode: TouchMode;
  /** A terminal follows the visible area; a desktop keeps its size when the keyboard opens. */
  terminal: boolean;
  /** Whether input may go to the remote now. */
  enabled: () => boolean;
  onKeyboard: () => void;
  onHold: (x: number, y: number) => void;
  onZoom: (zoomed: boolean) => void;
  /** A terminal's pinch: text one step larger (1) or smaller (-1). */
  onTextSize: (step: 1 | -1) => void;
}): MobileTouch {
  const { client, host, stage, element } = o;
  const display = client.getDisplay();
  redrawCleanly(display);

  // ---- where the remote screen is ----
  let area: VisibleArea = { top: 0, width: host.clientWidth, height: host.clientHeight, keyboard: false };
  let full: Size = { width: area.width, height: area.height }; // the area without the keyboard
  let view: View = HOME;
  let base = 1;
  let zoomed = false;
  const remote = (): Size => ({ width: display.getWidth(), height: display.getHeight() });
  const geometry = () => {
    const r = remote();
    return { area, content: { width: r.width * base, height: r.height * base } };
  };
  const show = (v: View) => {
    view = v;
    const scale = base * v.zoom;
    if (Math.abs(display.getScale() - scale) > 1e-4) display.scale(scale);
    stage.style.transform = `translate(${v.x.toFixed(1)}px, ${v.y.toFixed(1)}px)`;
    const z = v.zoom > 1.01;
    if (z !== zoomed) { zoomed = z; o.onZoom(z); }
  };
  const layout = () => {
    if (display.getWidth() <= 0) return;
    base = fitScale(remote(), o.terminal ? area : full);
    show(clampView(view, geometry()));
  };
  display.onresize = layout;
  const showPointer = () => { if (display.getWidth() > 0) show(reveal(view, mouse.x * base, mouse.y * base, geometry())); };

  let connected = false; // before that the client drops what is sent
  let sent = "";
  const pushSize = () => {
    if (!connected) return;
    const s = o.terminal ? { width: Math.floor(area.width), height: Math.floor(area.height) } : desktopSize(full);
    const key = `${s.width}x${s.height}`;
    if (key === sent || s.width < 100 || s.height < 60) return;
    sent = key;
    try { client.sendSize(s.width, s.height); } catch { /* not connected */ }
  };
  let sizeTimer: ReturnType<typeof setTimeout> | undefined;

  // ---- the remote mouse, in remote pixels ----
  const mouse = { x: 0, y: 0, left: false, middle: false, right: false, up: false, down: false };
  const send = () => {
    if (!o.enabled()) return;
    display.showCursor(true);
    client.sendMouseState({ ...mouse });
  };
  const place = (x: number, y: number) => {
    const r = remote();
    mouse.x = Math.max(0, Math.min(r.width - 1, x));
    mouse.y = Math.max(0, Math.min(r.height - 1, y));
  };
  // From the element's place on the screen, which already includes zoom and pan.
  const placeAt = (clientX: number, clientY: number) => {
    const box = element.getBoundingClientRect(), r = remote();
    if (box.width > 0 && box.height > 0) place(((clientX - box.left) / box.width) * r.width, ((clientY - box.top) / box.height) * r.height);
  };
  let release: (() => void) | null = null;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => { clearTimeout(releaseTimer); release?.(); release = null; };
  const click = (button: "left" | "right") => {
    flush();
    send();
    mouse[button] = true;
    send();
    release = () => { mouse[button] = false; send(); };
    releaseTimer = setTimeout(flush, CLICK_MS);
  };
  const wheel = (dir: "up" | "down") => { mouse[dir] = true; send(); mouse[dir] = false; send(); };
  let travel = 0;
  const scrollBy = (px: number, step: number) => {
    travel += px;
    while (Math.abs(travel) >= step) {
      wheel(travel > 0 ? "up" : "down");
      travel -= Math.sign(travel) * step;
    }
  };

  // ---- fingers ----
  // In a terminal a pinch changes the size of the text, so the lines still fit.
  let pinch = 1;
  const textSize = (factor: number) => {
    pinch *= factor;
    if (pinch > 1.12) { pinch = 1; o.onTextSize(1); } else if (pinch < 1 / 1.12) { pinch = 1; o.onTextSize(-1); }
  };
  const trackpad = () => gestures.mode === "trackpad";
  const movePointer = (dx: number, dy: number) => {
    // Slow is precise, fast crosses the screen.
    const k = (1 + Math.min(2, Math.hypot(dx, dy) / 12)) / display.getScale();
    place(mouse.x + dx * k, mouse.y + dy * k);
    send();
    showPointer();
  };
  const actions: GestureActions = {
    tap: (x, y, repeat) => { if (!trackpad() && !repeat) placeAt(x, y); click("left"); },
    rightTap: (x, y) => { if (!trackpad()) placeAt(x, y); click("right"); },
    point: movePointer,
    scrollStart: (x, y) => { travel = 0; if (!trackpad()) { placeAt(x, y); send(); } },
    scroll: (dy) => scrollBy(dy, SCROLL_PX),
    pan: (dx, dy) => show(panBy(view, dx, dy, geometry())),
    zoom: (factor, x, y) => { if (o.terminal) { textSize(factor); return; } const b = host.getBoundingClientRect(); show(zoomAt(view, factor, x - b.left, y - b.top, geometry())); },
    dragStart: (x, y) => { flush(); if (!trackpad()) placeAt(x, y); send(); mouse.left = true; send(); },
    dragMove: (x, y, dx, dy) => { if (trackpad()) movePointer(dx, dy); else { placeAt(x, y); send(); } },
    dragEnd: () => { mouse.left = false; send(); },
    keyboard: o.onKeyboard,
    hold: o.onHold,
    pans: () => canPan(view, geometry()),
  };
  const gestures = new Gestures(actions, o.mode);
  const fingers = (e: TouchEvent) => Array.from(e.touches, (t) => ({ id: t.identifier, x: t.clientX, y: t.clientY }));
  // Cancelled, so the browser neither scrolls or zooms the page nor sends mouse
  // events of its own, and the hidden field keeps the keyboard open.
  const cancel = (e: Event) => { if (e.cancelable) e.preventDefault(); };
  let direct = false;
  const contacts = new Contacts();
  const sendFingers = (e: TouchEvent) => {
    cancel(e);
    const box = element.getBoundingClientRect(), r = remote();
    if (box.width <= 0 || box.height <= 0) return;
    const at = (v: number, max: number) => Math.max(0, Math.min(max - 1, Math.round(v)));
    const down = o.enabled() ? Array.from(e.touches, (t) => ({ id: t.identifier, x: at(((t.clientX - box.left) / box.width) * r.width, r.width), y: at(((t.clientY - box.top) / box.height) * r.height, r.height) })) : [];
    for (const c of contacts.update(down)) client.sendTouchState({ ...c, radiusX: 0, radiusY: 0, angle: 0 });
  };
  const on = new AbortController();
  const opts = { signal: on.signal, passive: false } as const;
  host.addEventListener("touchstart", (e) => { if (direct) { sendFingers(e); return; } cancel(e); gestures.start(fingers(e), e.timeStamp); }, opts);
  host.addEventListener("touchmove", (e) => { if (direct) { sendFingers(e); return; } cancel(e); gestures.move(fingers(e)); }, opts);
  host.addEventListener("touchend", (e) => { if (direct) { sendFingers(e); return; } cancel(e); gestures.end(e.touches.length, e.timeStamp); }, opts);
  host.addEventListener("touchcancel", (e) => { if (direct) sendFingers(e); else gestures.cancel(); }, opts);

  // ---- a real mouse or trackpad connected to the device ----
  const real = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    placeAt(e.clientX, e.clientY);
    mouse.left = (e.buttons & 1) !== 0;
    mouse.right = (e.buttons & 2) !== 0;
    mouse.middle = (e.buttons & 4) !== 0;
    send();
  };
  host.addEventListener("pointerdown", (e) => { if (e.pointerType === "mouse") { flush(); try { host.setPointerCapture(e.pointerId); } catch { /* gone */ } real(e); } }, opts);
  host.addEventListener("pointermove", real, opts);
  host.addEventListener("pointerup", real, opts);
  host.addEventListener("pointercancel", real, opts);
  host.addEventListener("mousedown", cancel, opts); // would take the focus from the hidden field
  host.addEventListener("contextmenu", cancel, opts);
  host.addEventListener("wheel", (e) => {
    cancel(e);
    placeAt(e.clientX, e.clientY);
    scrollBy(-(e.deltaMode === 1 ? e.deltaY * 18 : e.deltaMode === 2 ? e.deltaY * 288 : e.deltaY), 53);
  }, opts);

  return {
    destroy() {
      on.abort();
      gestures.cancel();
      flush();
      clearTimeout(sizeTimer);
    },
    setMode: (m) => { gestures.mode = m; },
    setDirect(d) {
      if (d === direct) return;
      gestures.cancel();
      flush();
      for (const c of contacts.update([])) client.sendTouchState({ ...c, radiusX: 0, radiusY: 0, angle: 0 });
      direct = d;
      if (d) show(clampView(HOME, geometry()));
    },
    resetZoom: () => show(clampView(HOME, geometry())),
    setArea(a) {
      const opened = a.keyboard && !area.keyboard;
      area = a;
      // Some browsers shrink the page itself for the keyboard: only a new width
      // (the device was turned) changes the full size meanwhile.
      if (!a.keyboard) full = { width: a.width, height: a.height };
      else if (a.width !== full.width) full = { width: a.width, height: Math.max(a.height, window.screen.height * 0.8) };
      host.style.top = `${a.top}px`;
      host.style.height = `${a.height}px`;
      host.style.bottom = "auto";
      layout();
      if (opened) showPointer();
      clearTimeout(sizeTimer);
      sizeTimer = setTimeout(pushSize, 250);
    },
    sendSize() { connected = true; pushSize(); },
  };
}
