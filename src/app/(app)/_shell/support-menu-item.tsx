"use client";
import { switchProductOnClick } from "@/lib/products/switch-transition";
import { NavIcon } from "./nav-icons";

/**
 * "Support" in the account menu: Captivo ID's support desk with Access
 * preselected, in the same tab like the Captivo account entry beside it.
 * Renders nothing without a URL (self-hosted, or Captivo ID not configured),
 * so there is never a dead link in the menu.
 */
export function SupportMenuItem({ href }: { href: string | null }) {
  if (!href) return null;
  return (
    <a
      href={href}
      className="sb-pop-item"
      role="menuitem"
      onClick={(e) => switchProductOnClick(e, { product: "ID", href })}
    >
      <NavIcon name="help" size={16} /> Support
    </a>
  );
}
