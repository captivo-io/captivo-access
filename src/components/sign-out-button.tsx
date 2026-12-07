"use client";

import { useState } from "react";

/**
 * The console's sign-out: a plain form that POSTs to /api/auth/logout. The
 * answer is a 303 to the next stop (Captivo ID's or the workspace provider's
 * sign-out, or /login), and the browser follows it itself; a failure is the
 * route's own "Sign-out failed" page, so it is never hidden behind a jump to
 * /login that would look like a sign-out.
 *
 * NOT fetch + location.replace, which is what 2.92 to 2.98 did. In real use
 * that second step did not always happen: the POST succeeded, the console
 * session ended, and the page then sat still (its own polling meeting the
 * ended session) without ever going on to Captivo ID, so Captivo ID, Captivo
 * Portal and captivo.io stayed signed in. A native navigation has no second
 * step to lose. Script only stops a second click while the first is on its way.
 */
export function SignOutButton({ className, role, children, title }: { className?: string; role?: string; children: React.ReactNode; title?: string }) {
  const [busy, setBusy] = useState(false);

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    if (busy) {
      e.preventDefault();
      return;
    }
    setBusy(true);
  }

  return (
    <form method="post" action="/api/auth/logout" onSubmit={onSubmit} className="sign-out-form">
      <button type="submit" className={className} role={role} aria-disabled={busy || undefined} title={title} aria-label={title}>
        {children}
      </button>
    </form>
  );
}
