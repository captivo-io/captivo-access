// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IsolatedSession } from "../isolated-client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tick = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

describe("an isolated browser session that was ended", () => {
  let root: Root;
  let ended: string | undefined;
  beforeEach(() => {
    ended = undefined;
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200, ok: true, json: async () => ({ watching: false, controlHeld: false, ended }) })));
    document.body.innerHTML = "<div id=root></div>";
    root = createRoot(document.getElementById("root")!);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("makes the remote browser inert and gives the dialog the focus", async () => {
    await act(async () => root.render(<IsolatedSession siteId="site-1" siteName="Wiki" recorded={false} fileTransferMode="deny" />));
    const frame = document.querySelector("iframe")!;
    // The embedded client reports it connected.
    const exitPointerLock = vi.fn();
    const inner = document.implementation.createHTMLDocument("kasm");
    inner.documentElement.classList.add("noVNC_connected");
    Object.defineProperty(inner, "pointerLockElement", { value: inner.body });
    Object.defineProperty(inner, "exitPointerLock", { value: exitPointerLock });
    Object.defineProperty(frame, "contentDocument", { value: inner, configurable: true });
    await tick(300);
    expect(frame.hasAttribute("inert")).toBe(false);
    expect(frame.style.pointerEvents).toBe("");

    ended = "revoked";
    await tick(2100);
    const dialog = document.querySelector<HTMLElement>("[role=alertdialog]")!;
    expect(dialog.textContent).toContain("Your access to this resource was withdrawn.");
    expect(frame.hasAttribute("inert")).toBe(true);
    expect(frame.style.pointerEvents).toBe("none");
    expect(frame.tabIndex).toBe(-1);
    // A pointer the remote browser had locked is released.
    expect(exitPointerLock).toHaveBeenCalled();
    expect((document.activeElement as HTMLElement).textContent).toBe("Back to My access");
  });
});
