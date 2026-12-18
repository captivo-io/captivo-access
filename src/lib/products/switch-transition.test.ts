// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OVERLAY_ID,
  SLOW_AFTER_MS,
  shouldShowSwitchOverlay,
  showSwitchOverlay,
  switchOverlayText,
  switchProductOnClick,
} from "./switch-transition";

const plain = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, defaultPrevented: false };

describe("shouldShowSwitchOverlay", () => {
  it("takes over a plain primary click", () => {
    expect(shouldShowSwitchOverlay(plain)).toBe(true);
  });

  it.each([
    ["Ctrl", { ctrlKey: true }],
    ["Cmd", { metaKey: true }],
    ["Shift", { shiftKey: true }],
    ["Alt", { altKey: true }],
    ["middle button", { button: 1 }],
    ["an already handled click", { defaultPrevented: true }],
  ])("leaves %s to the browser", (_, over) => {
    expect(shouldShowSwitchOverlay({ ...plain, ...over })).toBe(false);
  });
});

describe("switchOverlayText", () => {
  it("names the destination", () => {
    expect(switchOverlayText("PORTAL").title).toBe("Opening Captivo Portal…");
    expect(switchOverlayText("ID").title).toBe("Opening Captivo ID…");
    expect(switchOverlayText("TRUST").title).toBe("Opening Captivo Trust…");
    expect(switchOverlayText("ACCESS").wait).toBe("Just a moment…");
  });
});

function fakeWindow() {
  const assign = vi.fn();
  const win = { document, location: { assign } } as unknown as Window;
  return { win, assign };
}

const click = (over: Partial<typeof plain> = {}) => {
  const e = { ...plain, ...over, preventDefault: vi.fn() };
  return e;
};

describe("the overlay in the page", () => {
  afterEach(() => {
    document.getElementById(OVERLAY_ID)?.remove();
    vi.useRealTimers();
  });

  it("a plain click shows the overlay and navigates in the same tab", () => {
    const { win, assign } = fakeWindow();
    const e = click();
    expect(switchProductOnClick(e, { product: "PORTAL", href: "/go" }, win)).toBe(true);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(assign).toHaveBeenCalledWith("/go");
    const overlay = document.getElementById(OVERLAY_ID)!;
    expect(overlay).not.toBeNull();
    const card = overlay.querySelector(".cx-switch-card")!;
    expect(card.getAttribute("role")).toBe("status");
    expect(card.getAttribute("aria-live")).toBe("polite");
    expect(document.activeElement).toBe(card);
    expect(card.textContent).toContain("Opening Captivo Portal…");
  });

  it("a modified click shows nothing and leaves the link to the browser", () => {
    const { win, assign } = fakeWindow();
    const e = click({ metaKey: true });
    expect(switchProductOnClick(e, { product: "ID", href: "https://id.example/account" }, win)).toBe(false);
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(document.getElementById(OVERLAY_ID)).toBeNull();
  });

  it("if the overlay cannot be built the link still works as a plain link", () => {
    const assign = vi.fn();
    const broken = { document: null, location: { assign } } as unknown as Window;
    const e = click();
    expect(switchProductOnClick(e, { product: "PORTAL", href: "/go" }, broken)).toBe(false);
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("is removed when Back restores the page from the back/forward cache", () => {
    showSwitchOverlay(document, { product: "PORTAL", href: "/go" });
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(document.getElementById(OVERLAY_ID)).not.toBeNull();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(document.getElementById(OVERLAY_ID)).toBeNull();
  });

  it("is removed by Escape", () => {
    showSwitchOverlay(document, { product: "ID", href: "/x" });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.getElementById(OVERLAY_ID)).toBeNull();
  });

  it("marks reduced motion with a class", () => {
    expect(showSwitchOverlay(document, { product: "ID", href: "/x", reducedMotion: true }).className).toBe("cx-switch reduced");
    expect(showSwitchOverlay(document, { product: "ID", href: "/x", reducedMotion: false }).className).toBe("cx-switch");
  });

  it("shows only one overlay on a double click", () => {
    showSwitchOverlay(document, { product: "ID", href: "/x" });
    showSwitchOverlay(document, { product: "ID", href: "/x" });
    expect(document.querySelectorAll(`#${OVERLAY_ID}`)).toHaveLength(1);
  });

  it("offers a retry to the same address when the page is still here after 8s", () => {
    vi.useFakeTimers();
    const overlay = showSwitchOverlay(document, { product: "PORTAL", href: "https://app.example/sso/start" });
    vi.advanceTimersByTime(SLOW_AFTER_MS);
    const sub = overlay.querySelector(".cx-switch-sub")!;
    expect(sub.textContent).toContain("Still loading… If it takes long, try again.");
    expect(sub.querySelector("a")?.getAttribute("href")).toBe("https://app.example/sso/start");
  });
});
