"use client";
import { SignOutButton } from "@/components/sign-out-button";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import type { NavModel, NavSection } from "@/lib/nav/model";
import type { ProductMenuItem } from "@/lib/products/product-menu";
import type { ShellWorkspace } from "@/lib/nav/shell-data";
import { ProductSymbol } from "@/components/product-symbols";
import { PRODUCT_TITLES, switchProductOnClick } from "@/lib/products/switch-transition";
import { PRODUCT_LINES, switcherItems } from "@/lib/products/switcher-items";
import { NavIcon } from "./nav-icons";
import { useLiveCount } from "./live-count";
import type { AccountState } from "@/lib/auth/account-state";
import type { PlanBadgeData } from "@/lib/platform/plan-summary-data";
import { PlanBadge } from "./plan-badge";
import { SupportMenuItem } from "./support-menu-item";

/** Arrow keys, Home and End move between a menu's items. */
function moveFocus(e: React.KeyboardEvent, menu: HTMLElement | null) {
  if (!menu || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  if (items.length === 0) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    e.key === "Home" ? 0
    : e.key === "End" ? items.length - 1
    : e.key === "ArrowDown" ? (at + 1) % items.length
    : (at <= 0 ? items.length : at) - 1;
  items[next]?.focus();
}

export type ShellView = "admin" | "user";

/**
 * The sidebar of the design hand-off: the product switcher (its header, the
 * one place to move between Captivo products), workspace, the menu in
 * groups, and at the foot the console / User switch, named after the role (only for someone who has
 * both) and the signed-in person. Below 1000px it is a drawer, opened from the
 * header's menu button through <html data-nav-open>.
 */
export function Sidebar({ model, view, roleLabel, products, workspace, user, accountUrl, supportUrl = null, account, planBadge }: {
  model: NavModel;
  view: ShellView;
  /** The console side of the view switch is named after the person's role (Admin, Operator, Auditor). */
  roleLabel: string;
  products: ProductMenuItem[];
  workspace: ShellWorkspace;
  user: { name: string; email: string };
  /** The Captivo account page, or null where there is no centre (self-hosted). */
  accountUrl: string | null;
  /** Captivo ID's support desk for Access, or null where there is none (self-hosted) or the person has no console role. */
  supportUrl?: string | null;
  account: AccountState;
  /** The plan badge beside the product header; null where there is no plan (self-hosted). */
  planBadge?: PlanBadgeData | null;
}) {
  const pathname = usePathname();
  const [menu, setMenu] = useState<null | "products" | "account">(null);
  const rootRef = useRef<HTMLElement>(null);
  const productBtnRef = useRef<HTMLButtonElement>(null);
  const productMenuRef = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);
  const live = useLiveCount(model.showSearch);

  const sections: NavSection[] = view === "admin" && model.admin.length > 0 ? model.admin : model.user;
  const isActive = (href: string) => (href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`));
  const initials = (user.name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("") || "?").toUpperCase();

  // Navigating closes the drawer and any open menu.
  useEffect(() => {
    document.documentElement.dataset.navOpen = "";
    setMenu(null);
  }, [pathname]);
  useEffect(() => {
    if (!menu) return;
    const onDoc = (e: MouseEvent) => { if (rootRef.current && !rootRef.current.contains(e.target as Node)) setMenu(null); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Focus goes back to the button that opened the product menu.
      if (menu === "products") productBtnRef.current?.focus();
      setMenu(null);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [menu]);
  // Opened from the keyboard: focus lands on the first item.
  useEffect(() => {
    if (menu !== "products" || !focusFirst.current) return;
    focusFirst.current = false;
    productMenuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menu]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") document.documentElement.dataset.navOpen = ""; };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <div className="sb-scrim" onClick={() => { document.documentElement.dataset.navOpen = ""; }} aria-hidden="true" />
      <aside className="sb" id="app-sidebar" ref={rootRef} aria-label="Main">
        <div className="sb-top">
          <div className="sb-top-row">
          <button
            type="button"
            ref={productBtnRef}
            className="sb-product"
            aria-haspopup="menu"
            aria-expanded={menu === "products"}
            aria-controls="sb-products-menu"
            onClick={() => setMenu((m) => (m === "products" ? null : "products"))}
            onKeyDown={(e) => {
              // Enter or Space opens the menu with focus on its first item; a
              // pointer click opens it and leaves focus where it is.
              if (e.key !== "Enter" && e.key !== " " && e.key !== "ArrowDown") return;
              e.preventDefault();
              focusFirst.current = true;
              setMenu("products");
            }}
          >
            <ProductSymbol product="ACCESS" size={30} />
            <span className="sb-product-name">
              <span className="sb-wordmark">Captivo</span>
              <span className="sb-product-code">Access</span>
            </span>
            <span className="sb-chev" aria-hidden="true"><NavIcon name="chev" size={16} /></span>
          </button>
          {planBadge && <PlanBadge plan={planBadge.plan} dot={planBadge.dot} />}
          </div>
          {menu === "products" && (
            <div
              className="sb-pop sb-pop-products"
              id="sb-products-menu"
              role="menu"
              aria-labelledby="sb-products-h"
              ref={productMenuRef}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.nativeEvent.stopImmediatePropagation();
                  setMenu(null);
                  productBtnRef.current?.focus();
                  return;
                }
                moveFocus(e, productMenuRef.current);
              }}
            >
              <p className="sb-pop-h" id="sb-products-h">Switch product</p>
              {switcherItems(products, accountUrl).map((it) =>
                it.state === "current" ? (
                  <div key={it.product} className="sb-pop-item sb-prod current" role="menuitem" tabIndex={-1} aria-current="true">
                    <ProductSymbol product={it.product} size={20} />
                    <span className="sb-prod-text"><b>{PRODUCT_TITLES[it.product]}</b><span>{PRODUCT_LINES[it.product]}</span></span>
                    <span className="sb-here">Current</span>
                  </div>
                ) : (
                  <a
                    key={it.product}
                    href={it.href}
                    className="sb-pop-item sb-prod"
                    role="menuitem"
                    onClick={(e) => switchProductOnClick(e, { product: it.product, href: it.href })}
                  >
                    <ProductSymbol product={it.product} size={20} />
                    <span className="sb-prod-text"><b>{PRODUCT_TITLES[it.product]}</b><span>{PRODUCT_LINES[it.product]}</span></span>
                    {it.state === "setup" && <span className="sb-here">Needs setup</span>}
                  </a>
                ),
              )}
            </div>
          )}

          <div className="sb-ws" title={workspace.host ?? undefined}>
            <span className="sb-ws-tile" aria-hidden="true">{(workspace.name[0] ?? "A").toUpperCase()}</span>
            <span className="sb-ws-text">
              <b>{workspace.name}</b>
              {workspace.host && <span>{workspace.host}</span>}
            </span>
          </div>
        </div>

        <nav className="sb-nav">
          {sections.map((s) => (
            <div key={s.label} className="sb-group">
              <p className="sb-group-h">{s.label}</p>
              {s.items.map((it) => {
                const active = isActive(it.href);
                // The live count is polled in the browser, like the header pill;
                // sessions waiting for a moderator (a warn badge) come first.
                const liveCount = it.href === "/admin/live" && it.badgeTone !== "warn";
                const n = liveCount ? live : it.badge;
                const tone = liveCount ? "ok" : it.badgeTone;
                return (
                  <Link key={it.href} href={it.href} className={active ? "sb-link active" : "sb-link"} aria-current={active ? "page" : undefined}>
                    <NavIcon name={it.icon} />
                    <span className="sb-link-label">{it.label}</span>
                    {n ? <span className={`sb-badge ${tone ?? "muted"}`} title={it.badgeTitle} aria-label={it.badgeTitle}>{n}</span> : null}
                    {it.badge2 ? <span className={`sb-badge sb-badge2 ${it.badge2.tone}`} title={`${it.badge2.n} ${it.badge2.title}`} aria-label={`${it.badge2.n} ${it.badge2.title}`}>{it.badge2.n}</span> : null}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="sb-foot">
          {model.canSwitchView && model.admin.length > 0 && (
            <>
              <p className="sb-group-h">View</p>
              <div className="seg sb-view" role="group" aria-label="View">
                <Link href="/" className={view === "admin" ? "seg-opt on" : "seg-opt"} aria-pressed={view === "admin"}>{roleLabel}</Link>
                <Link href="/access" className={view === "user" ? "seg-opt on" : "seg-opt"} aria-pressed={view === "user"}>User</Link>
              </div>
            </>
          )}
          <button
            type="button"
            className={menu === "account" ? "sb-user open" : "sb-user"}
            aria-haspopup="menu"
            aria-expanded={menu === "account"}
            onClick={() => setMenu((m) => (m === "account" ? null : "account"))}
          >
            <span className="sb-avatar" aria-hidden="true">{initials}</span>
            <span className="sb-user-text">
              <b>{user.name}</b>
              <span>{user.email}</span>
            </span>
            <span className="sb-user-chev" aria-hidden="true"><NavIcon name="chev" size={14} /></span>
          </button>
          {menu === "account" && (
            <div className="sb-pop sb-pop-account" role="menu">
              <Link href="/settings/passkeys" className="sb-pop-item" role="menuitem"><NavIcon name="key" size={16} /> Passkeys</Link>
              <Link href="/settings/recovery" className="sb-pop-item" role="menuitem">
                <NavIcon name="shield" size={16} /> Recovery
                {!account.recoveryOn && <span className="sb-pop-dot" title="Recovery isn't set up" aria-label="not set up" />}
              </Link>
              <Link href={view === "admin" ? "/settings/preferences" : "/preferences"} className="sb-pop-item" role="menuitem"><NavIcon name="settings" size={16} /> Preferences</Link>
              {(supportUrl || (accountUrl && account.idLinked)) && <span className="sb-pop-sep" role="separator" />}
              <SupportMenuItem href={supportUrl} />
              {accountUrl && account.idLinked && (
                <>
                  <a
                    href={accountUrl}
                    className="sb-pop-item"
                    role="menuitem"
                    onClick={(e) => switchProductOnClick(e, { product: "ID", href: accountUrl })}
                  >
                    <NavIcon name="users" size={16} /> Captivo account
                  </a>
                </>
              )}
              <span className="sb-pop-sep" role="separator" />
              <SignOut />
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

function SignOut() {
  return (
    <SignOutButton className="sb-pop-item danger" role="menuitem">
      <NavIcon name="logout" size={16} /> Sign out
    </SignOutButton>
  );
}
