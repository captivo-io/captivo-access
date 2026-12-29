import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { geist, geistMono, grotesk } from "./fonts";
import { THEME_SCRIPT } from "@/components/theme-boot";
import { BfcacheReload } from "@/components/bfcache-reload";
import { SessionCookieSync } from "@/components/session-cookie-sync";
import "./globals.css";
import "./styles/people.css";
import "./styles/directory.css";
import "./styles/sso-email.css";
import "./styles/log-forwarding.css";
import "./styles/connector-groups.css";
import "./styles/rotation.css";
import "./styles/updates.css";
import "./styles/policy.css";
import "./styles/resources.css";
import "./styles/profiles.css";
import "./styles/notifications.css";
import "./styles/ticketing.css";
import "./styles/connector-detail.css";
import "./styles/account.css";
import "./styles/onboarding.css";
import "./styles/workspace-close.css";
import "./styles/history.css";
import "./styles/product-switch.css";

const baseMetadata: Metadata = {
  title: { default: "Captivo Access", template: "%s · Captivo Access" },
  description: "Open-source, self-hosted Zero Trust secure vendor access.",
  applicationName: "Captivo Access",
  // Added to an iPhone's or iPad's home screen it opens without Safari's bars.
  appleWebApp: { capable: true, title: "Access", statusBarStyle: "default" },
};

// The manifest is for phones: with it a computer's browser would offer to
// install the console as an app.
export async function generateMetadata(): Promise<Metadata> {
  const phone = /Android|iPhone|iPod/.test((await headers()).get("user-agent") ?? "");
  return phone ? { ...baseMetadata, manifest: "/manifest.webmanifest" } : baseMetadata;
}

export const viewport: Viewport = {
  // The light theme's background: light is the default whatever the OS prefers.
  themeColor: "#f3f4f7",
};

/**
 * The nonce of this response's Content-Security-Policy (set by middleware.ts on
 * the request), for the one inline script of our own: the theme boot. Reading
 * the request headers makes every page render per request, which the nonce
 * needs anyway (a prerendered page would carry no nonce and its scripts would
 * be blocked).
 */
async function cspNonce(): Promise<string | undefined> {
  const csp = (await headers()).get("content-security-policy") ?? "";
  return /'nonce-([^']+)'/.exec(csp)?.[1];
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const nonce = await cspNonce();
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable} ${grotesk.variable}`} suppressHydrationWarning>
      <head>
        <script nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        {children}
        <BfcacheReload />
        <SessionCookieSync />
      </body>
    </html>
  );
}
