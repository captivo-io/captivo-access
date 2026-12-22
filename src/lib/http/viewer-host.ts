import { accessDomain } from "@/lib/domain/custom-domain";
import { flagOn } from "@/lib/env-flag";
import { consoleOrigin } from "@/lib/http/console-origin";
import { consoleDomain, slugFromHost } from "@/lib/tenant/console-domain";
import { multiTenantEnabled } from "@/lib/tenant/enabled";

/**
 * The isolated browser's page can have a host name of its own, apart from the
 * console: `view.<ACCESS_DOMAIN>` self-hosted, `view.<workspace host>` on
 * Cloud. The page comes from the customer's network, so there it runs in
 * another origin than the console and without the console's sign-in
 * (dataplane/viewerhost.go serves it).
 *
 * Off unless ISOLATED_VIEWER_HOST is on: a host behind a reverse proxy of its
 * own has to route the name first. The name itself is reserved either way
 * (lib/domain/reserved-host.ts). Edge-safe and pure: middleware reads it.
 */
const LABEL = "view.";

export function viewerHostEnabled(): boolean {
  // Without the console's configured address there is nobody to name as the page's framer.
  return flagOn(process.env.ISOLATED_VIEWER_HOST, false) && !!process.env.MANAGER_PUBLIC_URL?.trim();
}

/** The console host a viewer name belongs to, whether or not the setting is on; null for any other name. */
function consoleHostOf(host: string): string | null {
  const h = host.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!h.startsWith(LABEL)) return null;
  const rest = h.slice(LABEL.length);
  if (multiTenantEnabled()) return slugFromHost(rest, consoleDomain()) ? rest : null;
  return rest === accessDomain(process.env.MANAGER_PUBLIC_URL, process.env.ACCESS_DOMAIN) ? rest : null;
}

export function isViewerName(host: string): boolean {
  return consoleHostOf(host) !== null;
}

/** The origin of the console whose viewer host this is; null for any other host, and with the setting off. */
export function consoleOfViewer(host: string): string | null {
  const rest = viewerHostEnabled() ? consoleHostOf(host) : null;
  return rest && consoleOrigin(new Headers({ host: rest }));
}

/** The viewer host's origin for the console answering this request; null when it has none. */
export function viewerOrigin(h: { get(name: string): string | null }): string | null {
  const origin = viewerHostEnabled() ? consoleOrigin(h) : null;
  if (!origin) return null;
  const url = new URL(origin);
  const domain = multiTenantEnabled()
    ? slugFromHost(url.hostname, consoleDomain()) && url.hostname
    : accessDomain(process.env.MANAGER_PUBLIC_URL, process.env.ACCESS_DOMAIN);
  if (!domain) return null;
  return `${url.protocol}//${LABEL}${domain}${url.port ? `:${url.port}` : ""}`;
}

/** Whether the isolated browser's page is not to be served on this host: it has its own. */
export function viewerElsewhere(host: string): boolean {
  if (!viewerHostEnabled()) return false;
  const h = new Headers({ host });
  // Cloud: the platform console has no viewer host, so it keeps the page.
  return !!viewerOrigin(h) || !consoleOrigin(h);
}
