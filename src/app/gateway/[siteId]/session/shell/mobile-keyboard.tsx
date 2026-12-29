"use client";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { KEY, type KeyDef } from "@/lib/session/keysyms";
import { applyKey, EMPTY_MODS, type ModState } from "@/lib/session/modifiers";
import { FILLER, isFieldKey, textChange, textKeysym } from "@/lib/session/soft-text";
import type { VisibleArea } from "./mobile-touch";
import { Icon } from "./icons";
import { useEdgeDrag } from "./edge-drag";

export interface MobileKeyboardHandle { open(): void; close(): void; toggle(): void }

const k = (label: string, keysym: number, modifier?: KeyDef["modifier"]): KeyDef => ({ label, keysym, modifier });
const ch = (c: string) => k(c, c.charCodeAt(0));
const MAIN: KeyDef[] = [
  k("Esc", KEY.esc), k("Tab", KEY.tab), k("Ctrl", KEY.ctrl, "ctrl"), k("Alt", KEY.alt, "alt"),
  k("←", KEY.left), k("↑", KEY.up), k("↓", KEY.down), k("→", KEY.right),
];
const TERMINAL = ["/", "-", "|", "~", "*", "$"].map(ch);
const DESKTOP = [k("Win", KEY.super), k("Shift", KEY.shift, "shift")];
const MORE: KeyDef[] = [
  k("Del", KEY.del), k("Home", KEY.home), k("End", KEY.end), k("PgUp", KEY.pgup), k("PgDn", KEY.pgdn), k("Ins", KEY.ins),
  ...Array.from({ length: 12 }, (_, i) => k(`F${i + 1}`, KEY.f1 + i)),
];
const NAMES: Record<string, string> = { "←": "Left", "↑": "Up", "→": "Right", "↓": "Down" };
const REPEATS = new Set<number>([KEY.left, KEY.up, KEY.right, KEY.down, KEY.pgup, KEY.pgdn, KEY.del]);
const ROW = 46;

// A key of the bar. It acts when the finger lifts, so the row can still be
// swiped; cancelling the touch keeps the device keyboard open. Arrows repeat
// while held.
function BarKey({ label, name, active, repeat, onPress }: { label: React.ReactNode; name: string; active?: boolean; repeat?: boolean; onPress: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const press = useRef(onPress);
  useEffect(() => { press.current = onPress; });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const on = new AbortController();
    let x = 0, moved = false, repeated = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = () => { repeated = true; press.current(); timer = setTimeout(again, 70); };
    const stop = () => clearTimeout(timer);
    el.addEventListener("touchstart", (e) => {
      x = e.touches[0].clientX; moved = false; repeated = false;
      stop();
      if (repeat) timer = setTimeout(again, 400);
    }, { signal: on.signal, passive: true });
    el.addEventListener("touchmove", (e) => { if (Math.abs(e.touches[0].clientX - x) > 8) { moved = true; stop(); } }, { signal: on.signal, passive: true });
    el.addEventListener("touchend", (e) => { stop(); if (e.cancelable) e.preventDefault(); if (!moved && !repeated) press.current(); }, { signal: on.signal, passive: false });
    el.addEventListener("touchcancel", stop, { signal: on.signal });
    // With a mouse: do not take the focus from the text field.
    el.addEventListener("mousedown", (e) => e.preventDefault(), { signal: on.signal });
    return () => { stop(); on.abort(); };
  }, [repeat]);
  return <button ref={ref} type="button" tabIndex={-1} className={`mk-key${active ? " on" : ""}`} aria-label={name} aria-pressed={active} onClick={onPress}>{label}</button>;
}

