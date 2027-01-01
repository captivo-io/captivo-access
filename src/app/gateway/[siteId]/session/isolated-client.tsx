"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ConnectSplash } from "./connect-splash";
import { isolatedDims } from "@/lib/isolated/dims";
import { keysymToDomKey } from "@/lib/session/dom-key";
import { KEY } from "@/lib/session/keysyms";
import { OnScreenKeyboard } from "./on-screen-keyboard";
import { MobileKeyboard, type MobileKeyboardHandle } from "./shell/mobile-keyboard";
import { readTouchPref, saveTouchPref, type VisibleArea } from "./shell/mobile-touch";
import { dropBrowser, GIVE_UP_MS, HERE_EVERY_MS, keptBrowser, sayHere } from "@/lib/session/kept";
import { useScreenAwake } from "./shell/use-screen-awake";
import { SessionPanel } from "./shell/session-panel";
import { RecordingNotice, MonitorNotice, AdminMessageBanner, type AdminMessage, SessionToast, DropOverlay, FirstTips, SessionEnded, SessionFailed, type ToastState } from "./shell/notices";
import { sessionEndMessage } from "@/lib/session/end-reason";
import { ownHostViewer, sameHostViewer, viewerAddress } from "@/lib/isolated/viewer";

// ?site pins the session for the data-plane; it sets a cookie so the KasmVNC
// client's follow-up asset/WS requests (which carry no ?site) inherit it.
// (On a host of its own the ticket says which, dataplane/viewerhost.go.)
// path= keeps the client's RFB WebSocket under /kasm-tunnel/ (its default absolute
// /websockify would route to the manager, not the data-plane). clipboard_* turn ON
// the client's seamless clipboard (OFF by default); per-direction policy is still
// enforced server-side by the broker's DLP config.
// resize=scale (not remote): the isolated desktop is sized ONCE (to the vendor's
// viewport, see isolatedDims) and the client scales it to whatever the viewport
// becomes (e.g. after toggling full screen). resize=remote would grow the desktop
// past the recorder's fixed x11grab region, so recordings would only capture the
// top-left corner — scale keeps desktop and recording in lockstep.
// KasmVNC hides its own side bar whenever it runs inside an iframe (which it does
// here), so Captivo's shell is the only UI. Do NOT pass show_control_bar=false:
// the client reads URL params as strings and "false" is truthy — it SHOWS the bar.
const KASM_PATH = "path=kasm-tunnel/websockify";
const KASM_PARAMS = "resize=scale&clipboard_seamless=true&clipboard_up=true&clipboard_down=true";

// Streaming quality presets → KasmVNC client settings (JPEG/WebP quality ladder
// and video-mode quality). Chosen per vendor browser; applied at connect.
type Quality = "auto" | "saver" | "best";
const QUALITY_PARAMS: Record<Quality, string> = {
  auto: "",
  saver: "&quality=3&dynamic_quality_min=2&dynamic_quality_max=6&video_quality=1&enable_webp=true",
  best: "&quality=9&dynamic_quality_min=7&dynamic_quality_max=9&treat_lossless=9&video_quality=3&enable_webp=true",
};
const QUALITY_LABEL: Record<Quality, string> = { auto: "Auto (adaptive)", saver: "Bandwidth saver", best: "Best quality" };
const QUALITY_KEY = "ca_iso_quality";
function readQuality(): Quality {
  try { const v = localStorage.getItem(QUALITY_KEY); if (v === "saver" || v === "best") return v; } catch { /* ignore */ }
  return "auto";
}

