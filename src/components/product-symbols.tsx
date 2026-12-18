import { useId } from "react";

/**
 * The Captivo product symbols: the family orbit with the product's own dot, in
 * the brand gradient. Drawn from the brand files `captivo-*-symbol-gradient.svg`
 * (Portal repository, public/brand). The switcher overlay builds the same marks
 * as a string -- see lib/products/switch-transition.ts -- from these paths.
 */
export type SymbolProduct = "PORTAL" | "ACCESS" | "ID" | "TRUST" | "ORBIT";

export const SYMBOL_ARC = "M77.98 67.49 A33 33 0 1 1 77.98 32.51";

/** The dot of each mark, as SVG children with the gradient id left as `{g}`. */
export const SYMBOL_DOTS: Record<SymbolProduct, string> = {
  ORBIT: '<circle cx="83" cy="50" r="8.4" fill="url(#{g})"/>',
  PORTAL:
    '<circle cx="83" cy="50" r="8.4" fill="none" stroke="url(#{g})" stroke-width="2.4"/>' +
    '<circle cx="83" cy="50" r="3.4" fill="url(#{g})"/>',
  ACCESS:
    '<path fill-rule="evenodd" clip-rule="evenodd" d="M83 41.6 a8.4 8.4 0 1 1 0 16.8 a8.4 8.4 0 0 1 0 -16.8 Z M83 44.8 a3.1 3.1 0 0 0 -1.25 5.94 l -0.85 4.06 h 4.2 l -0.85 -4.06 A3.1 3.1 0 0 0 83 44.8 Z" fill="url(#{g})"/>',
  ID:
    '<path fill-rule="evenodd" clip-rule="evenodd" d="M83 41.6 a8.4 8.4 0 1 1 0 16.8 a8.4 8.4 0 0 1 0 -16.8 Z M83 44.6 a2.6 2.6 0 1 1 0 5.2 a2.6 2.6 0 0 1 0 -5.2 Z M78.4 55.4 a4.6 4.6 0 0 1 9.2 0 Z" fill="url(#{g})"/>',
  // From the Trust repository's captivo-trust-symbol-gradient.svg (TrustMark).
  TRUST:
    '<path fill-rule="evenodd" clip-rule="evenodd" d="M83 41.6 a8.4 8.4 0 1 1 0 16.8 a8.4 8.4 0 0 1 0 -16.8 Z M77.54 50.74 L81.88 55.08 L88.48 47.11 L86.63 45.58 L81.72 51.52 L79.24 49.04 Z" fill="url(#{g})"/>',
};

/** The whole mark as SVG markup, for code that builds DOM without React. */
export function productSymbolSvg(product: SymbolProduct, size: number, gradientId: string): string {
  const g = gradientId;
  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 100 100" fill="none" aria-hidden="true" focusable="false">` +
    `<defs><linearGradient id="${g}" x1="16" y1="12" x2="84" y2="88" gradientUnits="userSpaceOnUse">` +
    '<stop offset="0" stop-color="#16C7F0"/><stop offset="0.52" stop-color="#2E84F5"/><stop offset="1" stop-color="#7A5AF5"/>' +
    "</linearGradient></defs>" +
    `<path d="${SYMBOL_ARC}" stroke="url(#${g})" stroke-width="7.5" stroke-linecap="round"/>` +
    SYMBOL_DOTS[product].replaceAll("{g}", g) +
    "</svg>"
  );
}

/**
 * A product symbol. Each instance has its own gradient id: two marks sharing one
 * id lose their colour when the first one sits in a hidden subtree.
 */
export function ProductSymbol({ product, size = 20, className }: { product: SymbolProduct; size?: number; className?: string }) {
  const id = `cxsym${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <span
      className={className ? `cx-sym ${className}` : "cx-sym"}
      style={{ width: size, height: size }}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: productSymbolSvg(product, size, id) }}
    />
  );
}
