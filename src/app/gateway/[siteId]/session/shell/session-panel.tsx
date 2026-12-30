"use client";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { BrandMark } from "@/components/brand";
import { Icon, type IconName } from "./icons";
import { useEdgeDrag } from "./edge-drag";

export type PanelQuick = { key: string; icon: IconName; label: string; active?: boolean; disabled?: boolean; onClick?: () => void; /** Close the panel first (the action needs the session screen). */ closes?: boolean };
export type PanelItem = {
  key: string; icon: IconName; label: string; sub?: ReactNode;
  tone?: "default" | "ok" | "warn" | "danger" | "muted";
  onClick?: () => void; disabled?: boolean;
  chevron?: boolean; // navigates / opens something
  closes?: boolean; // close the panel first
};

function elapsed(from: number, now: number): string {
  const s = Math.max(0, Math.floor((now - from) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

/**
 * On a touch screen the open panel follows the part of the page the browser
 * really shows: after a rotation, a zoom or with the keyboard up that is not the
 * whole page, and a panel laid out on the page would have its close button and
 * its end outside the screen.
 */
function useVisibleArea(open: boolean): CSSProperties | undefined {
  const [area, setArea] = useState<CSSProperties>();
  useEffect(() => {
    const vv = window.visualViewport;
    if (!open || !vv || !window.matchMedia("(pointer: coarse)").matches) return;
    const read = () => setArea({ top: vv.offsetTop, left: vv.offsetLeft, bottom: "auto", height: vv.height, maxWidth: vv.width });
    read();
    vv.addEventListener("resize", read);
    vv.addEventListener("scroll", read);
    return () => { vv.removeEventListener("resize", read); vv.removeEventListener("scroll", read); setArea(undefined); };
  }, [open]);
  return area;
}

// Branded slide-in control panel shared by the gateway (RDP/SSH/VNC) and the
// isolated-browser session. Header = Captivo Access mark + resource name + mode;
// a row of quick toggles; grouped list items with icon, label and live status;
// footer = session timer + leave.
export function SessionPanel({ siteName, mode, connectedAt, quick, sections, leave, onOpenChange }: {
  siteName: string; mode: string; connectedAt: number | null;
  quick: PanelQuick[]; sections: { title: string; items: PanelItem[] }[];
  leave: { label: string; sub: string; onClick: () => void };
  /** Told when the panel opens or closes, so the session can pause keyboard input to the remote meanwhile. */
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    onOpenChange?.(open);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const { attach: handleRef, style: handleStyle, handlers: handleEvents } = useEdgeDrag("captivo.session.controls-top");
  const area = useVisibleArea(open);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open]);

  return (
    <>
      <button type="button" ref={handleRef} style={handleStyle} {...handleEvents} className={`ss-handle${open ? " open" : ""}`} onClick={() => setOpen((v) => !v)} aria-label="Session controls" aria-expanded={open} title="Session controls · drag to move">
        <BrandMark size={18} />
        <span className="ss-handle-label">Controls</span>
      </button>
      {open && <div className="ss-scrim" onClick={() => setOpen(false)} />}
      <aside className={`ss-panel${open ? " open" : ""}`} style={area} role="dialog" aria-label="Session controls" aria-hidden={!open}>
        <header className="ss-head">
          <div className="ss-brand"><BrandMark size={26} /><span className="ss-brand-word">Captivo</span><span className="ss-brand-access">Access</span></div>
          <button type="button" className="ss-iconbtn" onClick={() => setOpen(false)} aria-label="Close">{Icon.close(16)}</button>
        </header>
        <div className="ss-site">
          <div className="ss-site-name">{siteName}</div>
          <div className="ss-site-mode">{mode}{connectedAt ? <> · <span className="ss-timer">{elapsed(connectedAt, now)}</span></> : null}</div>
        </div>
        {quick.length > 0 && (
          <div className="ss-quick">
            {quick.map((q) => (
              <button key={q.key} type="button" className={`ss-quick-btn${q.active ? " active" : ""}`} disabled={q.disabled} onClick={() => { if (q.closes) setOpen(false); q.onClick?.(); }} aria-pressed={q.active}>
                <span className="ss-quick-ic">{Icon[q.icon](20)}</span>
                <span>{q.label}</span>
              </button>
            ))}
          </div>
        )}
        <div className="ss-body">
          {sections.map((s) => (
            <section key={s.title} className="ss-section">
              <div className="ss-section-title">{s.title}</div>
              {s.items.map((it) => (
                <button key={it.key} type="button" className={`ss-item tone-${it.tone ?? "default"}`} disabled={it.disabled || !it.onClick} onClick={() => { if (it.closes) setOpen(false); it.onClick?.(); }}>
                  <span className="ss-item-ic">{Icon[it.icon](18)}</span>
                  <span className="ss-item-main">
                    <span className="ss-item-label">{it.label}</span>
                    {it.sub ? <span className="ss-item-sub">{it.sub}</span> : null}
                  </span>
                  {it.chevron && it.onClick ? <span className="ss-item-chev">{Icon.chevron(16)}</span> : null}
                </button>
              ))}
            </section>
          ))}
        </div>
        <footer className="ss-foot">
          <button type="button" className="ss-item tone-danger" onClick={leave.onClick}>
            <span className="ss-item-ic">{Icon.leave(18)}</span>
            <span className="ss-item-main"><span className="ss-item-label">{leave.label}</span><span className="ss-item-sub">{leave.sub}</span></span>
          </button>
        </footer>
      </aside>
    </>
  );
}
