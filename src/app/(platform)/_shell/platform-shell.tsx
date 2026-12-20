"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { PlatformContext, pfFetch, type LiveData, type PlatformCtx, type TenantLite } from "./client";
import { PlatformPills, PlatformSidebar } from "./sidebar";
import { PlatformTopbar } from "./topbar";
import { TenantDrawer } from "./tenant-drawer";
import { NewTenantDialog } from "./new-tenant-dialog";
import { ConsoleFooter } from "@/components/console-footer";

/** How often the console asks for the heartbeat, alert count and newest events (README §6: 15–30 s). */
export const LIVE_POLL_MS = 20_000;

/**
 * The platform console's shell: the Access console shell (.shell / .sb / .ah)
 * with the operator's sidebar, the top bar with the jump box, the pill row on
 * narrow screens, and the overlays every page shares: the tenant drawer
 * (?drawer=slug), the New tenant dialog (?new=1) and the toast. `idBase` is
 * Captivo ID's base URL for the platform consoles switcher in the sidebar's
 * lockup (null: a plain header).
 */
export function PlatformShell({ user, host, domain, tenants, alerts: initialAlerts, healthTone, idBase, children }: { user: { name: string; email: string }; host: string; idBase: string | null; domain: string | null; tenants: TenantLite[]; alerts: number; healthTone: "ok" | "warn" | "bad"; children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [toastMsg, setToastMsg] = useState<{ text: string; tone: "ok" | "warn" | "bad"; n: number } | null>(null);
  const [live, setLive] = useState<LiveData | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The drawer and the dialog are named in the query string. On the same page
  // the URL is changed through the History API, which the App Router follows
  // (useSearchParams updates) without asking the server to render the page again.
  const setParam = useCallback((mut: (p: URLSearchParams) => void, path?: string) => {
    const p = new URLSearchParams(window.location.search);
    mut(p);
    const qs = p.toString();
    const url = `${path ?? window.location.pathname}${qs ? `?${qs}` : ""}`;
    if (path && path !== window.location.pathname) router.push(url, { scroll: false });
    else window.history.replaceState(null, "", url);
  }, [router]);

  const toast = useCallback((text: string, tone: "ok" | "warn" | "bad" = "ok") => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToastMsg((t) => ({ text, tone, n: (t?.n ?? 0) + 1 }));
    toastTimer.current = setTimeout(() => setToastMsg(null), tone === "bad" ? 5000 : 2400);
  }, []);

  // One poll for the whole console, only while the tab is visible.
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      const r = await pfFetch<LiveData>("/api/platform/live");
      if (!stop && r.ok) setLive(r.body);
    };
    void tick();
    const id = setInterval(tick, LIVE_POLL_MS);
    const onVis = () => { if (document.visibilityState === "visible") void tick(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { stop = true; clearInterval(id); document.removeEventListener("visibilitychange", onVis); };
  }, []);

  const ctx: PlatformCtx = useMemo(() => ({
    tenants,
    alerts: live?.alerts ?? initialAlerts,
    live,
    openTenant: (idOrSlug: string) => {
      const t = tenants.find((x) => x.id === idOrSlug || x.slug === idOrSlug);
      setParam((p) => { p.set("drawer", t?.slug ?? idOrSlug); p.delete("new"); });
    },
    openNewTenant: () => setParam((p) => { p.set("new", "1"); p.delete("drawer"); }),
    toast,
    refresh: () => router.refresh(),
  }), [tenants, initialAlerts, live, setParam, toast, router]);


  return (
    <PlatformContext.Provider value={ctx}>
      <div className="shell pc-shell">
        <Suspense fallback={null}><PlatformSidebar user={user} host={host} healthTone={healthTone} idBase={idBase} /></Suspense>
        <div className="shell-main">
          <PlatformTopbar />
          <PlatformPills idBase={idBase} />
          <main className="content pc-content" id="main">{children}</main>
          <ConsoleFooter />
        </div>
        {/* useSearchParams lives below a Suspense boundary, as the App Router asks. */}
        <Suspense fallback={null}><Overlays domain={domain} pathname={pathname} setParam={setParam} toast={toast} /></Suspense>
        <div aria-live="polite" role="status" className="pc-sr-live">
          {toastMsg ? <div key={toastMsg.n} className={`pc-toast ${toastMsg.tone}`}><i aria-hidden="true" />{toastMsg.text}</div> : null}
        </div>
      </div>
    </PlatformContext.Provider>
  );
}

function Overlays({ domain, pathname, setParam, toast }: { domain: string | null; pathname: string; setParam: (mut: (p: URLSearchParams) => void, path?: string) => void; toast: (text: string, tone?: "ok" | "warn" | "bad") => void }) {
  const router = useRouter();
  const params = useSearchParams();
  const drawerSlug = params.get("drawer");
  const dialogOpen = params.get("new") === "1";
  return (
    <>
        {drawerSlug ? <TenantDrawer key={drawerSlug} idOrSlug={drawerSlug} onClose={() => setParam((p) => p.delete("drawer"))} /> : null}
        {dialogOpen ? (
          <NewTenantDialog
            domain={domain}
            onClose={() => setParam((p) => p.delete("new"))}
            onCreated={(slug, emailed) => {
              router.refresh();
              setParam((p) => { p.delete("new"); p.set("drawer", slug); }, pathname === "/platform/tenants" ? undefined : "/platform/tenants");
              toast(emailed ? "Tenant created · invite sent" : "Tenant created");
            }}
          />
        ) : null}
    </>
  );
}
