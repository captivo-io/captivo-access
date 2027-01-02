"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useRef, useState } from "react";
import { clipboardCaps } from "@/lib/gateway/clipboard-caps";
import { createClipboardBridge, type ClipboardBridge } from "./clipboard";
import { pasteKeySequence, isBrowserPasteKey, KEYSYM, type GatewayProtocol } from "@/lib/gateway/paste-keys";
import { setupGatewayTouch, type TouchController } from "./shell/gateway-touch";
import { setupMobileTouch, readTouchPref, saveTouchPref, type MobileTouch, type TouchPref, type VisibleArea } from "./shell/mobile-touch";
import { MobileKeyboard, type MobileKeyboardHandle } from "./shell/mobile-keyboard";
import { useScreenAwake } from "./shell/use-screen-awake";
import { clampFont, DEFAULT_FONT, readTerminalFont, saveTerminalFont } from "@/lib/session/terminal-font";
import { dropSession, GIVE_UP_MS, keepSession, keptSession, retryDelay } from "@/lib/session/kept";
import { desktopSize } from "@/lib/session/view";
import { ConnectSplash } from "./connect-splash";
import { OnScreenKeyboard } from "./on-screen-keyboard";
import { SessionPanel } from "./shell/session-panel";
import { RecordingNotice, MonitorNotice, ModerationNotice, type SessionModeration, AdminMessageBanner, type AdminMessage, SessionToast, DropOverlay, FirstTips, SessionEnded, SessionFailed, type ToastState } from "./shell/notices";
import { sessionEndMessage } from "@/lib/session/end-reason";
import { sessionFailure, type SessionFailure } from "@/lib/gateway/connect-error";
import { SessionWatermark } from "./shell/watermark";
import { InputGate } from "./shell/input-gate";

