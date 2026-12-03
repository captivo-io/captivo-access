import type { ProductMenuItem } from "./product-menu";
import type { SwitchProduct } from "./switch-transition";

/** One muted line under each product in the switcher. */
export const PRODUCT_LINES: Record<SwitchProduct, string> = {
  PORTAL: "Guest Wi-Fi and network access",
  ACCESS: "Vendor and privileged access",
  ID: "Account, sign-in and identity",
};

export interface SwitcherItem {
  product: SwitchProduct;
  state: "current" | "open" | "setup";
  href: string;
}

/**
 * The switcher's rows, in the fixed order Portal, Access, Captivo ID -- the same
 * in all three products. Access is always here and always `current`. Portal is
 * listed only when the product menu has it (entitled), and goes through `/go`,
 * which records the switch before leaving. Captivo ID is listed wherever there
 * is a centre to go to (null on self-hosted).
 */
export function switcherItems(products: ProductMenuItem[], accountUrl: string | null): SwitcherItem[] {
  const items: SwitcherItem[] = [];
  const portal = products.filter((p) => p.state !== "current").find((p) => p.product === "PORTAL");
  if (portal) items.push({ product: "PORTAL", state: portal.state === "setup" ? "setup" : "open", href: "/go" });
  items.push({ product: "ACCESS", state: "current", href: "" });
  if (accountUrl) items.push({ product: "ID", state: "open", href: accountUrl });
  return items;
}
