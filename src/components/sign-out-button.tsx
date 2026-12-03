"use client";

import { useState } from "react";

/**
 * The console's sign-out: a form that POSTs to /api/auth/logout, so it works
 * without JavaScript (the answer is a 303 to the next stop: Captivo ID's or the
 * workspace provider's sign-out, or /login). With JavaScript the same call is
 * made with fetch, so a failure is shown rather than hidden behind a jump to
 * /login that would look like a sign-out.
 */
export function SignOutButton({ className, role, children, title }: { className?: string; role?: string; children: React.ReactNode; title?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/logout", { method: "POST", headers: { accept: "application/json" }, credentials: "same-origin" });
      const body = (await res.json().catch(() => null)) as { redirect?: string } | null;
      if (!res.ok || !body?.redirect) throw new Error(String(res.status));
      // replace: Back must not return to the console page signed out from.
      window.location.replace(body.redirect);
    } catch {
      setError("Sign-out failed. You are still signed in. Try again.");
      setBusy(false);
    }
  }

  return (
    <form method="post" action="/api/auth/logout" onSubmit={onSubmit} className="sign-out-form">
      <button type="submit" className={className} role={role} disabled={busy} title={title} aria-label={title}>
        {children}
      </button>
      {error && <span className="sign-out-error" role="alert">{error}</span>}
    </form>
  );
}
