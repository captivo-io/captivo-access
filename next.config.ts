import type { NextConfig } from "next";

// Baseline security headers applied to every response. The
// Content-Security-Policy is not here: it carries a per-request script nonce,
// so middleware.ts sets it on every page (lib/security/csp.ts), including the
// live viewer's frame-ancestors 'self'.
const securityHeaders = [
  // HSTS: the console is always served over TLS in production. Two years,
  // includeSubDomains; no preload (opt-in separately if ever desired).
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  // Clickjacking: the console is never meant to be framed.
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Powerful features the console never uses.
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: true,
  // No "X-Powered-By: Next.js": it only tells a scanner what to try.
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // The live viewer opens inside the console's Sessions page, so it may be
      // framed by this origin and no other. Listed after the baseline so its
      // X-Frame-Options replaces DENY for these paths only (its CSP
      // frame-ancestors 'self' comes from middleware.ts).
      {
        source: "/live/:path*",
        headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }],
      },
    ];
  },
};

export default nextConfig;
