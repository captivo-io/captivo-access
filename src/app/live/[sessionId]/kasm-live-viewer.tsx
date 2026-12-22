"use client";
import { useCallback, useEffect, useState } from "react";
import { ownHostViewer, sameHostViewer, viewerAddress } from "@/lib/isolated/viewer";
import { ConnectSplash } from "@/app/gateway/[siteId]/session/connect-splash";

// Admin viewer for an ISOLATED (KasmVNC) session: a second shared client to the same
// Xvnc via /kasm-view, or on the isolated browser's own host where it has one
// (viewerOrigin, lib/http/viewer-host.ts). The data plane passes this viewer's
// input on only while they hold control; view_only keeps the client from sending any. Toggling control
// reconnects the iframe (via the src key) in the new mode after the server records
// controlOwner. A branded splash covers every (re)connect — initial,
// take-control, and release — until the KasmVNC client actually connects, so its own
// loading splash never shows through.
export function KasmLiveViewer({ sessionId, canControl, viewerOrigin = null }: { sessionId: string; canControl: boolean; viewerOrigin?: string | null }) {
  const [controlling, setControlling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const viewOnly = !controlling;
  const [viewer] = useState(() => (viewerOrigin ? ownHostViewer(viewerOrigin) : sameHostViewer()));
  const attachFrame = useCallback((el: HTMLIFrameElement | null) => viewer.attach(el), [viewer]);
  // resize=scale: fit the shared desktop into the admin's window WITHOUT resizing it
  // (resize=remote would fight the vendor, who drives the actual desktop size).
  const params = `resize=scale&view_only=${viewOnly}`;
  const here = viewerOrigin ? null : `/kasm-view/?session=${encodeURIComponent(sessionId)}&path=kasm-view/websockify&${params}`;
  const [src, setSrc] = useState<string | null>(here);
  const [failed, setFailed] = useState(false);

  // On a host of its own every opening needs a new address (lib/isolated/viewer.ts).
  useEffect(() => {
    if (here) { setSrc(here); return; }
    let stop = false;
    setSrc(null);
    void viewerAddress({ session: sessionId }, params).then((url) => { if (!stop) { setSrc(url); setFailed(!url); } });
    return () => { stop = true; };
  }, [here, params, sessionId]);

  // Reset + wait for the connection on every (re)connect. A 20 s fallback never
  // traps the viewer.
  useEffect(() => {
    setReady(false);
    const stopWaiting = viewer.onConnected(() => setReady(true));
    const fallback = window.setTimeout(() => { stopWaiting(); setReady(true); }, 20000);
    return () => { stopWaiting(); window.clearTimeout(fallback); };
  }, [src, viewer]);

  async function toggleControl() {
    setBusy(true);
    const action = controlling ? "release" : "take";
    try {
      const res = await fetch(`/api/admin/live/${sessionId}/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      // 200 => granted/released; 409 => control held by another admin (stay read-only).
      if (res.ok) setControlling(action === "take");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "#000", overflow: "hidden" }}>
      {src && <iframe key={src} ref={attachFrame} title="Live session" src={src} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: 0 }} allow={viewerOrigin ? `clipboard-read ${viewerOrigin}; clipboard-write ${viewerOrigin}` : "clipboard-read; clipboard-write"} />}
      {!ready && !failed && <ConnectSplash />}
      {failed && <p role="alert" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "#fff", margin: 0 }}>The session could not be opened. Reload the page to try again.</p>}
      <div className="live-badge" style={{ zIndex: 60 }}>● LIVE{controlling ? " · CONTROLLING" : ""}</div>
      {canControl && (
        <button type="button" className="btn sm live-control" style={{ zIndex: 60 }} disabled={busy} onClick={toggleControl}>
          {controlling ? "Release control" : "Take control"}
        </button>
      )}
    </div>
  );
}
