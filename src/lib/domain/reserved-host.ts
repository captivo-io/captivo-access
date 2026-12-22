import { bareHost } from "@/lib/auth/session-cookie";
import { multiTenantEnabled } from "@/lib/tenant/enabled";
import { consoleDomain } from "@/lib/tenant/console-domain";
import { isViewerName, viewerHostEnabled } from "@/lib/http/viewer-host";
import { accessDomain } from "@/lib/domain/custom-domain";

/**
 * Whether a resource may not have this public address. The console's own
 * address is nobody's app. On Cloud, everything under the installation's
 * domains is handed out by the server (siteHostSuffix), so a "domain of my
 * own" can't be one of those. Self-hosted, the operator owns these domains and
 * may type such a name in full.
 *
 * The isolated browser's own host (lib/http/viewer-host.ts) is reserved whether
 * or not it is used. A resource that has had the name since before (`current`)
 * keeps it until the setting is turned on.
 */
export function reservedHost(host: string, customDomain: boolean, current?: string | null): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  const manager = managerHost();
  if (h === manager) return true;
  if (isViewerName(h) && (viewerHostEnabled() || h !== current?.toLowerCase())) return true;
  if (!customDomain || !multiTenantEnabled()) return false;
  return [consoleDomain(), accessDomain(process.env.MANAGER_PUBLIC_URL, process.env.ACCESS_DOMAIN), manager].some((raw) => {
    const d = raw?.trim().toLowerCase().replace(/^\*?\./, "");
    return !!d && (h === d || h.endsWith(`.${d}`));
  });
}

function managerHost(): string | null {
  try {
    return bareHost(new URL(process.env.MANAGER_PUBLIC_URL?.trim() ?? "").host);
  } catch {
    return null;
  }
}
