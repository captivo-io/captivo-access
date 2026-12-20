import { readPlatformOidc } from "@/lib/auth/oidc-source";
import type { SwitchProduct } from "./switch-transition";

/**
 * The platform consoles switcher: the "Captivo Platform" lockup at the top of
 * the operator console's sidebar, a jump between the four products' platform
 * panels for Captivo's own operators.
 *
 * Every other product's entry goes through Captivo ID's operator-only redirect
 * `${issuer}/platform/go/<product>`. Captivo ID owns the real addresses and
 * checks that the person is an operator, so Access never writes another
 * product's host here. Access's own entry is the current page and stays local.
 */

export type PlatformProduct = "id" | "portal" | "access" | "trust";

export interface PlatformConsoleItem {
  product: PlatformProduct;
  symbol: SwitchProduct;
  title: string;
  label: string;
  href: string;
  current: boolean;
}

/**
 * Fixed order, the same in every product's switcher (and the same as the
 * tenant product switcher): Portal, Access, Trust, ID. The switcher never
 * reorders itself.
 */
const ENTRIES: { product: PlatformProduct; symbol: SwitchProduct; title: string; label: string }[] = [
  { product: "portal", symbol: "PORTAL", title: "Captivo Portal", label: "Admin console" },
  { product: "access", symbol: "ACCESS", title: "Captivo Access", label: "Platform console" },
  { product: "trust", symbol: "TRUST", title: "Captivo Trust", label: "Platform console" },
  { product: "id", symbol: "ID", title: "Captivo ID", label: "Operator console" },
];

/** This console's own entry links here, not through Captivo ID. */
export const ACCESS_PLATFORM_HOME = "/platform";

/**
 * Captivo ID's base URL for the switcher, or null when this installation does
 * not sign in with Captivo ID (self-hosted, or not configured). The same
 * environment that drives Captivo ID sign-in (readPlatformOidc), so the
 * switcher appears exactly where the operator signed in through Captivo ID.
 * Server-side only: it reads the environment.
 */
export function platformConsolesBase(env: Record<string, string | undefined>): string | null {
  const issuer = readPlatformOidc(env)?.issuer.trim().replace(/\/+$/, "");
  return issuer || null;
}

/** The switcher's entries for a Captivo ID base URL; empty without one (no switcher). Pure. */
export function platformConsoleItems(idBase: string | null | undefined): PlatformConsoleItem[] {
  const base = idBase?.trim().replace(/\/+$/, "");
  if (!base) return [];
  return ENTRIES.map((e) => {
    const current = e.product === "access";
    return { ...e, current, href: current ? ACCESS_PLATFORM_HOME : `${base}/platform/go/${e.product}` };
  });
}

/**
 * Captivo's support desk for a product: Captivo ID's new support request form
 * with the product already chosen, or null where this installation does not sign in
 * with Captivo ID (self-hosted, or not configured). The same base as the
 * platform consoles switcher, so the link appears exactly where the person
 * already has a Captivo account to open the request with. Callers fall back
 * to the support e-mail address when this is null. Server-side only.
 */
export function supportUrl(env: Record<string, string | undefined>, product: SwitchProduct = "ACCESS"): string | null {
  const base = platformConsolesBase(env);
  return base ? `${base}/account/support/new?product=${encodeURIComponent(product)}` : null;
}
