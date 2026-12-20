"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ActivityRow } from "@/lib/platform/activity-filter";
import { DISPLAY_LOCALE, formatDisplay } from "@/lib/time/display";

/** A tenant as the shell knows it: enough for the sidebar, the jump box and links. */
export interface TenantLite {
  id: string; slug: string; name: string; plan: string; status: string; deleted: boolean;
  connectors: number; connectorsOnline: number; offline: number; lastActivity: string | null;
}

export interface LiveData { at: string; heartbeatAt: string | null; opsAt: string | null; alerts: number; admin: ActivityRow[]; access: ActivityRow[] }

export interface PlatformCtx {
  tenants: TenantLite[];
  alerts: number;
  live: LiveData | null;
  openTenant: (idOrSlug: string) => void;
  openNewTenant: () => void;
  toast: (text: string, tone?: "ok" | "warn" | "bad") => void;
  /** Re-read the server data (sidebar, tables) after a change. */
  refresh: () => void;
}

export const PlatformContext = createContext<PlatformCtx | null>(null);
export function usePlatform(): PlatformCtx {
  const c = useContext(PlatformContext);
  if (!c) throw new Error("usePlatform outside the platform shell");
  return c;
}

/** JSON in, JSON out, same origin; never throws. `body` is {} when the answer is not JSON. */
export async function pfFetch<T = Record<string, unknown>>(url: string, init?: { method?: string; body?: unknown }): Promise<{ ok: boolean; status: number; body: T & { error?: string } }> {
  try {
    const res = await fetch(url, {
      method: init?.method ?? "GET",
      credentials: "same-origin",
      headers: init?.body !== undefined ? { "content-type": "application/json", accept: "application/json" } : { accept: "application/json" },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
    });
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    return { ok: res.ok, status: res.status, body };
  } catch {
    return { ok: false, status: 0, body: { error: "network" } as T & { error?: string } };
  }
}

/** A readable sentence for an error code an API route answered with. */
export function errorText(code: string | undefined, status: number): string {
  switch (code) {
    case "network": return "The platform did not answer. Check your connection and try again.";
    case "cross_site": return "Refused: the request did not come from this console.";
    case "confirm_required": return "This needs confirming first.";
    case "confirm_mismatch": return "Type the tenant slug exactly to confirm.";
    case "rate_limited": return "Too many requests. Wait a moment and try again.";
    case "tenant_deleted": return "That tenant is deleted.";
    case "already_used": return "That invite has just been accepted.";
    case "last_admin": return "You can't remove the last operator.";
    case "cannot_remove_self": return "You can't remove yourself.";
    case "email_registered": return "That e-mail already has a platform account.";
    case "invite_open": return "That e-mail already has an open invite. Use “Copy new link” on it.";
    case "invalid_email": return "Enter a valid e-mail address.";
    case "not_found": return "Not found. It may have been removed meanwhile.";
    default: return `Something went wrong (${code ?? status}). Try again.`;
  }
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** Counts up from 0 over 900 ms (ease-out cubic); the final value at once with reduced motion. */
export function CountUp({ value, decimals = 0 }: { value: number; decimals?: number }) {
  const [shown, setShown] = useState(value);
  const from = useRef(true);
  useLayoutEffect(() => {
    if (prefersReducedMotion() || !from.current || value === 0) { setShown(value); return; }
    from.current = false;
    let raf = 0;
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 900);
      setShown(value * (1 - Math.pow(1 - k, 3)));
      if (k < 1) raf = requestAnimationFrame(step);
    };
    setShown(0);
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{shown.toFixed(decimals)}</>;
}

/** "2s ago" … "4m ago" … "16h ago", re-rendered every second while under a minute old. */
export function agoText(iso: string | null, now: number): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
export function Ago({ iso, tick = 1000 }: { iso: string | null; tick?: number }) {
  const now = useNow(tick);
  return <time dateTime={iso ?? undefined} suppressHydrationWarning>{agoText(iso, now)}</time>;
}

/** Time of day in the operator's zone, "16:05". */
export function clock(iso: string, tz: string | null): string {
  return formatDisplay(iso, "time", tz);
}
/** "4 Dec · 16:05" (day first, as lib/time/display.ts prints it). */
export function dayClock(iso: string, tz: string | null): string {
  const day = new Date(iso).toLocaleDateString(DISPLAY_LOCALE, { day: "numeric", month: "short", ...(tz ? { timeZone: tz } : {}) });
  return `${day} · ${clock(iso, tz)}`;
}
/** A calendar day in the operator's zone, "4 Dec 2026". */
export function displayDate(iso: string, tz: string | null): string {
  return formatDisplay(iso, "date", tz);
}

/**
 * Focus trap and focus return for a panel that is not the console's Modal (the
 * tenant drawer). Esc calls onClose. When a Modal (confirmation) is open on top
 * of it, that one owns the keyboard.
 */
export function useFocusTrap(ref: React.RefObject<HTMLElement | null>, active: boolean, onClose: () => void) {
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });
  useEffect(() => {
    if (!active) return;
    const prev = document.activeElement as HTMLElement | null;
    const SEL = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const t = setTimeout(() => (ref.current?.querySelector<HTMLElement>("[data-autofocus]") ?? ref.current)?.focus(), 0);
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".modal-overlay")) return;
      if (e.key === "Escape") { e.preventDefault(); close.current(); return; }
      if (e.key !== "Tab" || !ref.current) return;
      const items = Array.from(ref.current.querySelectorAll<HTMLElement>(SEL)).filter((el) => el.offsetParent !== null);
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      const a = document.activeElement;
      if (e.shiftKey && (a === first || !ref.current.contains(a))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (a === last || !ref.current.contains(a))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      clearTimeout(t);
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      if (prev && document.contains(prev)) prev.focus();
    };
  }, [active, ref]);
}
