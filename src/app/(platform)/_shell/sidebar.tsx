"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { SignOutButton } from "@/components/sign-out-button";
import { PfIcon, type PfIconName } from "./ui";
import { usePlatform, type TenantLite } from "./client";
import { PlatformConsolesSwitcher } from "./consoles-switcher";
import { planName } from "@/lib/platform/tenant-shape";
import { ProductSymbol } from "@/components/product-symbols";
import { switchProductOnClick } from "@/lib/products/switch-transition";
import { platformConsoleItems } from "@/lib/products/platform-consoles";

export interface NavItem { href: string; label: string; icon: PfIconName; exact?: boolean; badge?: "alerts" | "tenants" }
export const NAV: { group: string; items: NavItem[] }[] = [
  { group: "Overview", items: [{ href: "/platform", label: "Overview", icon: "home", exact: true, badge: "alerts" }] },
  { group: "Manage", items: [
    { href: "/platform/tenants", label: "Tenants", icon: "building", badge: "tenants" },
    { href: "/platform/activity", label: "Activity", icon: "activity" },
    { href: "/platform/admins", label: "Admins", icon: "shield" },
  ] },
  { group: "System", items: [
    { href: "/platform/jobs", label: "Jobs & provisioning", icon: "server" },
    { href: "/platform/settings", label: "Settings", icon: "sliders" },
  ] },
];
export const PAGE_TITLES: Record<string, string> = {
  "/platform": "Overview", "/platform/tenants": "Tenants", "/platform/activity": "Activity", "/platform/admins": "Platform admins",
  "/platform/jobs": "Jobs & provisioning", "/platform/settings": "Platform settings", "/platform/preferences": "Preferences",
};
export const SHORTCUT_CAP = 8;

export function isActive(pathname: string, it: Pick<NavItem, "href" | "exact">): boolean {
  return it.exact ? pathname === it.href : pathname === it.href || pathname.startsWith(`${it.href}/`);
}

/** The sidebar's tenant shortcuts: live tenants, most recently active first, at most SHORTCUT_CAP. Pure. */
export function shortcutTenants(tenants: TenantLite[]): TenantLite[] {
  return tenants
    .filter((t) => !t.deleted)
    .sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? "") || a.name.localeCompare(b.name))
    .slice(0, SHORTCUT_CAP);
}

export function tenantDot(t: TenantLite, now: number): { tone: "ok" | "warn"; live: boolean } {
  const warn = t.status !== "ACTIVE" || t.offline > 0;
  const live = !!t.lastActivity && now - new Date(t.lastActivity).getTime() < 3600_000;
  return { tone: warn ? "warn" : "ok", live };
}

/**
 * The Access console's sidebar (.sb, dark in both themes) for the operator: the
 * "Captivo Platform" lockup with the amber PLATFORM tag is the platform
 * consoles switcher (`idBase`: Captivo ID's base URL; null keeps it a plain
 * header), the host box names the platform host, and below the pages sit
 * shortcuts to the most recently active tenants. No view switch: an operator
 * has one view.
 */
