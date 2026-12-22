import { bareHost } from "@/lib/auth/session-cookie";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { consoleDomain, slugFromHost } from "@/lib/tenant/console-domain";

/**
 * The one origin (scheme, host, port) the console answering this request is
 * served on, built from the server's configuration. Passkey ceremonies, writes
 * and session WebSockets are accepted from this origin and no other: app hosts
 * share the console's parent domain, so "same site" is not enough.
 *
 * Self-hosted: MANAGER_PUBLIC_URL, whatever host the request names.
 * Cloud: `<slug>.<CONSOLE_DOMAIN>`, the workspace the request is for, with
 * MANAGER_PUBLIC_URL's scheme and port; MANAGER_PUBLIC_URL itself on its own host.
 * Null when the host is not a console: nothing may be accepted for it.
 *
 * Without MANAGER_PUBLIC_URL (development; every shipped deployment requires
 * it) it is the address the request came in on. Edge-safe and pure.
 */
export function consoleOrigin(h: { get(name: string): string | null }): string | null {
  const configured = configuredUrl();
  const host = (h.get("x-forwarded-host") ?? h.get("host") ?? "").split(",")[0].trim().toLowerCase();
  if (multiTenantEnabled()) {
    const cd = consoleDomain();
    const slug = slugFromHost(host, cd);
    if (slug && cd) {
      return `${configured?.protocol ?? "https:"}//${slug}.${cd.toLowerCase()}${configured?.port ? `:${configured.port}` : ""}`;
    }
    return configured && bareHost(configured.host) === bareHost(host) ? configured.origin : null;
  }
  if (configured) return configured.origin;
  if (!host) return null;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host);
  const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim() || (local ? "http" : "https");
  return `${proto}://${host}`;
}

function configuredUrl(): URL | null {
  const raw = process.env.MANAGER_PUBLIC_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}
