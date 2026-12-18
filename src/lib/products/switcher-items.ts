import type { ProductMenuItem } from "./product-menu";
import type { SwitchProduct } from "./switch-transition";

/** One muted line under each product in the switcher. */
export const PRODUCT_LINES: Record<SwitchProduct, string> = {
  PORTAL: "Guest Wi-Fi and network access",
  ACCESS: "Vendor and privileged access",
  ID: "Account, sign-in and identity",
  TRUST: "Certificates and keys",
};

export interface SwitcherItem {
  product: SwitchProduct;
  state: "current" | "open" | "setup";
  href: string;
}

/**
 * The switcher's rows, in the fixed order Portal, Access, Trust, Captivo ID.
 * Access is always here and always `current`. Portal is listed only when the
 * product menu has it (entitled), and goes through `/go`, which records a
 * Portal switch before leaving. Trust is listed only when the product menu has
 * it (a live TRUST entitlement); it is always `open` and links straight to its
 * SSO door, since `/go` only knows Portal. Captivo ID is listed wherever there
 * is a centre to go to (null on self-hosted).
 */
export function switcherItems(products: ProductMenuItem[], accountUrl: string | null): SwitcherItem[] {
  const items: SwitcherItem[] = [];
  const portal = products.filter((p) => p.state !== "current").find((p) => p.product === "PORTAL");
  if (portal) items.push({ product: "PORTAL", state: portal.state === "setup" ? "setup" : "open", href: "/go" });
  items.push({ product: "ACCESS", state: "current", href: "" });
  const trust = products.find((p) => p.product === "TRUST" && p.state !== "current");
  if (trust?.href) items.push({ product: "TRUST", state: "open", href: trust.href });
  if (accountUrl) items.push({ product: "ID", state: "open", href: accountUrl });
  return items;
}
