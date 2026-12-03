"use client";

import { useEffect } from "react";

/**
 * A page restored from the back/forward cache is the page as it was, data and
 * all, without asking the server. After a sign-out, Back would show the console
 * again to whoever uses the browser next. Reloading a restored page makes the
 * server decide: signed out, it answers with the sign-in page.
 */
export function BfcacheReload() {
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  return null;
}