export function PlatformSidebar({ user, host, healthTone, idBase }: { user: { name: string; email: string }; host: string; healthTone: "ok" | "warn" | "bad"; idBase: string | null }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const { tenants, alerts, openTenant } = usePlatform();
  const [menu, setMenu] = useState(false);
  const footRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(id); }, []);
  useEffect(() => { setMenu(false); }, [pathname]);
  useEffect(() => {
    if (!menu) return;
    const onDoc = (e: MouseEvent) => { if (footRef.current && !footRef.current.contains(e.target as Node)) setMenu(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [menu]);

  const live = tenants.filter((t) => !t.deleted);
  const shortcuts = shortcutTenants(tenants);
  const openSlug = params.get("drawer");
  const initialsOf = (user.name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("") || "?").toUpperCase();

  return (
    <aside className="sb" aria-label="Platform">
      <div className="sb-top">
        <PlatformConsolesSwitcher idBase={idBase} />
        <div className="sb-ws pc-host" title={host}>
          <span className="sb-ws-tile" aria-hidden="true">P<span className={`pc-host-dot ${healthTone}`} /></span>
          <span className="sb-ws-text">
            <b>Captivo Cloud</b>
            <span>{host}</span>
          </span>
        </div>
      </div>

      <nav className="sb-nav" aria-label="Platform pages">
        {NAV.map((g) => (
          <div key={g.group} className="sb-group">
            <p className="sb-group-h">{g.group}</p>
            {g.items.map((it) => {
              const active = isActive(pathname, it);
              const n = it.badge === "alerts" ? alerts : it.badge === "tenants" ? live.length : 0;
              return (
                <Link key={it.href} href={it.href} className={active ? "sb-link active" : "sb-link"} aria-current={active ? "page" : undefined}>
                  <PfIcon name={it.icon} />
                  <span className="sb-link-label">{it.label}</span>
                  {n ? (
                    <span className={`sb-badge ${it.badge === "alerts" ? "bad" : "muted"}`} aria-label={it.badge === "alerts" ? `${n} open alert${n === 1 ? "" : "s"}` : `${n} tenant${n === 1 ? "" : "s"}`}>{n}</span>
                  ) : null}
                </Link>
              );
            })}
          </div>
        ))}
        {shortcuts.length > 0 && (
          <div className="sb-group">
            <p className="sb-group-h">Tenants</p>
            {shortcuts.map((t) => {
              const d = tenantDot(t, now);
              const state = t.status !== "ACTIVE" ? "suspended" : t.offline > 0 ? `${t.offline} connector${t.offline === 1 ? "" : "s"} offline` : d.live ? "active within the hour" : "running";
              return (
                <button key={t.id} type="button" className={`pc-tlink${openSlug === t.slug ? " on" : ""}`} onClick={() => openTenant(t.slug)} aria-label={`${t.name}, ${state}`}>
                  <span className={`pc-dot ${d.tone}${d.live ? " live" : ""}`} aria-hidden="true" />
                  <span className="pc-tname">{t.name}</span>
                  {t.plan !== "free" ? <span className="pc-tplan" aria-hidden="true">{planName(t.plan)}</span> : null}
                </button>
              );
            })}
            {live.length > shortcuts.length ? <Link href="/platform/tenants" className="pc-tmore">All {live.length} tenants →</Link> : null}
          </div>
        )}
      </nav>

      <div className="sb-foot" ref={footRef}>
        <button type="button" className={menu ? "sb-user open" : "sb-user"} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
          <span className="sb-avatar" aria-hidden="true">{initialsOf}</span>
          <span className="sb-user-text">
            <b>{user.name}</b>
            <span>{user.email}</span>
          </span>
          <span className="pc-optag">Operator</span>
        </button>
        {menu && (
          <div className="sb-pop sb-pop-account" role="menu">
            <Link href="/platform/preferences" className="sb-pop-item" role="menuitem"><PfIcon name="user" size={16} /> Preferences</Link>
            <span className="sb-pop-sep" role="separator" />
            <SignOutButton className="sb-pop-item danger" role="menuitem"><PfIcon name="logout" size={16} /> Sign out</SignOutButton>
          </div>
        )}
      </div>
    </aside>
  );
}

/**
 * Below 1040px the sidebar gives way to this row of page pills (README §3.3).
 * The sidebar's lockup is also the platform consoles switcher, so the other
 * consoles follow the page pills here; without them a narrow window had no way
 * to reach Portal, Trust or ID.
 */
export function PlatformPills({ idBase }: { idBase: string | null }) {
  const pathname = usePathname();
  const { alerts } = usePlatform();
  const consoles = platformConsoleItems(idBase).filter((it) => !it.current);
  return (
    <nav className="pc-pills" aria-label="Platform pages">
      {NAV.flatMap((g) => g.items).map((it) => {
        const active = isActive(pathname, it);
        return (
          <Link key={it.href} href={it.href} className="pc-pill" aria-current={active ? "page" : undefined}>
            {it.label}
            {it.badge === "alerts" && alerts ? <span className="sb-badge bad" aria-label={`${alerts} open alerts`}>{alerts}</span> : null}
          </Link>
        );
      })}
      {consoles.length > 0 ? <span className="pc-pill-sep" aria-hidden="true" /> : null}
      {consoles.map((it) => (
        <a
          key={it.product}
          href={it.href}
          className="pc-pill pc-pill-console"
          aria-label={`Switch to the ${it.title} platform console`}
          onClick={(e) => { switchProductOnClick(e, { product: it.symbol, href: it.href }); }}
        >
          <ProductSymbol product={it.symbol} size={16} />
          {it.title}
        </a>
      ))}
    </nav>
  );
}