export function IsolatedSession({ siteId, siteName, recorded, fileTransferMode, viewerOrigin = null }: { siteId: string; siteName: string; recorded: boolean; fileTransferMode: string; /** The isolated browser's own host, where it has one (lib/http/viewer-host.ts). */ viewerOrigin?: string | null }) {
  const canUpload = fileTransferMode === "allow" || fileTransferMode === "no_download";
  const canDownload = fileTransferMode === "allow" || fileTransferMode === "no_upload";
  const [ready, setReady] = useState(false);
  const [watching, setWatching] = useState(false);
  const [adminMessage, setAdminMessage] = useState<AdminMessage | null>(null);
  const [controlHeld, setControlHeld] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [quality, setQuality] = useState<Quality>("auto");
  const [clipOpen, setClipOpen] = useState(false);
  const clipRef = useRef<HTMLTextAreaElement>(null);
  const stoppedRef = useRef(false);
  // Ctrl+Alt+Shift toggles the manual clipboard panel (same chord as gateway sessions).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (stoppedRef.current) return;
      if (e.ctrlKey && e.altKey && e.shiftKey && !e.repeat) { e.preventDefault(); setClipOpen((v) => !v); }
      else if (e.key === "Escape") setClipOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
  const sendClipboard = async () => {
    const text = clipRef.current?.value ?? "";
    setClipOpen(false);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setToast("Copied to your clipboard — paste inside the session (Ctrl+V)", "ok");
      viewer.focus();
    } catch {
      setToast("Your browser blocked clipboard access", "warn");
    }
  };
  const [gen, setGen] = useState(0); // bump to reconnect the iframe (new isolated session)
  useEffect(() => { setQuality(readQuality()); }, []);
  const cycleQuality = () => {
    const order: Quality[] = ["auto", "saver", "best"];
    const next = order[(order.indexOf(quality) + 1) % order.length];
    try { localStorage.setItem(QUALITY_KEY, next); } catch { /* ignore */ }
    setQuality(next);
    setReady(false); setConnectedAt(null);
    setGen((g) => g + 1);
    setToast(`Streaming quality: ${QUALITY_LABEL[next]} — reconnecting`, "info");
  };
  const [fs, setFs] = useState(false);
  const [downloads, setDownloads] = useState<{ name: string; size: number; mtime: number }[]>([]);
  const [toast, setToastState] = useState<ToastState | null>(null);
  const setToast = (text: string | null, tone: ToastState["tone"] = "info") => setToastState(text ? { text, tone } : null);
  const [dropState, setDropState] = useState<"idle" | "over" | "blocked">("idle");
  const dragDepth = useRef(0);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  // Why the access recheck closed the session (dataplane/recheck.go); shown only
  // once this page had a session, so a reason left from an earlier one is not.
  const [endReason, setEndReason] = useState<string | null>(null);
  const endedMessage = connectedAt !== null && endReason ? sessionEndMessage(endReason) : null;
  const [viewer] = useState(() => (viewerOrigin ? ownHostViewer(viewerOrigin) : sameHostViewer()));
  const attachFrame = useCallback((el: HTMLIFrameElement | null) => viewer.attach(el), [viewer]);
  const [src, setSrc] = useState<string | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // Once the session was ended the remote browser must let go of the page: its
  // iframe kept keyboard focus (and could hold the pointer), so the "session
  // ended" dialog over it was not reachable by keyboard. The iframe goes inert
  // and the dialog takes focus.
  const stopped = endedMessage !== null;
  useEffect(() => {
    if (!stopped) return;
    stoppedRef.current = true;
    setClipOpen(false);
    setDropState("idle");
    dragDepth.current = 0;
    viewer.release();
    if (document.pointerLockElement) document.exitPointerLock?.();
  }, [stopped, viewer]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToastState(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // Poll the isolated browser's Downloads folder so files it downloads surface to
  // the vendor. Only when the site allows downloads out.
  useEffect(() => {
    if (!canDownload) return;
    let stop = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/isolated/files/downloads?site=${siteId}`, { cache: "no-store" });
        if (res.ok && !stop) setDownloads((await res.json()) as { name: string; size: number; mtime: number }[]);
      } catch {
        /* ignore */
      }
    };
    void poll();
    const t = setInterval(poll, 3000);
    return () => { stop = true; clearInterval(t); };
  }, [siteId, canDownload]);

  const uploadFile = async (f: File) => {
    setToast(`Uploading ${f.name}…`);
    try {
      const res = await fetch(`/api/isolated/files/upload?site=${siteId}&name=${encodeURIComponent(f.name)}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "content-length": String(f.size) },
        body: f,
      });
      if (res.ok) setToast(`Uploaded ${f.name} — find it in the browser's Downloads folder`, "ok");
      else setToast(res.status === 413 ? `${f.name} is too large` : `Upload failed: ${f.name}`, "danger");
    } catch {
      setToast(`Upload failed: ${f.name}`, "danger");
    }
  };
  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (f) await uploadFile(f);
  };
  // Drag-and-drop onto the session (the iframe swallows drag events over the
  // canvas, so a transparent catcher sits above it only while files are dragged).
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const onDragEnter = (e: React.DragEvent) => {
    if (!hasFiles(e) || stoppedRef.current) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDropState(canUpload ? "over" : "blocked");
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDropState("idle");
  };
  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDropState("idle");
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    if (!canUpload) { setToast("File transfer is disabled for this resource", "warn"); return; }
    for (const f of files) await uploadFile(f);
  };

  // Send a raw X11 keysym to the isolated session for the shared OnScreenKeyboard.
  const modsRef = useRef({ shift: false, ctrl: false, alt: false, meta: false });
  const sendKeysym = (keysym: number, pressed: boolean) => {
    if (keysym === KEY.shift) modsRef.current.shift = pressed;
    if (keysym === KEY.ctrl) modsRef.current.ctrl = pressed;
    if (keysym === KEY.alt) modsRef.current.alt = pressed;
    if (keysym === KEY.super) modsRef.current.meta = pressed;
    const init = keysymToDomKey(keysym, modsRef.current.shift);
    if (!init) return;
    const m = modsRef.current;
    const full = { ...init, shiftKey: m.shift, ctrlKey: m.ctrl, altKey: m.alt, metaKey: m.meta };
    if (mobile) viewer.type(pressed, full); else viewer.key(pressed, full);
  };
  // Touch devices: the phone's own keyboard is the best keyboard — focusing
  // KasmVNC's hidden input raises it and KasmVNC captures the typing. Desktop:
  // our OSK; also when the page is on another host, where a phone raises its
  // keyboard only for a tap inside that page.
  const isTouch = () => typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  // Phones and tablets: the same keyboard and key bar as in the other sessions,
  // typed into a field of this page, so it works wherever the frame comes from.
  const [touchPref] = useState(readTouchPref);
  const mobile = typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches && touchPref !== "classic";
  const mobileKbRef = useRef<MobileKeyboardHandle | null>(null);
  const panelOpenRef = useRef(false);
  const [area, setArea] = useState<VisibleArea | null>(null);
  const touchedAt = useRef(0);
  const fullHeight = useRef(0);
  useScreenAwake(isTouch() && ready && !stopped);
  useEffect(() => (ready && mobile ? viewer.onTouched((y) => { touchedAt.current = y; window.dispatchEvent(new Event("captivo-session-input")); }) : undefined), [ready, mobile, viewer]);
  // The remote page keeps its size while the keyboard is open; it moves up as
  // far as needed for the place last touched to stay in sight.
  const [lift, setLift] = useState(0);
  const placeFrame = (a: VisibleArea) => {
    setArea(a);
    if (!a.keyboard) fullHeight.current = a.height;
    const full = Math.max(fullHeight.current, a.height);
    setLift(a.keyboard ? Math.max(0, Math.min(full - a.height, touchedAt.current * full - a.height * 0.6)) - a.top : 0);
  };
  const leavingRef = useRef(false); // do not open it again while the page goes away
  const leave = () => { leavingRef.current = true; dropBrowser(siteId); };
  const setTouchControls = (pref: "touch" | "classic") => { saveTouchPref(pref); leave(); window.location.reload(); };
  // The phone cut the connection (another app, no signal): open the frame again,
  // which shows the same browser for as long as it waits (dataplane/kasmkeep.go).
  const [lostAt, setLostAt] = useState<number | null>(null);
  useEffect(() => (mobile && ready && connectedAt !== null && lostAt === null && !stopped ? viewer.onLost(() => setLostAt(Date.now())) : undefined), [mobile, ready, connectedAt, lostAt, stopped, viewer, gen]);
  useEffect(() => {
    if (lostAt === null || stopped) return;
    const again = () => {
      if (leavingRef.current || document.visibilityState !== "visible") return;
      if (Date.now() - lostAt > GIVE_UP_MS) { dropBrowser(siteId); setLostAt(null); setOpenFailed(true); return; }
      setGen((g) => g + 1);
    };
    const first = window.setTimeout(again, 300), more = window.setInterval(again, 8000);
    document.addEventListener("visibilitychange", again);
    return () => { window.clearTimeout(first); window.clearInterval(more); document.removeEventListener("visibilitychange", again); };
  }, [lostAt, stopped, siteId]);
  useEffect(() => { if (stopped) dropBrowser(siteId); }, [stopped, siteId]);
  const there = mobile && connectedAt !== null && lostAt === null && !stopped;
  useEffect(() => {
    if (!there) return;
    const say = () => { if (!leavingRef.current) sayHere(siteId); };
    say();
    const t = window.setInterval(say, HERE_EVERY_MS);
    return () => window.clearInterval(t);
  }, [there, siteId]);
  const openKeyboard = () => {
    if (mobile) { mobileKbRef.current?.open(); return; }
    if (isTouch() && !viewerOrigin) { viewer.focus(); return; }
    document.querySelector<HTMLButtonElement>(".osk-handle")?.click();
  };

  // The macOS green button only maximises the browser window — it keeps the tab/URL
  // chrome, so the screen-sized desktop still letterboxes. The Fullscreen API hides
  // ALL chrome, making the viewport equal the screen (= the desktop) for an exact fill.
  useEffect(() => {
    const onFs = () => setFs(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);
  const toggleFs = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    } else {
      document.documentElement.requestFullscreen?.().catch(() => {});
    }
  };

  // Size the isolated desktop to the vendor's CURRENT viewport (not the physical
  // screen): with resize=scale the desktop is scaled to fit, and a screen-sized
  // desktop shown in a browser window whose aspect differs (tab bar, dock) was
  // letterboxed — dark bands and a blurry, offset page. Matching the viewport gives
  // a 1:1 fill; toggling full screen afterwards only changes the aspect slightly.
  // The broker keeps this size fixed for the session, so recordings stay correct.
  useEffect(() => {
    const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
    setDims(isolatedDims(touch, window.innerWidth, window.innerHeight, window.innerWidth, window.innerHeight));
  }, []);

  // Mirror GatewaySession: poll whether an admin is watching / has taken control so
  // the vendor sees a live-monitoring notice (transparency / KVKK).
  useEffect(() => {
    let stop = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/gateway/${siteId}/watch-status`, { cache: "no-store" });
        if (res.status === 401) {
          if (!stop) setEndReason("signed_out");
          return;
        }
        if (res.ok) {
          const s = (await res.json()) as { watching: boolean; controlHeld: boolean; ended?: string; message?: AdminMessage | null };
          if (!stop) { setWatching(s.watching); setControlHeld(s.controlHeld); setAdminMessage(s.message ?? null); if (s.ended) setEndReason(s.ended); }
        }
      } catch {
        /* ignore */
      }
    };
    void poll();
    const t = setInterval(poll, 2000);
    return () => { stop = true; clearInterval(t); };
  }, [siteId]);

  useEffect(() => {
    // Keep our branded splash up until the embedded KasmVNC client actually
    // CONNECTS — it adds `noVNC_connected` to its documentElement then. Dismissing
    // on iframe onLoad instead (document ready, but not yet connected) would
    // uncover KasmVNC's own "connecting" splash underneath. A 20 s fallback
    // guarantees we never trap the vendor behind it.
    const stopWaiting = viewer.onConnected(() => { setLostAt(null); setOpenFailed(false); setReady(true); setConnectedAt((t) => t ?? Date.now()); });
    const fallback = window.setTimeout(() => { stopWaiting(); setReady(true); }, 20000);
    return () => { stopWaiting(); window.clearTimeout(fallback); };
  }, [gen, viewer]);

  // Where the frame goes. On a host of its own every opening needs a new address.
  useEffect(() => {
    if (!dims) return;
    const params = `w=${dims.w}&h=${dims.h}&${KASM_PARAMS}${QUALITY_PARAMS[quality]}${mobile ? `&keep=${keptBrowser(siteId)}` : ""}`;
    if (!viewerOrigin) { setSrc(`/kasm-tunnel/?site=${siteId}&${KASM_PATH}&${params}`); return; }
    let stop = false;
    setSrc(null);
    void viewerAddress({ site: siteId }, params).then((url) => {
      if (stop) return;
      setSrc(url);
      setOpenFailed(!url);
    });
    return () => { stop = true; };
  }, [dims, gen, quality, siteId, viewerOrigin, mobile]);

  return (
    <>
      {src && (
        <iframe
          ref={attachFrame}
          title="Isolated browser"
          key={`${gen} ${src}`}
          src={src}
          style={{ position: "fixed", inset: 0, width: "100vw", height: "100vh", border: 0, pointerEvents: stopped ? "none" : undefined, transform: area?.keyboard ? `translateY(${-lift}px)` : undefined }}
          inert={stopped}
          tabIndex={stopped ? -1 : undefined}
          allow={viewerOrigin ? `clipboard-read ${viewerOrigin}; clipboard-write ${viewerOrigin}` : "clipboard-read; clipboard-write"}
        />
      )}
      {/* Drag catcher: the iframe would swallow drag events, so while files are being
          dragged a transparent layer above it owns the drop. */}
      <div
        style={{ position: "fixed", inset: 0, zIndex: dropState === "idle" ? -1 : 36, pointerEvents: dropState === "idle" ? "none" : "auto" }}
        onDragOver={(e) => e.preventDefault()} onDragLeave={onDragLeave} onDrop={onDrop}
      />
      <div style={{ position: "fixed", inset: 0, zIndex: 35, pointerEvents: "none" }} onDragEnter={onDragEnter} />
      {ready && dims && (
        <>
          {canUpload && <input ref={fileRef} type="file" style={{ display: "none" }} onChange={onPick} />}
          <SessionPanel
            siteName={siteName}
            mode="Isolated browser"
            connectedAt={connectedAt}
            quick={[
              { key: "fs", icon: "fullscreen", label: fs ? "Exit full screen" : "Full screen", active: fs, onClick: toggleFs },
              { key: "up", icon: "upload", label: "Upload", disabled: !canUpload, onClick: () => fileRef.current?.click() },
              { key: "kbd", icon: "keyboard", label: "Keyboard", onClick: openKeyboard, closes: mobile },
            ]}
            sections={[
              { title: "Session", items: [
                { key: "files", icon: canUpload || canDownload ? "upload" : "block", label: "File transfer", sub: !canUpload && !canDownload ? "Disabled for this resource by policy" : `${canUpload ? "Upload allowed (drop files on the screen)" : "Upload blocked"} · ${canDownload ? "download allowed" : "download blocked"}`, tone: canUpload || canDownload ? "ok" : "muted", onClick: canUpload ? () => fileRef.current?.click() : undefined, chevron: canUpload },
                ...(canDownload ? [{ key: "downloads", icon: "download" as const, label: "Downloads", sub: downloads.length ? `${downloads.length} file${downloads.length === 1 ? "" : "s"} ready — listed at the bottom left` : "Files the browser downloads appear here", tone: (downloads.length ? "ok" : "muted") as "ok" | "muted" }] : []),
                { key: "clipboard", icon: "clipboard", label: "Clipboard", sub: "Seamless copy & paste, as allowed by policy · Ctrl+Alt+Shift for the manual panel", tone: "ok", onClick: () => setClipOpen(true), chevron: true },
                { key: "rec", icon: "record", label: "Session recording", sub: recorded ? "This session is recorded for security & compliance" : "Not recorded", tone: recorded ? "danger" : "muted" },
                { key: "quality", icon: "gauge", label: "Streaming quality", sub: `${QUALITY_LABEL[quality]} — tap to change (reopens the browser)`, tone: "default", onClick: cycleQuality, chevron: true },
                { key: "iso", icon: "shield", label: "Isolation", sub: "The app runs in a throwaway browser inside the customer network; only pixels reach you", tone: "muted" },
              ] },
              ...(isTouch() ? [{ title: "Help", items: [
                mobile
                  ? { key: "classic", icon: "undo" as const, label: "Classic touch controls", sub: "Go back to the earlier keyboard; the browser reopens", tone: "muted" as const, onClick: () => setTouchControls("classic"), chevron: true }
                  : { key: "classic", icon: "touch" as const, label: "New touch controls", sub: "Your own keyboard with extra keys; the browser reopens", tone: "muted" as const, onClick: () => setTouchControls("touch"), chevron: true },
              ] }] : []),
            ]}
            leave={{ label: "Leave session", sub: "Close the isolated browser and return to My access", onClick: () => { leave(); window.location.href = "/access"; } }}
            onOpenChange={(open) => { panelOpenRef.current = open; if (open) mobileKbRef.current?.close(); }}
          />
          {!mobile && <OnScreenKeyboard sendKey={sendKeysym} />}
          {mobile && !stopped && <MobileKeyboard ref={mobileKbRef} terminal={false} overFrame enabled={() => !panelOpenRef.current && !stoppedRef.current} sendKey={sendKeysym} onArea={placeFrame} />}
          <FirstTips siteId={siteId} tips={mobile ? ["Keyboard: the tab on the right edge", "Controls: the tab on the left edge"] : [...(canUpload ? ["Drag files onto the screen to upload"] : []), "Copy & paste works seamlessly", "Controls: the tab on the left edge (drag to move it)"]} />
        </>
      )}
      {lostAt !== null && !stopped && <div className="gw-back" role="status"><span className="gw-back-dot" />Coming back to your session…</div>}
      <RecordingNotice active={recorded && ready} />
      <MonitorNotice watching={watching} controlHeld={controlHeld} />
      <AdminMessageBanner message={adminMessage} />
      <DropOverlay state={dropState} siteName={siteName} />
      <SessionEnded message={endedMessage} />
      <SessionFailed failure={openFailed && !endedMessage && lostAt === null ? { title: "The isolated browser did not open", hint: "Try again. If it happens again, tell your administrator.", detail: "" } : null} />
      <SessionToast toast={toast} />
      {clipOpen && (
        <div className="clip-overlay" role="dialog" aria-label="Clipboard" aria-modal="true">
          <div className="clip-panel">
            <div className="clip-title">Clipboard</div>
            <textarea ref={clipRef} className="clip-ta" spellCheck={false} placeholder="Paste text here — Send puts it on your clipboard for the session." autoFocus />
            <div className="clip-actions">
              <button type="button" className="clip-btn clip-btn-primary" onClick={sendClipboard}>Send to session</button>
              <button type="button" className="clip-btn" onClick={() => setClipOpen(false)}>Close</button>
            </div>
            <div className="clip-hint">Seamless clipboard is on: copying anywhere and pasting inside the session usually just works. Use this panel when your browser blocks clipboard access. Ctrl+Alt+Shift toggles · Esc closes</div>
          </div>
        </div>
      )}
      {ready && dims && canDownload && downloads.length > 0 && (
        <div className="ss-downloads">
          <div className="ss-downloads-title">Downloads ({downloads.length})</div>
          {downloads.map((d) => (
            <a key={d.name} href={`/api/isolated/files/download?site=${siteId}&name=${encodeURIComponent(d.name)}`} download={d.name} className="ss-downloads-item">↓ {d.name}</a>
          ))}
        </div>
      )}
      {(!ready || !dims) && <ConnectSplash />}
    </>
  );
}