// The device's own keyboard for a gateway session, with a bar above it for the
// keys phones lack. Reports the part of the page left visible.
export function MobileKeyboard({ ref, terminal, enabled, sendKey, onPaste, onArea, onTextSize, overFrame }: {
  ref: Ref<MobileKeyboardHandle>;
  terminal: boolean;
  /** Whether keys may go to the remote now. */
  enabled: () => boolean;
  sendKey: (keysym: number, pressed: boolean) => void;
  /** Absent when pasting into the session is not allowed. */
  onPaste?: () => void;
  onArea: (a: VisibleArea) => void;
  /** Terminal: text one step larger or smaller. */
  onTextSize?: (step: 1 | -1) => void;
  /** The remote screen is a frame, which takes the focus when touched; take it back while the keyboard is open. */
  overFrame?: boolean;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [barTop, setBarTop] = useState(0);
  const [mods, setModsState] = useState<ModState>(EMPTY_MODS);
  const modsRef = useRef<ModState>(EMPTY_MODS);
  const setMods = (m: ModState) => { modsRef.current = m; setModsState(m); };
  const { attach, style, handlers } = useEdgeDrag("captivo.session.keyboard-top");

  const press = (key: KeyDef) => {
    if (!enabled()) return;
    const { events, next } = applyKey(modsRef.current, key);
    for (const e of events) sendKey(e.keysym, e.pressed);
    setMods(next);
  };
  const type = (text: string) => {
    for (const c of Array.from(text)) {
      const held = modsRef.current.ctrl || modsRef.current.alt;
      press({ label: c, keysym: textKeysym(held && !modsRef.current.shift ? c.toLowerCase() : c) });
    }
  };
  const live = useRef({ press, type, onArea });
  useEffect(() => { live.current = { press, type, onArea }; });

  const closing = useRef(false);
  const focus = () => field.current?.focus({ preventScroll: true });
  const blur = () => { if (document.activeElement === field.current) { closing.current = true; field.current?.blur(); } };
  useImperativeHandle(ref, () => ({ open: focus, close: blur, toggle: () => (document.activeElement === field.current ? blur() : focus()) }), []);

  // What the device keyboard writes.
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    const on = new AbortController();
    const { signal } = on;
    let prev = FILLER;
    const reset = () => { el.value = FILLER; prev = FILLER; try { el.setSelectionRange(FILLER.length, FILLER.length); } catch { /* not focused */ } };
    const read = () => {
      const c = textChange(prev, el.value);
      prev = el.value;
      for (let i = 0; i < c.backspaces; i++) live.current.press({ label: "Back", keysym: KEY.backspace });
      if (c.text) live.current.type(c.text);
    };
    reset();
    // The session listens for keys and text on the whole document; what this
    // field reports itself must not be sent twice.
    el.addEventListener("input", (e) => { e.stopPropagation(); read(); if (!(e as InputEvent).isComposing) reset(); }, { signal });
    el.addEventListener("compositionend", (e) => { e.stopPropagation(); read(); reset(); }, { signal });
    el.addEventListener("focus", () => { reset(); setOpen(true); }, { signal });
    const closed = () => { reset(); setOpen(false); setMore(false); setMods(EMPTY_MODS); };
    el.addEventListener("blur", () => {
      const asked = closing.current;
      closing.current = false;
      if (!overFrame || asked) { closed(); return; }
      // Which element took the focus is known only after the event.
      setTimeout(() => { if (document.activeElement instanceof HTMLIFrameElement) focus(); else if (document.activeElement !== el) closed(); }, 0);
    }, { signal });
    const own = (e: KeyboardEvent) => { if (e.target === el && (e.type === "keypress" || isFieldKey(e))) e.stopPropagation(); };
    for (const t of ["keydown", "keypress", "keyup"] as const) window.addEventListener(t, own, { capture: true, signal });
    return () => on.abort();
  }, [overFrame]);

  // What is left of the page above the device keyboard and the bar.
  const barHeight = open ? (more ? 2 * ROW : ROW) : 0;
  useEffect(() => {
    const vv = window.visualViewport;
    const measure = () => {
      const box = page.current?.getBoundingClientRect();
      const width = box?.width || window.innerWidth;
      if (!open) { live.current.onArea({ top: 0, width, height: box?.height || window.innerHeight, keyboard: false }); return; }
      // iPhones scroll the page to the focused field; there is nothing to scroll to here.
      if (window.scrollY !== 0) window.scrollTo(0, 0);
      const top = vv?.offsetTop ?? 0, height = vv?.height ?? window.innerHeight;
      setBarTop(top + height - barHeight);
      live.current.onArea({ top, width, height: height - barHeight, keyboard: true });
    };
    measure();
    const on = new AbortController();
    window.addEventListener("resize", measure, { signal: on.signal });
    vv?.addEventListener("resize", measure, { signal: on.signal });
    vv?.addEventListener("scroll", measure, { signal: on.signal });
    return () => on.abort();
  }, [open, barHeight]);

  const keyOf = (key: KeyDef) => (
    <BarKey key={key.label} label={key.label} name={NAMES[key.label] ?? key.label} active={key.modifier ? mods[key.modifier] : undefined} repeat={REPEATS.has(key.keysym)} onPress={() => press(key)} />
  );
  const cad = () => {
    if (!enabled()) return;
    const keys = [KEY.ctrl, KEY.alt, KEY.del];
    for (const s of keys) sendKey(s, true);
    for (const s of [...keys].reverse()) sendKey(s, false);
    setMods(EMPTY_MODS);
  };

  return (
    <>
      <div ref={page} className="mk-page" aria-hidden="true" />
      <textarea ref={field} className="mk-field" aria-label="Type into the session" tabIndex={-1} autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} />
      {!open && <button type="button" ref={attach} style={style} {...handlers} className="osk-handle mk-handle" aria-label="Keyboard" onClick={focus}>{Icon.keyboard(22)}</button>}
      {open && (
        <div className="mk-bar" style={{ top: barTop, height: barHeight }} role="toolbar" aria-label="Extra keys">
          {more && <div className="mk-row">{!terminal && <BarKey label="Ctrl+Alt+Del" name="Ctrl+Alt+Del" onPress={cad} />}{onTextSize && <><BarKey label="A−" name="Smaller text" onPress={() => onTextSize(-1)} /><BarKey label="A+" name="Larger text" onPress={() => onTextSize(1)} /></>}{MORE.map(keyOf)}</div>}
          <div className="mk-row-fixed">
            <div className="mk-row">
              {MAIN.map(keyOf)}
              {onPaste && <BarKey label={Icon.paste(18)} name="Paste" onPress={onPaste} />}
              {(terminal ? TERMINAL : DESKTOP).map(keyOf)}
            </div>
            <BarKey label="Fn" name="More keys" active={more} onPress={() => setMore((v) => !v)} />
            <BarKey label={Icon.close(18)} name="Hide keyboard" onPress={blur} />
          </div>
        </div>
      )}
    </>
  );
}
