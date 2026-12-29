// The SSH terminal's text size on a phone or tablet, in points; kept per device.
const KEY = "captivo.session.terminal-font";
export const DEFAULT_FONT = 12;
const MIN = 6, MAX = 32;

export function clampFont(pt: number): number { return Math.max(MIN, Math.min(MAX, Math.round(pt))); }
/** The size chosen on this device; null when none was. */
export function readTerminalFont(): number | null {
  try {
    const v = Number(localStorage.getItem(KEY));
    return Number.isFinite(v) && v > 0 ? clampFont(v) : null;
  } catch { return null; }
}
export function saveTerminalFont(pt: number): void {
  try { localStorage.setItem(KEY, String(pt)); } catch { /* storage unavailable */ }
}
