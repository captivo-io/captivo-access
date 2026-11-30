import { record } from "rrweb";
import { installKeyCapture, type KeyEvent } from "./keys";
import { recBodies } from "./batch";

type RRWebEvent = { type?: number };

(() => {
  // The data-plane adds data-keys="1" to this script's tag when the site logs
  // typed input; read it now, while this script is the current one.
  const keysOn = (document.currentScript as HTMLScriptElement | null)?.dataset?.keys === "1";
  try {
    const KEY_STORE = "__captivo_rec_key";
    const SEQ_STORE = "__captivo_rec_seq";
    const newId = () => crypto.randomUUID?.() ?? String(Date.now()) + Math.random();

    // Persist key + seq per browser tab so a full navigation (redirect,
    // meta-refresh, SPA hard nav) continues ONE recording instead of starting a
    // fresh, snapshot-orphaned one. sessionStorage is per-tab and cleared when
    // the tab closes — exactly one vendor visit. Falls back to an in-memory key
    // when storage is unavailable (private mode). Note: a duplicated tab
    // inherits a copy of sessionStorage, so both tabs would share this key+seq;
    // that only interleaves chunks (never blanks a replay) and is an accepted
    // consequence of the per-tab design.
    let key: string;
    let seq: number;
    try {
      key = sessionStorage.getItem(KEY_STORE) ?? newId();
      sessionStorage.setItem(KEY_STORE, key);
      seq = Number(sessionStorage.getItem(SEQ_STORE) ?? "0") || 0;
    } catch {
      key = newId();
      seq = 0;
    }
    const persistSeq = (n: number) => {
      try { sessionStorage.setItem(SEQ_STORE, String(n)); } catch { /* ignore */ }
    };
    // When this tab's recording began: typed-input times are offsets from it,
    // the same origin the replay's timeline counts from.
    let t0 = Date.now();
    try {
      const saved = Number(sessionStorage.getItem("__captivo_rec_t0"));
      if (saved > 0) t0 = saved; else sessionStorage.setItem("__captivo_rec_t0", String(t0));
    } catch { /* ignore */ }

    // A page an app shows inside its own frame (CyberArk PVWA's content pane)
    // runs this script too. The top window's rrweb already records a
    // same-origin frame's document as part of the page; a second recorder here
    // wrote its own full snapshots into the same recording, and the replay
    // then drew the frame in place of the whole page (no logo, no icons, a
    // white content pane). Such a frame records nothing itself and shows no
    // notice; only typed input is still captured here, since that listens per
    // document.
    let sameOriginFrame = false;
    try { sameOriginFrame = window.self !== window.top && window.top!.location.origin === location.origin; } catch { /* cross-origin parent */ }

    let setWatched: (on: boolean) => void = () => {};
    // Visible, always-on notice that the session is being recorded
    // (transparency / consent). Same look as the gateway/isolated sessions: a
    // branded card for the first seconds, then a compact "REC" pill. Injected
    // only when the recorder actually runs and non-interactive, so it can never
    // block the app. Must never break the app, hence the guard.
    try {
      const MARK = '<svg width="20" height="20" viewBox="0 0 100 100" fill="none" aria-hidden="true"><defs><linearGradient id="carec" x1="16" y1="12" x2="84" y2="88" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#2EE6C9"/><stop offset="0.52" stop-color="#12B5B0"/><stop offset="1" stop-color="#0B7D73"/></linearGradient></defs><path d="M77.98 67.49 A33 33 0 1 1 77.98 32.51" stroke="url(#carec)" stroke-width="7.5" stroke-linecap="round"/><path fill-rule="evenodd" clip-rule="evenodd" d="M83 41.6 a8.4 8.4 0 1 1 0 16.8 a8.4 8.4 0 0 1 0 -16.8 Z M83 44.8 a3.1 3.1 0 0 0 -1.25 5.94 l -0.85 4.06 h 4.2 l -0.85 -4.06 A3.1 3.1 0 0 0 83 44.8 Z" fill="url(#carec)"/></svg>';
      const FONT = "system-ui,-apple-system,'Segoe UI',sans-serif";
      const badge = document.createElement("div");
      const base = "position:fixed;z-index:2147483647;display:flex;align-items:center;gap:10px;background:rgba(11,20,36,.93);color:#fff;border:1px solid rgba(255,107,122,.35);box-shadow:0 8px 24px rgba(0,0,0,.35);pointer-events:none;font-family:" + FONT + ";transition:all .25s ease;";
      const dot = '<span style="width:9px;height:9px;border-radius:50%;background:#ff4d4f;flex:0 0 auto;box-shadow:0 0 0 3px rgba(255,77,79,.25)"></span>';
      const expanded = () => {
        expandedNow = true;
        badge.setAttribute("style", base + "top:16px;left:50%;transform:translateX(-50%);border-radius:14px;padding:10px 16px 10px 14px;");
        badge.innerHTML = dot + MARK + '<span style="display:flex;flex-direction:column;gap:2px"><b style="font:600 13px/1.2 ' + FONT + '">This session is being recorded</b><span style="font:400 11px/1.2 ' + FONT + ';color:#8ea0ba">Captivo Access · security &amp; compliance</span></span>';
      };
      let watched = false;
      let expandedNow = false;
      const compact = () => {
        expandedNow = false;
        badge.setAttribute("style", base + "bottom:12px;left:12px;border-radius:999px;padding:6px 12px 6px 10px;");
        badge.innerHTML = dot + '<span style="font:700 11px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em;color:#ff8a8f">REC</span>' +
          (watched ? '<span style="font:600 11px/1 ' + FONT + ';color:#fff">This session is being monitored live.</span>' : "");
      };
      // Same notice the gateway and isolated sessions show while an admin
      // watches (WebLiveHub on the data-plane): asked every few seconds.
      setWatched = (on: boolean) => {
        if (on === watched) return;
        watched = on;
        if (!expandedNow) compact();
      };
      // Show the full card once per tab (first page of the session), the pill after.
      let seen = false;
      try { seen = sessionStorage.getItem("__captivo_rec_seen") === "1"; sessionStorage.setItem("__captivo_rec_seen", "1"); } catch { /* ignore */ }
      if (seen) compact(); else { expanded(); setTimeout(compact, 6000); }
      // A page the app shows inside its own frame (CyberArk PVWA's content
      // pane) runs this script too; the notice belongs to the window the
      // person sees, so a framed page never shows a second one. A frame we
      // cannot inspect counts as framed.
      let framed = true;
      try { framed = window.self !== window.top; } catch { /* cross-origin parent */ }
      const mount = () => { if (document.body) document.body.appendChild(badge); };
      if (!framed) { if (document.body) mount(); else addEventListener("DOMContentLoaded", mount); }
    } catch { /* never break the app */ }

    let buf: RRWebEvent[] = [];

    // In-session send: a plain fetch. sendBeacon and keepalive-fetch are both
    // hard-limited to 64 KB by the browser, which silently dropped the (large)
    // FullSnapshot batch -- leaving an unreplayable, snapshot-less recording.
    // The page is alive here, so a normal fetch completes. Bodies stay under
    // what one tunnel frame to the connector carries (recBodies): a lost body
    // leaves holes the player cannot rebuild ("Node with id ... not found").
    const LIVE_BODY_BYTES = 512 * 1024;
    // Terminal send (tab hidden / unloading): the page may die before a normal
    // fetch resolves, so use sendBeacon (survives unload) with a keepalive
    // fallback, in pieces under their 64 KB cap.
    const FINAL_BODY_BYTES = 60 * 1024;

    const send = (body: string, terminal: boolean) =>
      // .catch swallows async rejections too (a bare `void fetch` would let a
      // network-blip rejection surface as an unhandledrejection in the app).
      fetch("/__captivo/rec", {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
        keepalive: terminal,
      }).then(() => {}, () => {});
    // Live bodies go one after another: an admin watching live is fed them in
    // arrival order, and the text pieces of one big event only join back
    // together in order. (Storage orders by seq and would not mind.)
    let queue: Promise<void> = Promise.resolve();
    const post = (body: string, terminal: boolean) => {
      try {
        if (terminal) {
          if (navigator.sendBeacon("/__captivo/rec", new Blob([body], { type: "application/json" }))) return;
          void send(body, true);
          return;
        }
        queue = queue.then(() => send(body, false));
      } catch { /* recording must never break the app */ }
    };

    const flush = (terminal = false) => {
      if (buf.length === 0) return;
      const batch = buf;
      buf = [];
      let bodies: string[];
      try { bodies = recBodies(key, seq, batch, terminal ? FINAL_BODY_BYTES : LIVE_BODY_BYTES); } catch { return; }
      for (const body of bodies) post(body, terminal);
      seq += bodies.length;
      persistSeq(seq);
    };

    if (!sameOriginFrame) record({
      emit: (e: RRWebEvent) => {
        buf.push(e);
        // Flush the FullSnapshot (type 2) immediately via plain fetch so the
        // replay anchor is persisted right away, regardless of batching.
        if (e.type === 2 || buf.length >= 50) flush();
      },
      maskAllInputs: true, // conservative: never capture typed input values
    });
    // Once a second while anything changed: the batches also feed the live view
    // (data-plane WebLiveHub), where five seconds of lag was noticeable. An idle
    // page sends nothing.
    if (!sameOriginFrame) setInterval(() => flush(), 1000);
    const askWatched = () => {
      fetch("/__captivo/watched?key=" + encodeURIComponent(key), { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => { if (j) setWatched(Number(j.watching) > 0); })
        .catch(() => {});
    };
    if (!sameOriginFrame) {
      askWatched();
      setInterval(askWatched, 4000);
    }

    if (keysOn) {
      let kseq = 0;
      try { kseq = Number(sessionStorage.getItem("__captivo_keys_seq") ?? "0") || 0; } catch { /* ignore */ }
      let kbuf: KeyEvent[] = [];
      const sendKeys = (final: boolean) => {
        if (kbuf.length === 0) return;
        const body = JSON.stringify({ recordingKey: key, seq: kseq++, events: kbuf });
        kbuf = [];
        try { sessionStorage.setItem("__captivo_keys_seq", String(kseq)); } catch { /* ignore */ }
        try {
          if (final && navigator.sendBeacon("/__captivo/keys", new Blob([body], { type: "application/json" }))) return;
          fetch("/__captivo/keys", { method: "POST", body, headers: { "content-type": "application/json" }, keepalive: final }).catch(() => {});
        } catch { /* recording must never break the app */ }
      };
      const capture = installKeyCapture({ start: t0, emit: (e) => { kbuf.push(e); if (kbuf.length >= 20) sendKeys(false); } });
      setInterval(() => sendKeys(false), 5000);
      addEventListener("pagehide", () => { capture.flush(); sendKeys(true); });
    }
    addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush(true);
    });
    addEventListener("pagehide", () => flush(true));
  } catch {
    /* fail silent */
  }
})();
