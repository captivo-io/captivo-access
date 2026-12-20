"use client";

import { BrandLockup } from "@/components/brand";
import { ConsoleFooter } from "@/components/console-footer";
import { ACCESS_DOCS_URL } from "@/lib/docs-url";
import { geist, geistMono, grotesk } from "./fonts";
import "./globals.css";

/**
 * The last resort: an exception the route groups' own error pages could not
 * catch (the root layout, or a page outside the console shells such as
 * sign-in). It replaces the root layout, so it brings its own <html>, the
 * stylesheet and the sign-in screens' frame. The error itself is never shown
 * (Next.js keeps it in the server log; the browser only gets its digest).
 */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable} ${grotesk.variable}`}>
      <head>
        <title>Something went wrong · Captivo Access</title>
      </head>
      <body>
        <div className="authx">
          <BrandLockup size={30} className="authx-lockup" />
          <div className="authx-card">
            <div className="authx-body">
              <h1>Something went wrong</h1>
              <p>Captivo Access could not load this page; try again, and if it keeps happening, tell your administrator.</p>
              <div className="console-status-actions">
                <button type="button" className="btn primary" onClick={() => reset()}>Try again</button>
                {/* A full page load on purpose: the root layout itself may be what failed. */}
                {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                <a className="btn" href="/">Go to Captivo Access</a>
                <a className="btn ghost" href={ACCESS_DOCS_URL} target="_blank" rel="noopener noreferrer">Documentation</a>
              </div>
            </div>
          </div>
          <ConsoleFooter className="authx-foot" />
        </div>
      </body>
    </html>
  );
}
