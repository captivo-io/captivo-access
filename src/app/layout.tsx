import type { Metadata, Viewport } from "next";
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

export const metadata: Metadata = {
  title: { default: "Captivo Access", template: "%s · Captivo Access" },
  description: "Open-source, self-hosted Zero Trust secure vendor access.",
  applicationName: "Captivo Access",
};

export const viewport: Viewport = {
  // The light theme's background: light is the default whatever the OS prefers.
  themeColor: "#f3f4f7",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable} ${grotesk.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        {children}
        <BfcacheReload />
        <SessionCookieSync />
      </body>
    </html>
  );
}
