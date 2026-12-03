"use client";

import { useEffect } from "react";

/**
 * Asks the console, once per tab, to move a sign-in cookie from the
 * deployment's shared domain to this workspace's own (lib/auth/cookie-sync.ts).
 * The cookie is HttpOnly, so only the server can tell whether there is one to
 * move; on self-hosted the call answers at once and does nothing.
 */
export function SessionCookieSync() {
  useEffect(() => {
    try {
      if (sessionStorage.getItem("ca_cookie_sync")) return;
      sessionStorage.setItem("ca_cookie_sync", "1");
    } catch {
      // No storage (a private window, blocked site data): sync on every load.
    }
    void fetch("/api/auth/session/sync", { method: "POST", credentials: "same-origin" }).catch(() => {});
  }, []);
  return null;
}
