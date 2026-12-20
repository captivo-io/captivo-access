"use client";

import { useEffect, useId, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { switchProductOnClick } from "@/lib/products/switch-transition";

const ICON = {
  help: (<><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01" /></>),
  book: (<><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z" /><path d="M4 19V5M8 7h7" /></>),
  ticket: (<><path d="M3 8a2 2 0 0 0 0 4v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4a2 2 0 0 1 0-4V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2z" /><path d="M14 4v14" strokeDasharray="2 2" /></>),
};

function Glyph({ name, size = 18 }: { name: keyof typeof ICON; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON[name]}
    </svg>
  );
}

/**
 * The header's "?": a small disclosure menu, the same in the tenant console,
 * a person's own access and the platform console (the cross-product
 * consistency contract, 2026-12-20). A button with aria-expanded that shows a
 * list of links:
 *
 *  1. "Documentation": `docsUrl`, in a new tab (the reader keeps the console).
 *  2. "Open a support request": `supportUrl`, Captivo ID's new-request form
 *     with Access preselected, in the same tab like every other jump to
 *     Captivo ID. Left out when null (self-hosted, Captivo ID not configured,
 *     a role that asks its own administrator, or the platform console).
 *
 * Tab and the arrow keys move through the links, Esc closes the menu and
 * returns focus to the button, a click outside, focus leaving or a navigation
 * closes it. The panel is in the markup while closed (hidden), so
 * aria-controls always names an element.
 */
export function HelpMenu({ docsUrl, supportUrl = null }: { docsUrl: string; supportUrl?: string | null }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusFirst = useRef(false);
  const panelId = useId();

  useEffect(() => { setOpen(false); }, [pathname]);
  useEffect(() => {
    if (!open) return;
    const outside = (t: EventTarget | null) => !!wrapRef.current && !wrapRef.current.contains(t as Node);
    const onDoc = (e: MouseEvent) => { if (outside(e.target)) setOpen(false); };
    const onFocus = (e: FocusEvent) => { if (outside(e.target)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      btnRef.current?.focus();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  useEffect(() => {
    if (!open || !focusFirst.current) return;
    focusFirst.current = false;
    listRef.current?.querySelector<HTMLElement>("a")?.focus();
  }, [open]);

  function onListKey(e: React.KeyboardEvent) {
    const links = Array.from(listRef.current?.querySelectorAll<HTMLElement>("a") ?? []);
    const i = links.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (i + 1) % links.length;
    else if (e.key === "ArrowUp") next = (i - 1 + links.length) % links.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = links.length - 1;
    if (next < 0) return;
    e.preventDefault();
    links[next]?.focus();
  }

  return (
    <div className="ah-help" ref={wrapRef}>
      <button
        type="button"
        ref={btnRef}
        className="icon-btn ah-help-btn"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label="Help"
        title="Help"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown") return;
          e.preventDefault();
          focusFirst.current = true;
          setOpen(true);
          if (open) listRef.current?.querySelector<HTMLElement>("a")?.focus();
        }}
      >
        <Glyph name="help" />
      </button>
      <div className="sb-pop ah-help-panel" id={panelId} hidden={!open}>
        <ul ref={listRef} aria-label="Help" onKeyDown={onListKey}>
          <li>
            <a className="sb-pop-item" href={docsUrl} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)}>
              <Glyph name="book" size={16} /> Documentation<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </li>
          {supportUrl ? (
            <li>
              <a className="sb-pop-item" href={supportUrl} onClick={(e) => { setOpen(false); switchProductOnClick(e, { product: "ID", href: supportUrl }); }}>
                <Glyph name="ticket" size={16} /> Open a support request
              </a>
            </li>
          ) : null}
        </ul>
      </div>
    </div>
  );
}
