// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownHostViewer, sameHostViewer, viewerAddress, type ViewerKey } from "./viewer";

const ORIGIN = "https://view.access.example.com";
const KEY_A: ViewerKey = { key: "a", code: "KeyA", keyCode: 65, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); document.body.innerHTML = ""; });

function frame() {
  const el = document.createElement("iframe");
  document.body.append(el);
  return el;
}
const hear = (data: unknown, origin: string, source: MessageEventSource | null) => window.dispatchEvent(new MessageEvent("message", { data, origin, source }));

describe("the isolated browser's page on its own host", () => {
  it("is taken as connected only on that page's word", () => {
    const el = frame();
    const done = vi.fn();
    const v = ownHostViewer(ORIGIN);
    v.attach(el);
    const stop = v.onConnected(done);
    hear({ captivo: "connected" }, "https://wiki.access.example.com", el.contentWindow);
    hear({ captivo: "connected" }, ORIGIN, window);
    hear({ captivo: "connected" }, ORIGIN, null);
    hear({ captivo: "other" }, ORIGIN, el.contentWindow);
    hear(null, ORIGIN, el.contentWindow);
    expect(done).not.toHaveBeenCalled();
    hear({ captivo: "connected" }, ORIGIN, el.contentWindow);
    hear({ captivo: "connected" }, ORIGIN, el.contentWindow);
    expect(done).toHaveBeenCalledTimes(1);
    stop();
  });
  it("gets messages addressed to that origin and no other", () => {
    const el = frame();
    const post = vi.spyOn(el.contentWindow!, "postMessage").mockImplementation(() => undefined);
    const v = ownHostViewer(ORIGIN);
    v.attach(el);
    v.focus();
    v.key(true, KEY_A);
    v.release();
    expect(post.mock.calls).toEqual([[{ captivo: "focus" }, ORIGIN], [{ captivo: "key", down: true, init: KEY_A }, ORIGIN], [{ captivo: "release" }, ORIGIN]]);
  });
});

describe("the page on the console's host", () => {
  it("is connected once KasmVNC says so, and takes keys on its keyboard input", () => {
    vi.useFakeTimers();
    const el = frame();
    const doc = el.contentDocument!;
    doc.body.innerHTML = '<textarea id="clip"></textarea><input id="noVNC_keyboardinput">';
    const v = sameHostViewer();
    v.attach(el);
    const done = vi.fn();
    v.onConnected(done);
    vi.advanceTimersByTime(1000);
    expect(done).not.toHaveBeenCalled();
    doc.documentElement.classList.add("noVNC_connected");
    vi.advanceTimersByTime(1000);
    expect(done).toHaveBeenCalledTimes(1);
    const keys: string[] = [];
    for (const t of ["keydown", "keyup"]) doc.addEventListener(t, (e) => keys.push(`${t} ${(e as KeyboardEvent).code} ${(e.target as HTMLElement).id}`));
    v.key(true, KEY_A);
    v.key(false, KEY_A);
    expect(keys).toEqual(["keydown KeyA noVNC_keyboardinput", "keyup KeyA noVNC_keyboardinput"]);
  });
});

describe("viewerAddress", () => {
  it("asks for a new address and adds the page's settings; null when there is none", async () => {
    const call = vi.fn(async () => new Response(JSON.stringify({ url: `${ORIGIN}/open?ticket=t` })));
    vi.stubGlobal("fetch", call);
    expect(await viewerAddress({ site: "s1" }, "w=1&h=2")).toBe(`${ORIGIN}/open?ticket=t&w=1&h=2`);
    expect(call).toHaveBeenCalledWith("/api/isolated/viewer", expect.objectContaining({ method: "POST", body: '{"site":"s1"}' }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    expect(await viewerAddress({ session: "x" }, "")).toBeNull();
  });
});
