import Link from "next/link";
import { AuthShell } from "@/components/auth-shell";

export const metadata = { title: "Page not found · Captivo Access" };

/**
 * Every unknown address outside the console shell (the console's own pages
 * have (app)/not-found.tsx): the sign-in screens' frame (dot grid, lockup,
 * card, theme toggle) instead of the bare framework page, and one way on.
 */
export default function NotFound() {
  return (
    <AuthShell>
      <h1>Page not found</h1>
      <p>There is nothing at this address. Check the link, or go back to the start.</p>
      <Link className="btn primary" href="/">Go to Captivo Access</Link>
    </AuthShell>
  );
}