// Fullscreen HTML5 session: embeds guacamole-common-js and points it at the
// data-plane guac-tunnel (same origin, fronted by nginx). The server drives the
// guacd handshake + credential injection; this only renders + sends input.
export function GatewaySession({ siteId, siteName, recorded, clipboardMode, protocol = "RDP", watermarkText = null, vault = null }: { siteId: string; siteName: string; recorded: boolean; clipboardMode: string; protocol?: GatewayProtocol; watermarkText?: string | null; vault?: string | null }) {
  const caps = clipboardCaps(clipboardMode);
  const ref = useRef<HTMLDivElement>(null);
  const vaultRef = useRef(vault);
  const [error, setError] = useState<SessionFailure | null>(null);
  const [ready, setReady] = useState(false);
  // Why an earlier session here ended stays in watch-status for a while; only
  // an end after this one connected is this one's (a new try after a
  // moderator_left end used to close at once).
  const connectedRef = useRef(false);
  const [watching, setWatching] = useState(false);
  const [guests, setGuests] = useState<string[]>([]);
  const [controlBy, setControlBy] = useState("");
  const [moderation, setModeration] = useState<SessionModeration | null>(null);
  const [adminMessage, setAdminMessage] = useState<AdminMessage | null>(null);
  const [controlHeld, setControlHeld] = useState(false);
  const guacRef = useRef<any>(null);
  const fsRef = useRef<any>(null);
  const clientRef = useRef<any>(null);
  const clipRef = useRef<ClipboardBridge | null>(null);
  // Keyboard and mouse to the remote: paused while an overlay needs them,
  // stopped once the session failed or ended (shell/input-gate.ts).
  const [gate] = useState(() => new InputGate());
  const clipboardOpenRef = useRef(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [canUpload, setCanUpload] = useState(false);
  const [toastState, setToastState] = useState<ToastState | null>(null);
  const setToast = (text: string | null, tone: ToastState["tone"] = "info") => setToastState(text ? { text, tone } : null);
  const [dropState, setDropState] = useState<"idle" | "over" | "blocked">("idle");
  const dragDepth = useRef(0);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  // Why the access recheck closed the session (dataplane/recheck.go); shown only
  // once this page had a session, so a reason left from an earlier one is not.
  const [endReason, setEndReason] = useState<string | null>(null);
  const endedMessage = connectedAt !== null && endReason ? sessionEndMessage(endReason) : null;
  useEffect(() => {
    endedRef.current = !!endedMessage;
    if (endedMessage) { dropSession(siteId); clientRef.current?.disconnect(); }
  }, [endedMessage, siteId]);
  // A failed or ended session leaves a dialog over the screen. The remote
  // display used to keep the input: the page hid the system pointer (the remote
  // draws its own, frozen under the dialog once the session stopped) and the
  // guac keyboard swallowed Tab/Enter, so the dialog's buttons could not be
  // found or pressed. Now the display lets go: no input, no drawn pointer.
  const live = !error && !endedMessage;
  const [isFs, setIsFs] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const touchRef = useRef<TouchController | null>(null);
  const kbInputRef = useRef<HTMLTextAreaElement | null>(null);
  const isTouch = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
  // Phones and tablets: the user's choice of touch controls, kept per device.
  // "classic" is the handling before 2.112.0 (shell/gateway-touch.ts).
  const [touchPref, setTouchPref] = useState<TouchPref>(readTouchPref);
  const mobile = isTouch && touchPref !== "classic";
  const mobileRef = useRef<MobileTouch | null>(null);
  const mobileKbRef = useRef<MobileKeyboardHandle | null>(null);
  const areaRef = useRef<VisibleArea | null>(null);
  const [holdAt, setHoldAt] = useState<{ x: number; y: number; n: number } | null>(null);
  const filePickRef = useRef<HTMLInputElement | null>(null);
  // Coming back to a session after the phone cut it off (dataplane/guaclink.go).
  // Each try is a new connection: the effect below runs again.
  const [attempt, setAttempt] = useState(0);
  const [comingBack, setComingBack] = useState(false);
  const lostRef = useRef<{ at: number; tries: number } | null>(null);
  const leaveKept = () => { dropSession(siteId); clientRef.current?.disconnect(); };
  const endedRef = useRef(false);
  // A Windows that takes touches itself (RDP): offered once it says so.
  const [remoteTouch, setRemoteTouch] = useState(false);
  const [directTouch, setDirectTouch] = useState(false);
  const directRef = useRef(false);
  const toggleDirect = () => {
    const next = !directTouch;
    setDirectTouch(next); directRef.current = next;
    mobileRef.current?.setDirect(next);
    setToast(next ? "Your fingers go to the remote computer" : "Gestures are back");
  };
  const chooseTouch = (pref: TouchPref) => {
    saveTouchPref(pref);
    if (pref === "classic" || touchPref === "classic") { leaveKept(); window.location.reload(); return; }
    setTouchPref(pref);
    setDirectTouch(false); directRef.current = false;
    mobileRef.current?.setDirect(false);
    mobileRef.current?.setMode(pref);
    setToast(pref === "trackpad" ? "Trackpad: your finger moves the pointer, tap to click" : "Touch: tap what you want to click");
  };
  useScreenAwake(isTouch && ready && live);
  // The terminal's text size: guacd says which one it uses (onargv) and takes a new one.
  const fontRef = useRef(DEFAULT_FONT);
  const sendFont = (pt: number) => {
    const c = clientRef.current, G = guacRef.current;
    if (!c || !G) return;
    const w = new G.StringWriter(c.createArgumentValueStream("text/plain", "font-size"));
    w.sendText(String(pt));
    w.sendEnd();
    fontRef.current = pt;
  };
  const changeText = (step: 1 | -1) => {
    const pt = clampFont(fontRef.current + step);
    if (pt === fontRef.current || !gate.keyboardOn) return;
    sendFont(pt);
    saveTerminalFont(pt);
    setToast(`Text size ${pt}`);
  };
  const openKeyboard = () => {
    if (mobile) { mobileKbRef.current?.open(); return; }
    if (isTouch && kbInputRef.current) { kbInputRef.current.focus(); return; }
    document.querySelector<HTMLButtonElement>(".osk-handle")?.click();
  };
  const resetZoom = () => { touchRef.current?.reset(); mobileRef.current?.resetZoom(); setZoomed(false); };
  // Remote audio (RDP): guacamole-common-js plays it through one shared
  // AudioContext; muting = suspending that context. Browsers gate audio on a
  // user gesture, so the context is (re)started on the first click.
  const [soundOn, setSoundOn] = useState(true);
  const soundOnRef = useRef(true);
  const audioCtx = () => { try { return guacRef.current?.AudioContextFactory?.getAudioContext?.() ?? null; } catch { return null; } };
  const toggleSound = () => {
    const next = !soundOnRef.current;
    soundOnRef.current = next; setSoundOn(next);
    const ctx = audioCtx();
    if (ctx) { if (next) ctx.resume?.().catch(() => {}); else ctx.suspend?.().catch(() => {}); }
    setToast(next ? "Sound on" : "Sound muted", "info");
  };
  useEffect(() => {
    const onFs = () => setIsFs(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);
  const [autoSyncBlocked, setAutoSyncBlocked] = useState(false);
  // Modifier state as forwarded to the remote, so the Ctrl+V intercept and the
  // replayed paste chord never double-press Ctrl.
  const modsRef = useRef({ ctrl: false, alt: false, shift: false, insert: false });

  // Press `keys` in order and release in reverse on the remote.
  const sendChord = (keys: number[]) => {
    const c = clientRef.current;
    if (!c) return;
    for (const k of keys) c.sendKeyEvent(1, k);
    for (const k of [...keys].reverse()) c.sendKeyEvent(0, k);
  };
  // Push text into guacd's clipboard and make the remote paste it now.
  const pasteIntoSession = (text: string): boolean => {
    const r = clipRef.current?.pushLocal(text);
    if (r === "blocked") return false;
    sendChord(pasteKeySequence(protocol, modsRef.current.ctrl));
    return true;
  };

  useEffect(() => {
    if (!toastState) return;
    const t = setTimeout(() => setToastState(null), 3500);
    return () => clearTimeout(t);
  }, [toastState]);

  // The only ways to open/close the clipboard panel: the ref is what the
  // document paste listener and the Esc key check, so opening by state alone
  // (as the Controls panel did) sent a paste into the panel to the session.
  const openClipboard = () => { clipboardOpenRef.current = true; setClipboardOpen(true); };
  const closeClipboard = () => { clipboardOpenRef.current = false; setClipboardOpen(false); };
  const toggleFs = () => {
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
  };

  useEffect(() => {
    if (live) return;
    gate.stop();
    clipboardOpenRef.current = false;
    setClipboardOpen(false);
    setDropState("idle");
    dragDepth.current = 0;
    try { clientRef.current?.getDisplay?.()?.showCursor?.(false); } catch { /* no display yet */ }
    touchRef.current?.destroy();
    touchRef.current = null;
    mobileRef.current?.destroy();
    mobileRef.current = null;
    mobileKbRef.current?.close();
    if (document.pointerLockElement) document.exitPointerLock?.();
  }, [live, gate]);

  // While the clipboard panel is open the guac keyboard is suspended so keys go
  // to the textarea instead of the remote.
  useEffect(() => {
    if (clipboardOpen) {
      gate.hold("clipboard");
      const ta = taRef.current;
      if (ta) {
        ta.value = caps.allowCopyOut ? (clipRef.current?.getRemoteText() ?? "") : "";
        ta.readOnly = !caps.allowPasteIn;
        ta.focus();
        ta.select();
      }
    } else {
      gate.free("clipboard");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipboardOpen]);

  // Guacamole convention: Ctrl+Alt+Shift toggles the clipboard panel. Capture
  // phase so it preempts the guac keyboard; Esc closes while open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (gate.isStopped) return;
      if (e.ctrlKey && e.altKey && e.shiftKey && !e.repeat) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (clipboardOpenRef.current) {
          closeClipboard();
        } else {
          openClipboard();
        }
      } else if (clipboardOpenRef.current && e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeClipboard();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const onDragEnter = (e: React.DragEvent) => {
    if (!hasFiles(e) || gate.isStopped) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDropState(fsRef.current ? "over" : "blocked");
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDropState("idle");
  };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDropState("idle");
    uploadFiles(Array.from(e.dataTransfer?.files ?? []));
  };
  const uploadFiles = (files: File[]) => {
    const fs = fsRef.current, G = guacRef.current;
    if (!files.length || !G || gate.isStopped) return;
    if (!fs) {
      // guacd only exposes a filesystem when file transfer is enabled for the
      // resource (SFTP for SSH, a mapped drive for RDP) — never fail silently.
      setToast("File transfer is disabled for this resource", "warn");
      return;
    }
    for (const file of files) {
      setToast(`Uploading ${file.name}…`);
      // Read the whole file, then stream it with ArrayBufferWriter (which chunks +
      // sends every blob in order, then we end the stream). We deliberately avoid
      // Guacamole.BlobWriter: its ack-chained sender reuses a single FileReader and,
      // when an extra stream-open ack advances it twice, silently skips one 6 KB
      // blob — corrupting large multi-chunk uploads (verified: one chunk dropped
      // mid-file). ArrayBufferWriter has no such ack-timing race.
      const fr = new FileReader();
      fr.onerror = () => setToast(`Upload failed: ${file.name}`, "danger");
      fr.onload = () => {
        const stream = fs.createOutputStream(file.type || "application/octet-stream", "/" + file.name);
        const writer = new G.ArrayBufferWriter(stream);
        writer.onack = (status: any) => {
          if (status.isError()) setToast(`Upload failed: ${file.name}`, "danger");
        };
        writer.sendData(fr.result);
        writer.sendEnd();
        setToast(`Uploaded ${file.name}`, "ok");
      };
      fr.readAsArrayBuffer(file);
    }
  };

  useEffect(() => {
    let client: any;
    let onResize: (() => void) | null = null;
    let onFocus: (() => void) | null = null;
    let onPaste: ((e: ClipboardEvent) => void) | null = null;
    let disposed = false;
    let over = false; // the remote computer ended the session itself
    let heardAt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const visible = new AbortController();
    // Fallback: reveal the real canvas/error if guacd never reaches CONNECTED, so
    // the vendor is never stuck behind the splash.
    const readyTimer = window.setTimeout(() => setReady(true), 20000);

    (async () => {
      const mod: any = await import("guacamole-common-js");
      const Guacamole = mod.default ?? mod;
      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      // The tunnel URL must carry NO query — guacamole-common-js appends "?"+data.
      const tunnel = new Guacamole.WebSocketTunnel(`${proto}://${window.location.host}/guac-tunnel`);
      client = new Guacamole.Client(tunnel);
      clientRef.current = client;
      // The data plane tells the user a typed line was refused by the resource's command list (dataplane/guacgate.go).
      const guacHandler = tunnel.oninstruction;
      tunnel.oninstruction = (opcode: string, parameters: string[]) => {
        heardAt = Date.now();
        if (opcode === "captivo-session") { keepSession(siteId, parameters[0]); return; }
        if (opcode === "captivo-gone") {
          dropSession(siteId);
          over = true;
          if (disposed) return;
          // A page opened anew starts a new session; one that was cut off says what happened.
          if (!lostRef.current) { setAttempt((a) => a + 1); return; }
          lostRef.current = null;
          setComingBack(false);
          setError({ title: "The session has ended", hint: "It stays open for three minutes while you are away. The computer or an administrator may also have ended it. Try again to start a new one.", detail: null });
          return;
        }
        if (opcode === "error" || opcode === "disconnect") { over = true; dropSession(siteId); }
        if (opcode === "captivo-notice") {
          if (!disposed) setToast(parameters[0] || "Command refused", "danger");
          return;
        }
        guacHandler?.(opcode, parameters);
      };
      // The first status wins: guacd's error instruction carries the reason, and
      // the tunnel closing right after it must not replace it with a vaguer one.
      const fail = (status?: { code?: number; message?: string }) => setError((prev) => prev ?? sessionFailure(status, vaultRef.current));
      const lost = (status?: { code?: number; message?: string }) => {
        if (disposed || endedRef.current) return;
        if (!mobile || over || !keptSession(siteId)) { setComingBack(false); fail(status); return; }
        const l = (lostRef.current ??= { at: Date.now(), tries: 0 });
        if (Date.now() - l.at > GIVE_UP_MS) { dropSession(siteId); lostRef.current = null; setComingBack(false); fail(status); return; }
        setComingBack(true);
        clearTimeout(retry);
        const again = () => { if (!disposed) setAttempt((a) => a + 1); };
        // Behind another app there is nothing to come back to yet.
        if (document.visibilityState === "visible") retry = setTimeout(again, retryDelay(l.tries++));
        else document.addEventListener("visibilitychange", again, { once: true, signal: visible.signal });
      };
      tunnel.onerror = lost;
      if (mobile) {
        // Back from another app the connection is often dead without saying so.
        let hiddenAt = 0;
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState !== "visible") { hiddenAt = Date.now(); return; }
          if (!connectedRef.current || Date.now() - hiddenAt < 3000) return;
          const back = Date.now();
          setTimeout(() => { if (!disposed && !over && heardAt < back && tunnel.isConnected()) { tunnel.disconnect(); lost(); } }, 2500);
        }, { signal: visible.signal });
        client.onmultitouch = (_layer: any, touches: number) => { if (!disposed) setRemoteTouch(touches > 0); };
      }
      client.onerror = fail;
      // Dismiss the connect splash once guacd reaches CONNECTED (state 3).
      client.onstatechange = (state: number) => { if (state === 3 && !disposed) { const again = !!lostRef.current; lostRef.current = null; setComingBack(false); if (again) setToast("Back in your session", "ok"); connectedRef.current = true; mobileRef.current?.sendSize(); const pt = mobile && protocol === "SSH" ? readTerminalFont() : null; if (pt && (!again || pt !== fontRef.current)) sendFont(pt); setReady(true); setConnectedAt((t) => t ?? Date.now()); } };

      guacRef.current = Guacamole;
      client.onfile = (stream: any, mimetype: string, filename: string) => {
        if (!disposed) setToast(`Downloading ${filename}…`);
        const reader = new Guacamole.BlobReader(stream, mimetype);
        reader.onend = () => {
          try {
            const url = URL.createObjectURL(reader.getBlob());
            const a = document.createElement("a");
            a.href = url; a.download = filename; a.style.display = "none";
            document.body.appendChild(a); a.click();
            // Remove + revoke only after the browser has started the download —
            // doing it synchronously after click() cancels it silently.
            setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 2000);
            if (!disposed) setToast(`Downloaded ${filename}`, "ok");
          } catch {
            if (!disposed) setToast(`Download failed: ${filename}`, "danger");
          }
        };
        // guacd streams downloads on demand: after the "file" instruction it sends
        // the first blob only once the client acknowledges the stream. The Client
        // sends no ack when onfile is handled, and BlobReader only acks blobs as
        // they arrive — so without this initial ack guacd waits forever, no blob or
        // end ever comes, and onend never fires. This kicks off the transfer.
        stream.sendAck("OK", 0);
      };
      client.onargv = (stream: any, _type: string, name: string) => {
        if (name !== "font-size") return;
        const reader = new Guacamole.StringReader(stream);
        let text = "";
        reader.ontext = (t: string) => { text += t; };
        reader.onend = () => { const pt = Number(text); if (pt > 0) fontRef.current = pt; };
      };
      client.onfilesystem = (object: any) => {
        fsRef.current = object;
        if (!disposed) setCanUpload(true);
      };
      clipRef.current = createClipboardBridge(client, Guacamole, caps, (b) => { if (!disposed) setAutoSyncBlocked(b); });

      const display = client.getDisplay();
      const el = display.getElement();
      // A stage wraps the display so touch pinch-zoom can transform it without
      // disturbing the guac canvas or its coordinate mapping.
      const stage = document.createElement("div");
      stage.className = "gw-stage";
      stage.appendChild(el);
      if (ref.current) {
        ref.current.innerHTML = "";
        ref.current.appendChild(stage);
      }
      if (disposed) return;

      const vw = () => Math.floor(window.innerWidth);
      const vh = () => Math.floor(window.innerHeight);
      // Fixed 96 DPI (100% scale). Multiplying by devicePixelRatio (e.g. 2 on a
      // Retina Mac) made the RDP target render at 200% — icons/text too large.
      const dpi = 96;

      // Scale the rendered display to exactly fit the viewport.
      const fit = () => {
        const dw = display.getWidth();
        const dh = display.getHeight();
        if (dw > 0 && dh > 0) display.scale(Math.min(window.innerWidth / dw, window.innerHeight / dh));
      };
      if (!mobile) display.onresize = fit;

      // The data plane takes no size under 640x480; a terminal gets the phone's
      // real size once connected (mobileRef.sendSize).
      const screenSize = { width: vw(), height: vh() };
      const size = !mobile ? screenSize
        : protocol === "SSH" ? { width: Math.max(640, screenSize.width), height: Math.max(480, screenSize.height) }
        : desktopSize(screenSize);
      const resumeParams = () => {
        const id = keptSession(siteId);
        return id ? `&resume=${encodeURIComponent(id)}` : `&keep=1${protocol === "RDP" ? "&touch=1" : ""}`;
      };
      client.connect(`site=${encodeURIComponent(siteId)}&w=${size.width}&h=${size.height}&dpi=${dpi}${mobile ? resumeParams() : ""}`);

      const keyboard = new Guacamole.Keyboard(document);
      // On touch devices, also listen to a hidden input; focusing it raises the
      // phone's own keyboard and its keystrokes (incl. IME) reach guacd.
      if (isTouch && !mobile && kbInputRef.current) keyboard.listenTo(kbInputRef.current);
      const trackMods = (k: number, down: boolean) => {
        if (k === KEYSYM.ctrlL || k === KEYSYM.ctrlR) modsRef.current.ctrl = down;
        if (k === KEYSYM.altL || k === KEYSYM.altR) modsRef.current.alt = down;
        if (k === KEYSYM.shiftL || k === KEYSYM.shiftR) modsRef.current.shift = down;
        if (k === KEYSYM.insert) modsRef.current.insert = down;
      };
      // Ctrl+V is the browser's paste gesture: swallow the `v` (Ctrl itself was
      // already forwarded) and let the browser's default fire the `paste` event
      // below, which carries the clipboard text with no permission prompt.
      // Returning false = don't preventDefault, so that event actually fires.
      const kd = (k: number) => {
        trackMods(k, true);
        if (isBrowserPasteKey(k, modsRef.current)) return false;
        client.sendKeyEvent(1, k);
        return false;
      };
      const ku = (k: number) => {
        trackMods(k, false);
        if (isBrowserPasteKey(k, modsRef.current)) return false;
        client.sendKeyEvent(0, k);
        return false;
      };
      gate.attachKeyboard(keyboard, kd, ku);

      // First user gesture unlocks audio playback (autoplay policy); respect mute.
      const unlock = () => { const ctx = audioCtx(); if (ctx && soundOnRef.current) ctx.resume?.().catch(() => {}); };
      el.addEventListener("mousedown", unlock, { once: true, capture: true });
      const send = (state: any) => client.sendMouseState(state);
      let mouse: any = null;
      if (mobile && ref.current) {
        if (!gate.isStopped) {
          mobileRef.current = setupMobileTouch({
            client, host: ref.current, stage, element: el,
            mode: touchPref === "trackpad" ? "trackpad" : "touch",
            terminal: protocol === "SSH",
            enabled: () => !gate.isStopped,
            onKeyboard: () => mobileKbRef.current?.toggle(),
            onHold: (x, y) => setHoldAt((h) => ({ x, y, n: (h?.n ?? 0) + 1 })),
            onZoom: (z) => { if (!disposed) setZoomed(z); },
            onTextSize: changeText,
          });
          mobileRef.current.setDirect(directRef.current);
          if (areaRef.current) mobileRef.current.setArea(areaRef.current);
        }
        // Sound may start only from a touch or a key.
        ref.current.addEventListener("touchend", unlock, { once: true });
      } else if (isTouch) {
        if (!gate.isStopped) {
          touchRef.current = setupGatewayTouch(Guacamole, client, stage, el);
          touchRef.current.onZoomChange((z) => { if (!disposed) setZoomed(z); });
        }
      } else {
        mouse = new Guacamole.Mouse(el);
        gate.attachMouse(mouse, send);
      }

      // On window resize, ask the remote to match the new viewport, then refit.
      if (!mobile) onResize = () => {
        try {
          client.sendSize(vw(), vh());
        } catch {
          /* ignore */
        }
        fit();
      };
      if (onResize) window.addEventListener("resize", onResize);
      // Push the browser clipboard to the remote whenever the session regains
      // focus (and once now), so a Ctrl+V inside the session pastes it. Silent
      // no-op where the Clipboard API is blocked — the manual panel covers that.
      onFocus = () => clipRef.current?.syncFromBrowser();
      window.addEventListener("focus", onFocus);
      // The paste gesture (Ctrl+V / Shift+Insert / Edit → Paste): the browser hands
      // us the clipboard text directly. Ignored while the panel's textarea has it.
      onPaste = (e: ClipboardEvent) => {
        if (clipboardOpenRef.current || gate.isStopped) return;
        const text = e.clipboardData?.getData("text/plain") ?? "";
        e.preventDefault();
        // Shift+Insert was forwarded to the remote as-is (a desktop pastes on it
        // itself): only refresh guacd's clipboard, don't replay a second paste.
        const shiftInsert = modsRef.current.shift && modsRef.current.insert;
        if (!caps.allowPasteIn) {
          // Paste-in is blocked by policy: forward the plain chord so a remote-side
          // paste (its own clipboard) still behaves as before.
          if (!shiftInsert) sendChord(pasteKeySequence(protocol, modsRef.current.ctrl));
          return;
        }
        if (shiftInsert) clipRef.current?.pushLocal(text);
        else pasteIntoSession(text);
      };
      document.addEventListener("paste", onPaste);
      if (!mobile) fit();
      clipRef.current?.syncFromBrowser();
    })().catch(() => setError({ title: "Couldn't start the session", hint: "Reload the page to try again.", detail: null }));

    return () => {
      disposed = true;
      window.clearTimeout(readyTimer);
      clearTimeout(retry);
      visible.abort();
      try {
        if (onResize) window.removeEventListener("resize", onResize);
        if (onFocus) window.removeEventListener("focus", onFocus);
        if (onPaste) document.removeEventListener("paste", onPaste);
        touchRef.current?.destroy();
        touchRef.current = null;
        mobileRef.current?.destroy();
        mobileRef.current = null;
        gate.detach();
        client?.disconnect();
      } catch {
        /* ignore */
      }
    };
    // The touch choice is read once: changing it between touch and trackpad is
    // applied live, to or from classic reloads the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteId, gate, attempt]);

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
          const s = (await res.json()) as { watching: boolean; controlHeld: boolean; guests?: string[] | null; controlBy?: string; ended?: string; message?: AdminMessage | null; moderation?: SessionModeration | null };
          if (!stop) {
            setModeration(s.moderation ?? null);
            setWatching(s.watching);
            setControlHeld(s.controlHeld);
            setGuests(s.guests ?? []);
            setControlBy(s.controlBy ?? "");
            setAdminMessage(s.message ?? null);
            if (s.ended && connectedRef.current) setEndReason(s.ended);
          }
        }
      } catch {
        /* ignore */
      }
    };
    void poll();
    const t = setInterval(poll, 2000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [siteId]);

  // Phones ask the user before a page may read their clipboard; refused or
  // unavailable, the clipboard panel takes the text.
  const pasteFromDevice = () => {
    if (!navigator.clipboard?.readText) { openClipboard(); return; }
    navigator.clipboard.readText().then(
      (text) => { if (text && pasteIntoSession(text)) setToast("Pasted into the session", "ok"); },
      () => openClipboard(),
    );
  };
  const canFullscreen = typeof document !== "undefined" && !!document.fullscreenEnabled;
  const trackpadOn = touchPref === "trackpad";

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000", overflow: "hidden" }} onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      {!ready && !error && <ConnectSplash />}
      {/* Hidden input: on touch, focusing it raises the phone keyboard and its
          keystrokes flow to guacd via Guacamole.Keyboard.listenTo. */}
      {!mobile && <textarea ref={kbInputRef} className="gw-kbsink" aria-hidden="true" tabIndex={-1} autoCapitalize="none" autoCorrect="off" spellCheck={false} />}
      <input ref={filePickRef} type="file" multiple hidden data-testid="gw-file" onChange={(e) => { uploadFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
      {/* Dedicated display target: the guac client clears this via innerHTML, so the
          overlays below must NOT live inside it (they'd be wiped on connect). */}
      {/* The system pointer is hidden only over the live display (the remote
          draws its own there); overlays and a stopped session get it back. */}
      <div ref={ref} data-testid="gw-display" className={mobile ? "gw-mobile" : undefined} aria-hidden={live ? undefined : true} style={{ position: "absolute", inset: 0, cursor: live && !isTouch ? "none" : "default", pointerEvents: live ? "auto" : "none" }} />
      {ready && (
        <>
          <SessionPanel
            siteName={siteName}
            mode={protocol === "SSH" ? "SSH terminal" : protocol === "VNC" ? "VNC desktop" : "Remote desktop (RDP)"}
            connectedAt={connectedAt}
            quick={[
              ...(mobile ? [
                { key: "kbd", icon: "keyboard" as const, label: "Keyboard", onClick: openKeyboard, closes: true },
                { key: "touch", icon: (trackpadOn ? "trackpad" : "touch") as "trackpad" | "touch", label: trackpadOn ? "Trackpad" : "Touch", onClick: () => chooseTouch(trackpadOn ? "touch" : "trackpad"), closes: true },
              ] : []),
              ...(!mobile || canFullscreen ? [{ key: "fs", icon: "fullscreen" as const, label: isFs ? "Exit full screen" : "Full screen", active: isFs, onClick: toggleFs }] : []),
              { key: "clip", icon: "clipboard", label: "Clipboard", onClick: openClipboard },
              ...(protocol === "RDP"
                ? [{ key: "snd", icon: (soundOn ? "sound" : "mute") as "sound" | "mute", label: soundOn ? "Sound on" : "Muted", active: soundOn, onClick: toggleSound }]
                : mobile ? [] : [{ key: "kbd", icon: "keyboard" as const, label: "Keyboard", onClick: openKeyboard }]),
            ]}
            sections={[
              { title: "Session", items: [
                { key: "clipboard", icon: "clipboard", label: "Clipboard", sub: `${caps.allowCopyOut ? "Copy out allowed" : "Copy out blocked"} · ${caps.allowPasteIn ? "paste in allowed" : "paste in blocked"}${autoSyncBlocked && caps.allowPasteIn ? " · Ctrl+V pastes" : ""}`, tone: caps.allowCopyOut && caps.allowPasteIn ? "ok" : "warn", onClick: openClipboard, chevron: true },
                { key: "files", icon: canUpload ? "upload" : "block", label: "File transfer", sub: canUpload ? (isTouch ? "Choose files or photos to upload; downloads open here" : "Enabled: choose files here or drop them anywhere on the screen; downloads open here") : "Disabled for this resource by policy", tone: canUpload ? "ok" : "muted", onClick: canUpload ? () => filePickRef.current?.click() : undefined, chevron: true },
                { key: "rec", icon: "record", label: "Session recording", sub: recorded ? "This session is recorded for security & compliance" : "Not recorded", tone: recorded ? "danger" : "muted" },
                ...(protocol === "RDP" ? [
                  { key: "print", icon: "printer" as const, label: "Printing", sub: "If enabled by policy, print to \"Captivo Printer\" — the PDF arrives as a download", tone: "muted" as const },
                  ...(mobile ? [] : [{ key: "kbd2", icon: "keyboard" as const, label: isTouch ? "Keyboard" : "On-screen keyboard", sub: isTouch ? "Raise your device keyboard" : "For touch devices and special keys", tone: "muted" as const, onClick: openKeyboard, chevron: true }]),
                ] : []),
              ] },
              { title: "Help", items: [
                ...(mobile ? [
                  { key: "gestures", icon: (trackpadOn ? "trackpad" : "touch") as "trackpad" | "touch", label: trackpadOn ? "Trackpad" : "Touch", sub: `${trackpadOn ? "Move the pointer with one finger, tap to click" : "Tap to click, tap twice to double-click"} · hold to right-click · hold, then move to drag · two fingers scroll · ${protocol === "SSH" ? "pinch to change the text size" : "pinch to zoom"} · three-finger tap opens the keyboard`, tone: "muted" as const },
                  ...(remoteTouch ? [{ key: "direct", icon: "touch" as const, label: "Windows touch", sub: directTouch ? "On: your fingers go to the remote computer as on its own touch screen. Press to use the gestures above again" : "Off: press to send your fingers to the remote computer as on its own touch screen, for apps that zoom and swipe", tone: (directTouch ? "ok" : "muted") as "ok" | "muted", onClick: toggleDirect, chevron: true }] : []),
                  { key: "classic", icon: "undo" as const, label: "Classic touch controls", sub: "Go back to the earlier touch behaviour; the session reconnects", tone: "muted" as const, onClick: () => chooseTouch("classic"), chevron: true },
                ] : isTouch ? [
                  { key: "classic", icon: "touch" as const, label: "New touch controls", sub: "Trackpad mode, scrolling and extra keys; the session reconnects", tone: "muted" as const, onClick: () => chooseTouch("touch"), chevron: true },
                ] : []),
                ...(mobile ? [] : [{ key: "tips", icon: "info" as const, label: "Shortcuts", sub: protocol === "SSH" ? "Ctrl+V pastes · right-click pastes in the terminal · Ctrl+Alt+Shift opens the clipboard panel" : "Ctrl+V pastes · Ctrl+Alt+Shift opens the clipboard panel", tone: "muted" as const }]),
              ] },
            ]}
            leave={{ label: "Leave session", sub: "Disconnect and return to My access", onClick: () => { leaveKept(); window.location.href = "/access"; } }}
            onOpenChange={(open) => { if (open) { gate.hold("panel"); mobileKbRef.current?.close(); } else gate.free("panel"); }}
          />
          {!mobile && <OnScreenKeyboard sendKey={(keysym, pressed) => clientRef.current?.sendKeyEvent(pressed ? 1 : 0, keysym)} />}
          <FirstTips siteId={siteId} tips={mobile ? ["Tap to click, hold to right-click", protocol === "SSH" ? "Pinch to change the text size" : "Two fingers scroll, pinch to zoom", "Keyboard: the tab on the right edge", "Trackpad mode: Controls, on the left edge"] : [...(canUpload ? ["Drag files onto the screen to upload"] : []), "Ctrl+V pastes your clipboard", "Controls: the tab on the left edge (drag to move it)"]} />
        </>
      )}
      {mobile && live && (
        <MobileKeyboard
          ref={mobileKbRef}
          terminal={protocol === "SSH"}
          enabled={() => gate.keyboardOn}
          sendKey={(keysym, pressed) => clientRef.current?.sendKeyEvent(pressed ? 1 : 0, keysym)}
          onTextSize={protocol === "SSH" ? changeText : undefined}
          onPaste={caps.allowPasteIn ? pasteFromDevice : undefined}
          onArea={(a) => { areaRef.current = a; mobileRef.current?.setArea(a); }}
        />
      )}
      {holdAt && <div key={holdAt.n} className="gw-hold" style={{ left: holdAt.x, top: holdAt.y }} />}
      {zoomed && <button type="button" className="gw-zoom-reset" onClick={resetZoom}>Reset zoom</button>}
      <RecordingNotice active={recorded && ready} />
      <MonitorNotice watching={watching} controlHeld={controlHeld} guests={guests} controlBy={controlBy} />
      <AdminMessageBanner message={adminMessage} />
      <ModerationNotice moderation={moderation} />
      <DropOverlay state={dropState} siteName={siteName} />
      <SessionToast toast={toastState} />
      {clipboardOpen && (
        <div className="clip-overlay" role="dialog" aria-label="Clipboard" aria-modal="true">
          <div className="clip-panel">
            <div className="clip-title">Clipboard</div>
            {(caps.allowCopyOut || caps.allowPasteIn) ? (
              <>
                <textarea
                  ref={taRef}
                  className="clip-ta"
                  spellCheck={false}
                  placeholder={caps.allowPasteIn ? "Paste text here — Send types it into the session." : "Remote clipboard (read-only)"}
                />
                <div className="clip-actions">
                  {caps.allowPasteIn && (
                    <button
                      type="button"
                      className="clip-btn clip-btn-primary"
                      onClick={() => {
                        const text = taRef.current?.value ?? "";
                        closeClipboard();
                        if (text && pasteIntoSession(text)) setToast("Pasted into the session", "ok");
                      }}
                    >
                      Send to session
                    </button>
                  )}
                  <button type="button" className="clip-btn" onClick={closeClipboard}>Close</button>
                </div>
                <div className="clip-hint">
                  Ctrl+V pastes your clipboard straight into the session{protocol === "SSH" ? " · right-click pastes in the terminal" : ""}
                  {autoSyncBlocked && caps.allowPasteIn ? " · automatic sync is blocked by this browser, Ctrl+V still works" : ""}
                  {" · "}Ctrl+Alt+Shift toggles this panel · Esc closes
                </div>
              </>
            ) : (
              <>
                <div className="clip-disabled">Clipboard is disabled for this resource.</div>
                <div className="clip-actions"><button type="button" className="clip-btn" onClick={closeClipboard}>Close</button></div>
              </>
            )}
          </div>
        </div>
      )}
      {comingBack && !error && !endedMessage && (
        <div className="gw-back" role="status"><span className="gw-back-dot" />Coming back to your session…</div>
      )}
      {!endedMessage && <SessionFailed failure={error} />}
      <SessionWatermark text={watermarkText} />
      <SessionEnded message={endedMessage} />
    </div>
  );
}
