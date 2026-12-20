"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ThemeSwitcher } from "@/components/theme-switcher";
import { PfIcon, type PfIconName } from "./ui";
import { NAV, PAGE_TITLES } from "./sidebar";
import { usePlatform, type TenantLite } from "./client";
import { HelpMenu } from "@/components/help-menu";

export interface JumpOption { kind: "page" | "tenant"; key: string; label: string; sub?: string; icon: PfIconName; href?: string; slug?: string }

/**
 * What the jump box lists for a query: matching pages first, then tenants by
 * name or slug (live before deleted), at most eight tenants. Empty query: the
 * pages. Pure.
 */
export function jumpOptions(q: string, tenants: TenantLite[]): JumpOption[] {
  const needle = q.trim().toLowerCase();
  const pages: JumpOption[] = NAV.flatMap((g) => g.items).map((it) => ({ kind: "page", key: it.href, label: it.label, icon: it.icon, href: it.href }));
  if (!needle) return pages;
  const pageHits = pages.filter((p) => p.label.toLowerCase().includes(needle));
  const tenantHits = tenants
    .filter((t) => t.name.toLowerCase().includes(needle) || t.slug.includes(needle))
    .sort((a, b) => Number(a.deleted) - Number(b.deleted) || Number(!a.name.toLowerCase().startsWith(needle)) - Number(!b.name.toLowerCase().startsWith(needle)) || a.name.localeCompare(b.name))
    .slice(0, 8)
    .map<JumpOption>((t) => ({ kind: "tenant", key: t.id, label: t.name, sub: t.deleted ? `${t.slug} · deleted` : t.slug, icon: "building", slug: t.slug }));
  return [...pageHits, ...tenantHits];
}

/**
 * Where the platform console's "?" leads: the operator guide for this console
 * (docs/platform-console.md in the public repository). No support entry: the
 * operators are Captivo's own.
 */
export const PLATFORM_DOCS_URL = "https://github.com/captivo-io/captivo-access/blob/main/docs/platform-console.md";

/**
 * The top bar: breadcrumb, the jump box, then the right-hand order every
 * Captivo console shares: the "?" help menu, the theme toggle, the alerts bell.
 */
export function PlatformTopbar() {
  const pathname = usePathname();
  const router = useRouter();
  const { tenants, alerts, openTenant } = usePlatform();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const options = useMemo(() => jumpOptions(q, tenants), [q, tenants]);
  const [mac, setMac] = useState(true);
  useEffect(() => { setMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)); }, []);

  // ⌘K / Ctrl+K focuses the box from anywhere (README §3.2).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        setOpen(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => { setOpen(false); setQ(""); }, [pathname]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);
  useEffect(() => { setActive(0); }, [q]);

  function choose(o: JumpOption | undefined) {
    if (!o) return;
    setOpen(false);
    setQ("");
    inputRef.current?.blur();
    if (o.kind === "page" && o.href) router.push(o.href);
    else if (o.slug) openTenant(o.slug);
  }

  const crumb = PAGE_TITLES[pathname] ?? (pathname.startsWith("/platform/tenants/") ? "Tenant" : "");
  return (
    <header className="ah">
      <nav className="ah-crumb" aria-label="Breadcrumb">
        <span>platform</span>
        {crumb && (<><span className="ah-sep" aria-hidden="true">/</span><b>{crumb}</b></>)}
      </nav>
      <div className="ah-right">
        <div className="pc-jump" ref={wrapRef}>
          <div className="pc-jump-box">
            <PfIcon name="search" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-label="Jump to a page or tenant"
              aria-expanded={open}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={open && options[active] ? `${listId}-${active}` : undefined}
              placeholder="Jump to a page or tenant…"
              value={q}
              onChange={(e) => { setQ(e.target.value); setOpen(true); }}
              onFocus={() => setOpen(true)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setActive((a) => Math.min(options.length - 1, a + 1)); }
                else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
                else if (e.key === "Enter") { e.preventDefault(); choose(options[active]); }
                else if (e.key === "Escape") { setOpen(false); inputRef.current?.blur(); }
              }}
            />
            <kbd aria-hidden="true">{mac ? "⌘ K" : "Ctrl K"}</kbd>
          </div>
          {/* Rendered always so aria-controls names an element; hidden while closed. */}
          <div className="pc-jump-panel" id={listId} role="listbox" aria-label="Pages and tenants" hidden={!open}>
            {options.length === 0 ? <div className="pc-jump-empty">Nothing matches.</div> : options.map((o, i) => (
              <div
                key={`${o.kind}-${o.key}`}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className="pc-jump-opt"
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => { e.preventDefault(); choose(o); }}
              >
                <PfIcon name={o.icon} />
                <span className="pc-jname">{o.label}{o.sub ? <span className="pc-muted pc-mono" style={{ fontSize: 11, marginLeft: 8 }}>{o.sub}</span> : null}</span>
                <span className="pc-jgroup">{o.kind === "page" ? "PAGE" : "TENANT"}</span>
              </div>
            ))}
          </div>
        </div>
        <HelpMenu docsUrl={PLATFORM_DOCS_URL} />
        <ThemeSwitcher />
        <Link href="/platform#alerts" className="icon-btn" aria-label={alerts ? `Alerts: ${alerts} open` : "Alerts: none open"} title={alerts ? `${alerts} open alert${alerts === 1 ? "" : "s"}` : "No open alerts"}>
          <PfIcon name="bell" />
          {alerts ? <span className="pc-alerts-dot" aria-hidden="true" /> : null}
        </Link>
      </div>
    </header>
  );
}
