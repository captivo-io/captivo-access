"use client";
import { useSyncExternalStore } from "react";
import { SERVER_THEME } from "./theme-boot";

export type ThemePref = "light" | "dark" | "system";

// Pure: the concrete theme to apply given the preference and the OS setting.
export function resolveTheme(pref: ThemePref, systemPrefersDark: boolean): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  return systemPrefersDark ? "dark" : "light";
}

/**
 * The theme is the Captivo family's `captivo-theme` cookie, on `.captivo.io`
 * where the host is under it: Portal, Captivo ID and this console then show
 * the same choice. Without a choice, or with "system", the console follows the
 * device.
 */
export const THEME_COOKIE = "captivo-theme";

export function themeCookieDomain(hostname: string): string | null {
  return hostname === "captivo.io" || hostname.endsWith(".captivo.io") ? ".captivo.io" : null;
}

// The attribute on <html> is the one truth: the before-paint script writes it, also when the device changes.
function subscribe(onChange: () => void) {
  const watch = new MutationObserver(onChange);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-theme-choice"] });
  return () => watch.disconnect();
}
// Pure: the theme a data-theme value stands for.
export function themeOf(value: string | undefined): "light" | "dark" {
  return value === "light" || value === "dark" ? value : SERVER_THEME;
}
function getSnapshot(): "light" | "dark" {
  return themeOf(document.documentElement.dataset.theme);
}
function getServerSnapshot(): "light" | "dark" {
  return SERVER_THEME;
}

// Pure: what somebody picked; "system" when nobody picked anything.
export function choiceOf(cookie: string, old: string | null): ThemePref {
  const picked = /(?:^|; )captivo-theme=(light|dark|system)/.exec(cookie)?.[1] ?? old;
  return picked === "light" || picked === "dark" ? picked : "system";
}
function getChoice(): ThemePref {
  let old: string | null = null;
  try {
    old = localStorage.getItem("ca-theme");
  } catch {
    /* storage blocked */
  }
  return choiceOf(document.cookie, old);
}

export function setTheme(t: ThemePref) {
  const domain = themeCookieDomain(location.hostname);
  document.cookie =
    `${THEME_COOKIE}=${t}; path=/; max-age=31536000; samesite=lax` +
    (domain ? `; domain=${domain}` : "") +
    (location.protocol === "https:" ? "; secure" : "");
  try {
    localStorage.removeItem("ca-theme"); // the old per-host setting, now the cookie
  } catch {
    /* storage blocked: the cookie is enough */
  }
  const root = document.documentElement;
  root.dataset.theme = resolveTheme(t, window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.themeChoice = t;
}

/** The theme in use, following every change made through setTheme. */
export function useTheme(): "light" | "dark" {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/** What was picked: light, dark, or system for whoever follows the device. */
export function useThemeChoice(): ThemePref {
  return useSyncExternalStore(subscribe, getChoice, () => "system");
}

/** One button: the icon shows the theme it switches to. */
export function ThemeSwitcher() {
  const theme = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      className="icon-btn theme-toggle"
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      onClick={() => setTheme(next)}
    >
      {next === "light" ? <SunIcon /> : <MoonIcon />}
    </button>
  );
}

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M4.5 12h-2M21.5 12h-2M5.6 5.6L4.2 4.2M19.8 19.8l-1.4-1.4M18.4 5.6l1.4-1.4M4.2 19.8l1.4-1.4" />
    </svg>
  );
}
function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  );
}
