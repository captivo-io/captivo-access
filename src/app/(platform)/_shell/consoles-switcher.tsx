"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { ProductSymbol } from "@/components/product-symbols";
import { switchProductOnClick } from "@/lib/products/switch-transition";
import { platformConsoleItems } from "@/lib/products/platform-consoles";

/**
 * The platform consoles switcher (top bar, so it is there on narrow screens
 * too, where the sidebar gives way to the pill row). A disclosure: a button
 * with aria-expanded that shows a list of links. Tab moves through the links,
 * the arrow keys do too, Esc closes it and returns focus to the button, a click
 * outside or a navigation closes it. Renders nothing without a Captivo ID base.
 */
export function ConsolesSwitcher({ idBase }: { idBase: string | null }) {
  const items = platformConsoleItems(idBase);
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusFirst = useRef(false);
  const panelId = useId();
  const headId = useId();

  useEffect(() => { setOpen(false); }, [pathname]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      btnRef.current?.focus();
    };
    // Focus leaving the switcher (Tab past the last link) closes it.
    const onFocus = (e: FocusEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocus);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); document.removeEventListener("focusin", onFocus); };
  }, [open]);
  useEffect(() => {
    if (!open || !focusFirst.current) return;
    focusFirst.current = false;
    listRef.current?.querySelector<HTMLElement>("a")?.focus();
  }, [open]);

  if (items.length === 0) return null;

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
    <div className="pc-consoles" ref={wrapRef}>
      <button
        type="button"
        ref={btnRef}
        className="icon-btn pc-consoles-btn"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label="Platform consoles"
        title="Platform consoles"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          // ArrowDown opens the list with focus on its first link.
          if (e.key !== "ArrowDown") return;
          e.preventDefault();
          focusFirst.current = true;
          setOpen(true);
          if (open) listRef.current?.querySelector<HTMLElement>("a")?.focus();
        }}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="4" y="4" width="6" height="6" rx="1.5" /><rect x="14" y="4" width="6" height="6" rx="1.5" /><rect x="4" y="14" width="6" height="6" rx="1.5" /><rect x="14" y="14" width="6" height="6" rx="1.5" />
        </svg>
      </button>
      <div className="sb-pop pc-consoles-panel" id={panelId} hidden={!open}>
        <p className="sb-pop-h" id={headId}>Platform consoles</p>
        <ul ref={listRef} aria-labelledby={headId} onKeyDown={onListKey}>
          {items.map((it) => (
            <li key={it.product}>
              {it.current ? (
                <Link href={it.href} className="sb-pop-item sb-prod current" aria-current="page" onClick={() => setOpen(false)}>
                  <ProductSymbol product={it.symbol} size={20} />
                  <span className="sb-prod-text"><b>{it.title}</b><span>{it.label}</span></span>
                  <span className="sb-here">Current</span>
                </Link>
              ) : (
                <a href={it.href} className="sb-pop-item sb-prod" onClick={(e) => { switchProductOnClick(e, { product: it.symbol, href: it.href }); }}>
                  <ProductSymbol product={it.symbol} size={20} />
                  <span className="sb-prod-text"><b>{it.title}</b><span>{it.label}</span></span>
                </a>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
