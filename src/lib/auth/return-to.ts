import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { consoleDomain } from "@/lib/tenant/console-domain";

/**
 * Open-redirect guard for the post-login `returnTo` destination.
 *
 * Allowed:
 * - a relative path starting with a single `/` (not the protocol-relative
 *   `//host/...` form, which browsers treat as an absolute URL);
 * - when `COOKIE_DOMAIN` is set, an absolute `https://` URL whose host is
 *   the bare cookie domain or a subdomain of it (so the proxy can bounce
 *   an unauthenticated request on any `*.access.<domain>` site back to the
 *   manager and land back on the originating site);
 * - on Cloud (MULTI_TENANT), an absolute `https://` URL under CONSOLE_DOMAIN:
 *   a workspace's app hosts are `<app>.<slug>.<CONSOLE_DOMAIN>`, and the data
 *   plane sends a signed-out visitor there to that workspace's console
 *   `/login` with the app's address. Every such host is one of ours.
 *
 * Everything else falls back to `"/"`.
 */
export function safeReturnTo(raw: string | null | undefined): string {
  if (!raw) return "/";
  // Relative path. Parsed the way a browser does: it reads "\" as "/" and drops
  // tabs and newlines, so "/\host" and "/<tab>/host" leave the site like "//host".
  if (raw.startsWith("/")) {
    try {
      return new URL(raw, "https://same-site.invalid").origin === "https://same-site.invalid" ? raw : "/";
    } catch {
      return "/";
    }
  }

  if (multiTenantEnabled()) {
    const cd = consoleDomain()?.toLowerCase().replace(/^\./, "");
    try {
      const u = new URL(raw);
      if (cd && u.protocol === "https:" && !u.port && u.hostname.endsWith(`.${cd}`)) return u.toString();
    } catch {
      /* fall through */
    }
  }

  const domain = process.env.COOKIE_DOMAIN?.trim();
  if (domain) {
    try {
      const u = new URL(raw);
      const suffix = domain.startsWith(".") ? domain : "." + domain;
      if (
        u.protocol === "https:" &&
        (u.host === domain.replace(/^\./, "") || u.host.endsWith(suffix))
      ) {
        return u.toString();
      }
    } catch {
      /* fall through */
    }
  }

  return "/";
}
