import Link from "next/link";
import { AuthShell } from "@/components/auth-shell";
import { ACCESS_DOCS_URL } from "@/lib/docs-url";

export const metadata = { title: "Page not found · Captivo Access" };

/**
 * Every unknown address outside the console shell (the console's own pages
 * have (app)/not-found.tsx and platform/not-found.tsx): the sign-in screens'
 * frame (dot grid, lockup, card, theme toggle) instead of the bare framework
 * page, one way on ("/" is the console when signed in, sign-in otherwise) and
 * the documentation.
 */
export default function NotFound() {
  return (
    <AuthShell>
      <h1>Page not found</h1>
      <p>There is nothing at this address. Check the link, or go back to the start.</p>
      <div className="console-status-actions">
        <Link className="btn primary" href="/">Go to Captivo Access</Link>
        <a className="btn ghost" href={ACCESS_DOCS_URL} target="_blank" rel="noopener noreferrer">Documentation</a>
      </div>
    </AuthShell>
  );
}
