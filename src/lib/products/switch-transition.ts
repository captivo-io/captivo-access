import { productSymbolSvg, type SymbolProduct } from "@/components/product-symbols";

/**
 * The product-switch transition, the same in Captivo Portal, Access and ID.
 *
 * Moving to another product is a full page load on another host and takes a
 * moment. A click that leaves the product shows a centred card at once
 * ("Opening Captivo Portal…") and then navigates in the SAME tab.
 *
 * It never blocks navigation: a modified click (Ctrl/Cmd/Shift/Alt, middle
 * button) keeps the browser's own behaviour with no overlay, and if building
 * the overlay fails the click is left alone, so the link works as a plain link.
 */

export type SwitchProduct = Exclude<SymbolProduct, "ORBIT">;

export const PRODUCT_TITLES: Record<SwitchProduct, string> = {
  PORTAL: "Captivo Portal",
  ACCESS: "Captivo Access",
  ID: "Captivo ID",
  TRUST: "Captivo Trust",
};

/** After this long on the same page, the card offers a retry. */
export const SLOW_AFTER_MS = 8000;

export const OVERLAY_ID = "cx-switch-overlay";

/** The parts of a click event the decision reads. */
export interface ClickLike {
  button: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}

/**
 * Whether a click on a product link is ours to take over. Only a plain primary
 * click is; everything else (new tab, new window, download) stays the browser's.
 */
export function shouldShowSwitchOverlay(e: ClickLike): boolean {
  if (e.defaultPrevented) return false;
  if (e.button !== 0) return false;
  return !(e.ctrlKey || e.metaKey || e.shiftKey || e.altKey);
}

/** The overlay's texts, kept apart so they can be checked without a DOM. */
export function switchOverlayText(product: SwitchProduct) {
  return {
    title: `Opening ${PRODUCT_TITLES[product]}…`,
    wait: "Just a moment…",
    slow: "Still loading… If it takes long, try again.",
    retry: "Try again",
  };
}

function prefersReducedMotion(win: Window): boolean {
  try {
    return win.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  } catch {
    return false;
  }
}

/**
 * Builds the overlay and puts it on the page. Returns the overlay element.
 * Any earlier overlay is replaced, so a double click shows one card.
 */
export function showSwitchOverlay(
  doc: Document,
  opts: { product: SwitchProduct; href: string; reducedMotion?: boolean },
): HTMLElement {
  const win = doc.defaultView as Window;
  const reduced = opts.reducedMotion ?? prefersReducedMotion(win);
  const text = switchOverlayText(opts.product);
  removeSwitchOverlay(doc);

  const overlay = doc.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.className = reduced ? "cx-switch reduced" : "cx-switch";

  const card = doc.createElement("div");
  card.className = "cx-switch-card";
  card.setAttribute("role", "status");
  card.setAttribute("aria-live", "polite");
  card.tabIndex = -1;

  const mark = doc.createElement("div");
  mark.className = "cx-switch-mark";
  mark.setAttribute("aria-hidden", "true");
  const ring = doc.createElement("span");
  ring.className = "cx-switch-ring";
  const dot = doc.createElement("span");
  dot.className = "cx-switch-dot";
  ring.appendChild(dot);
  const sym = doc.createElement("span");
  sym.className = "cx-switch-sym";
  sym.innerHTML = productSymbolSvg(opts.product, 26, "cx-switch-g");
  mark.append(ring, sym);

  const title = doc.createElement("p");
  title.className = "cx-switch-title";
  title.textContent = text.title;

  const sub = doc.createElement("p");
  sub.className = "cx-switch-sub";
  sub.textContent = text.wait;

  card.append(mark, title, sub);
  overlay.appendChild(card);
  doc.body.appendChild(overlay);

  // Still here after a while: say so, and offer the same address again.
  const slow = win.setTimeout(() => {
    if (!overlay.isConnected) return;
    sub.textContent = `${text.slow} `;
    const retry = doc.createElement("a");
    retry.href = opts.href;
    retry.textContent = text.retry;
    sub.appendChild(retry);
  }, SLOW_AFTER_MS);

  // Back from the next product restores this page from the back/forward cache
  // with the overlay still on it. Escape stops a load in most browsers.
  const onShow = (e: PageTransitionEvent) => { if (e.persisted) cleanup(); };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") cleanup(); };
  function cleanup() {
    win.clearTimeout(slow);
    win.removeEventListener("pageshow", onShow);
    doc.removeEventListener("keydown", onKey);
    overlay.remove();
  }
  win.addEventListener("pageshow", onShow);
  doc.addEventListener("keydown", onKey);

  // Screen readers announce the card once it has focus.
  card.focus();
  return overlay;
}

export function removeSwitchOverlay(doc: Document) {
  doc.getElementById(OVERLAY_ID)?.remove();
}

/**
 * The click handler for every link that leaves the product. On a plain click it
 * shows the overlay and navigates in this tab; otherwise it does nothing and
 * the browser follows the link as usual.
 */
export function switchProductOnClick(
  e: ClickLike & { preventDefault(): void },
  opts: { product: SwitchProduct; href: string },
  win: Window = window,
): boolean {
  if (!shouldShowSwitchOverlay(e)) return false;
  try {
    showSwitchOverlay(win.document, opts);
  } catch {
    return false;
  }
  e.preventDefault();
  win.location.assign(opts.href);
  return true;
}
