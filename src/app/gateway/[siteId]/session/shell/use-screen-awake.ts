import { useEffect } from "react";

const IDLE_MS = 10 * 60_000;

// Keeps a phone's or tablet's screen on while a session is being used: a locked
// phone drops the session. Ten minutes without a touch or a key let it lock as
// usual, so one left behind does not stay open.
export function useScreenAwake(on: boolean): void {
  useEffect(() => {
    const wl = typeof navigator === "undefined" ? undefined : navigator.wakeLock;
    if (!on || !wl) return;
    const ac = new AbortController();
    let lock: WakeLockSentinel | null = null, asking = false;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const drop = () => { void lock?.release().catch(() => {}); lock = null; };
    const hold = async () => {
      if (asking || (lock && !lock.released) || document.visibilityState !== "visible") return;
      asking = true;
      try {
        lock = await wl.request("screen");
        if (ac.signal.aborted) drop();
      } catch { /* low battery, or not allowed: the phone locks as usual */ }
      asking = false;
    };
    const used = () => {
      clearTimeout(idle);
      idle = setTimeout(drop, IDLE_MS);
      void hold();
    };
    used();
    // The browser drops the lock when the page is hidden.
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") used(); }, { signal: ac.signal });
    window.addEventListener("touchend", used, { capture: true, passive: true, signal: ac.signal });
    window.addEventListener("keydown", used, { capture: true, passive: true, signal: ac.signal });
    window.addEventListener("captivo-session-input", used, { signal: ac.signal });
    return () => { ac.abort(); clearTimeout(idle); drop(); };
  }, [on]);
}
