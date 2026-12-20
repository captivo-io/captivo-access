"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { BrandMark } from "@/components/brand";
import { ProductSymbol } from "@/components/product-symbols";
import { switchProductOnClick } from "@/lib/products/switch-transition";
import { platformConsoleItems } from "@/lib/products/platform-consoles";

/** The "Captivo / Platform" lockup, shared by the static header and the switcher button. */
function Lockup() {
  return (
    <>
      <BrandMark size={32} />
      <span className="sb-product-name">
        <span className="sb-wordmark">Captivo</span>
        <span className="sb-product-code pc-platform">Platform</span>
      </span>
    </>
  );
}

const CHEV = (
  <span className="sb-chev" aria-hidden="true">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M8 10l4 4 4-4" /></svg>
  </span>
);

/**
 * The platform consoles switcher: the "Captivo Platform" lockup at the top of
 * the operator's sidebar IS the switcher, built and styled like the tenant
 * console's product switcher (.sb-product button, .sb-pop popover, the same
 * rows). Heading "Platform consoles"; entries Portal, Access (current), Trust,
 * ID, every other product through Captivo ID's /platform/go route.
 *
 * A disclosure: the button carries aria-expanded and the popover is a list of
 * links. Tab and the arrow keys move through the links, Esc closes it and
 * returns focus to the button, a click outside, focus leaving or a navigation
 * closes it. Without a Captivo ID base (self-hosted) the lockup is a plain,
 * non-interactive header, as it was before the switcher existed.
 */
export function PlatformConsolesSwitcher({ idBase }: { idBase: string | null }) {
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

  if (items.length === 0) {
    return <div className="sb-product pc-product"><Lockup /></div>;
  }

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
    <div className="pc-switch" ref={wrapRef}>
      <button
        type="button"
        ref={btnRef}
        className="sb-product pc-switch-btn"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label="Captivo Platform: switch platform console"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          // Enter, Space or ArrowDown opens the list with focus on its first
          // link; a pointer click opens it and leaves focus where it is.
          if (e.key !== "Enter" && e.key !== " " && e.key !== "ArrowDown") return;
          e.preventDefault();
          focusFirst.current = true;
          setOpen(true);
          if (open) listRef.current?.querySelector<HTMLElement>("a")?.focus();
        }}
      >
        <Lockup />
        {CHEV}
      </button>
      <div className="sb-pop sb-pop-consoles" id={panelId} hidden={!open}>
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
