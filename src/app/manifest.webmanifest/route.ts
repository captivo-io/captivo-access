// Opened from a phone's home screen, the console runs without the browser's
// bars. A route and not app/manifest.ts: Next.js links that one on every page,
// and a computer's browser would then offer to install the console. The root
// layout links this one for phones only.
export const dynamic = "force-static";

export function GET(): Response {
  return Response.json({
    name: "Captivo Access",
    short_name: "Access",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#f3f4f7",
    theme_color: "#f3f4f7",
    icons: [
      { src: "/app-icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/app-icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/app-icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  }, { headers: { "content-type": "application/manifest+json" } });
}
