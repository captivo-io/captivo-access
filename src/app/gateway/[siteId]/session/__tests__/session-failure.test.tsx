// @vitest-environment jsdom
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// guacamole-common-js with a fake tunnel/client/mouse but its real Keyboard:
// the real one is what listens on the whole document and cancels the keys.
const h = vi.hoisted(() => ({ tunnels: [] as any[], clients: [] as any[], mice: [] as any[], showCursor: [] as unknown[] }));
vi.mock("guacamole-common-js", async (importOriginal) => {
  const real: any = await importOriginal();
  const G = real.default ?? real;
  class WebSocketTunnel { onerror: any = null; oninstruction: any = null; constructor(public url: string) { h.tunnels.push(this); } }
  class Client {
    onerror: any = null; onstatechange: any = null; onfile: any = null; onfilesystem: any = null; onclipboard: any = null;
    sendKeyEvent = vi.fn(); sendMouseState = vi.fn(); sendSize = vi.fn(); connect = vi.fn(); disconnect = vi.fn();
    private el = document.createElement("div");
    private display = { getElement: () => this.el, getWidth: () => 0, getHeight: () => 0, scale: () => {}, onresize: null, showCursor: (v: unknown) => h.showCursor.push(v) };
    constructor(public tunnel: any) { h.clients.push(this); }
    getDisplay() { return this.display; }
  }
  class Mouse { onmousedown: any = null; onmouseup: any = null; onmousemove: any = null; constructor(public el: Element) { h.mice.push(this); } }
  return { default: { WebSocketTunnel, Client, Mouse, Keyboard: G.Keyboard } };
});
vi.mock("../clipboard", () => ({
  createClipboardBridge: () => ({ pushLocal: () => "pushed", getRemoteText: () => "", syncFromBrowser: () => {} }),
}));

import { GatewaySession } from "../session-client";

const display = () => document.querySelector<HTMLElement>("[data-testid=gw-display]")!;
const enter = () => {
  const e = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true } as KeyboardEventInit);
  document.body.dispatchEvent(e);
  document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true } as KeyboardEventInit));
  return e;
};

describe("a gateway session that fails", () => {
  let root: Root;
  beforeEach(async () => {
    h.tunnels.length = 0; h.clients.length = 0; h.mice.length = 0; h.showCursor.length = 0;
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200, ok: true, json: async () => ({ watching: false, controlHeld: false }) })));
    document.body.innerHTML = "<div id=root></div>";
    root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<GatewaySession siteId="site-1" siteName="Test server" recorded={false} clipboardMode="both" />));
    await act(async () => { await vi.dynamicImportSettled(); });
    // Under a loaded machine the session's async start can take longer than
    // one tick; wait until it has wired the client and the mouse, not a fixed tick.
    await vi.waitFor(() => { expect(h.clients).toHaveLength(1); expect(h.mice).toHaveLength(1); }, { timeout: 10_000, interval: 10 });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("while live, the display owns the pointer and keyboard", () => {
    expect(h.clients).toHaveLength(1);
    expect(display().style.cursor).toBe("none");
    expect(display().style.pointerEvents).toBe("auto");
    expect(h.mice[0].onmousedown).toBeTypeOf("function");
    expect(enter().defaultPrevented).toBe(true);
    expect(h.clients[0].sendKeyEvent).toHaveBeenCalledWith(1, 0xff0d);
  });

  it("after the failure, the dialog gets pointer, focus and keys; the display lets go", async () => {
    const client = h.clients[0];
    await act(async () => { h.tunnels[0].onerror({ code: 0x0203, message: "Upstream error." }); });

    const dialog = document.querySelector<HTMLElement>("[role=alertdialog]")!;
    expect(dialog.textContent).toContain("The computer could not be reached");
    expect(dialog.classList.contains("ss-ended")).toBe(true);
    // The system pointer is no longer hidden anywhere on the page.
    for (let el: HTMLElement | null = dialog; el; el = el.parentElement) expect(el.style.cursor).not.toBe("none");
    expect(display().style.cursor).toBe("default");
    expect(display().style.pointerEvents).toBe("none");
    expect(display().getAttribute("aria-hidden")).toBe("true");
    // The remote's drawn pointer is hidden and the mouse no longer goes to it.
    expect(h.showCursor).toContain(false);
    expect(h.mice[0].onmousedown).toBeNull();
    expect(h.mice[0].onmousemove).toBeNull();
    // The primary action has focus, and the keyboard is the page's again.
    expect((document.activeElement as HTMLElement).textContent).toBe("Try again");
    client.sendKeyEvent.mockClear();
    expect(enter().defaultPrevented).toBe(false);
    expect(client.sendKeyEvent).not.toHaveBeenCalled();
  });

  it("the clipboard chord does nothing once the session failed", async () => {
    await act(async () => { h.tunnels[0].onerror({ code: 0x0203, message: "Upstream error." }); });
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".clip-overlay")).toBeNull();
    expect((document.activeElement as HTMLElement).textContent).toBe("Try again");
  });
});
