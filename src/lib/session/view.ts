// Where the remote screen sits inside the visible part of a phone or tablet.
// `content` is the remote display fitted to the screen (zoom 1), `area` is what
// is visible now: less than the screen while the device keyboard is open.
// Pure; the DOM side is shell/mobile-touch.ts.

export interface Size { width: number; height: number }
export interface View { zoom: number; x: number; y: number }
export interface Geometry { area: Size; content: Size }

export const HOME: View = { zoom: 1, x: 0, y: 0 };
export const MAX_ZOOM = 5;

/** Largest scale at which `remote` fits `area`. */
export function fitScale(remote: Size, area: Size): number {
  if (remote.width <= 0 || remote.height <= 0) return 1;
  return Math.min(area.width / remote.width, area.height / remote.height);
}

// Smaller than the area: centred. Larger: may move, but never leaves a gap.
function clampAxis(pos: number, size: number, room: number): number {
  return size <= room ? (room - size) / 2 : Math.min(0, Math.max(room - size, pos));
}

export function clampView(v: View, g: Geometry): View {
  const zoom = Math.max(1, Math.min(MAX_ZOOM, v.zoom));
  return {
    zoom,
    x: clampAxis(v.x, g.content.width * zoom, g.area.width),
    y: clampAxis(v.y, g.content.height * zoom, g.area.height),
  };
}

/** Zooms by `factor`, keeping what is under (px, py) in place. */
export function zoomAt(v: View, factor: number, px: number, py: number, g: Geometry): View {
  const zoom = Math.max(1, Math.min(MAX_ZOOM, v.zoom * factor));
  const k = zoom / v.zoom;
  return clampView({ zoom, x: px - (px - v.x) * k, y: py - (py - v.y) * k }, g);
}

export function panBy(v: View, dx: number, dy: number, g: Geometry): View {
  return clampView({ zoom: v.zoom, x: v.x + dx, y: v.y + dy }, g);
}

/** Moves the view as little as needed to show (cx, cy), a point of `content`. */
export function reveal(v: View, cx: number, cy: number, g: Geometry): View {
  const axis = (pos: number, c: number, room: number) => {
    const margin = Math.min(48, room / 4);
    const at = pos + c * v.zoom;
    if (at < margin) return pos + (margin - at);
    if (at > room - margin) return pos - (at - (room - margin));
    return pos;
  };
  return clampView({ zoom: v.zoom, x: axis(v.x, cx, g.area.width), y: axis(v.y, cy, g.area.height) }, g);
}

/** Whether there is more of the remote screen than the area shows. */
export function canPan(v: View, g: Geometry): boolean {
  return g.content.width * v.zoom > g.area.width + 1 || g.content.height * v.zoom > g.area.height + 1;
}

// A Windows desktop as narrow as a phone is unusable, and one of the default
// 1280x800 shrinks to a third on an upright phone. This keeps the phone's shape
// and gives the desktop enough room, so it fills the screen.
export function desktopSize(screen: Size): Size {
  const k = Math.max(1, 800 / screen.width, 600 / screen.height);
  return { width: Math.round(screen.width * k), height: Math.round(screen.height * k) };
}
