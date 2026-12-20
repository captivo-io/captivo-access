// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SessionFailed, SessionEnded } from "../notices";
import { sessionFailure } from "@/lib/gateway/connect-error";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
const button = (name: string) => Array.from(document.querySelectorAll<HTMLElement>("button, a")).find((b) => b.textContent === name)!;
const key = (target: Element, k: string, shiftKey = false) => {
  const e = new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
};

describe("the dialogs over a stopped session", () => {
  let root: Root;
  beforeEach(() => {
    document.body.innerHTML = "<div id=root></div>";
    root = createRoot(document.getElementById("root")!);
  });
  afterEach(() => act(() => root.unmount()));

  const upstream = sessionFailure({ code: 0x0203, message: "Upstream error." });

  it("the failure dialog is a modal with the retry focused and both actions usable", async () => {
    const onRetry = vi.fn();
    await act(async () => root.render(<SessionFailed failure={upstream} onRetry={onRetry} />));
    const d = dialog()!;
    expect(d.getAttribute("aria-modal")).toBe("true");
    expect(d.getAttribute("aria-label")).toBe("The computer could not be reached");
    expect(d.textContent).toContain("Details: Upstream error.");
    // Above every other session layer, and it takes the pointer.
    expect(d.classList.contains("ss-ended")).toBe(true);
    expect(document.activeElement).toBe(button("Try again"));
    await act(async () => { button("Try again").click(); });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(button("Back to My access").getAttribute("href")).toBe("/access");
  });

  it("Tab and Shift+Tab stay on its actions; Esc returns to the primary one", async () => {
    await act(async () => root.render(<SessionFailed failure={upstream} onRetry={() => {}} />));
    const retry = button("Try again"), back = button("Back to My access");
    expect(key(retry, "Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(back);
    key(back, "Tab");
    expect(document.activeElement).toBe(retry);
    key(retry, "Tab", true);
    expect(document.activeElement).toBe(back);
    key(back, "Escape");
    expect(document.activeElement).toBe(retry);
    // Enter is left to the browser, which presses the focused button.
    expect(key(retry, "Enter").defaultPrevented).toBe(false);
  });

  it("focuses the way out when the session was ended", async () => {
    await act(async () => root.render(<SessionEnded message="Your access to this resource was removed." />));
    expect(dialog()?.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(button("Back to My access"));
  });

  it("renders nothing while the session is fine", async () => {
    await act(async () => root.render(<><SessionFailed failure={null} /><SessionEnded message={null} /></>));
    expect(dialog()).toBeNull();
  });
});
