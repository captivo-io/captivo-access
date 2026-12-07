// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { SignOutButton } from "../sign-out-button";
import { BfcacheReload } from "../bfcache-reload";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const replace = vi.fn();
const reload = vi.fn();

async function mount(node: React.ReactNode) {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(node));
}
async function submit() {
  await act(async () => {
    (document.querySelector("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  document.body.innerHTML = "<div id=root></div>";
  replace.mockReset();
  reload.mockReset();
  vi.stubGlobal("location", { ...window.location, replace, reload });
});
afterEach(() => vi.unstubAllGlobals());

describe("sign-out button", () => {
  it("is a form posting to /api/auth/logout, so it works without JavaScript", async () => {
    await mount(<SignOutButton>Sign out</SignOutButton>);
    const form = document.querySelector("form")!;
    expect(form.getAttribute("method")).toBe("post");
    expect(form.getAttribute("action")).toBe("/api/auth/logout");
    expect(form.querySelector('button[type="submit"]')).not.toBeNull();
  });

  it("lets the browser submit the form itself: no fetch, no location.replace", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await mount(<SignOutButton>Sign out</SignOutButton>);
    const ev = new Event("submit", { bubbles: true, cancelable: true });
    await act(async () => { document.querySelector("form")!.dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("a second click while the first is on its way is not sent", async () => {
    await mount(<SignOutButton>Sign out</SignOutButton>);
    await submit();
    const again = new Event("submit", { bubbles: true, cancelable: true });
    await act(async () => { document.querySelector("form")!.dispatchEvent(again); });
    expect(again.defaultPrevented).toBe(true);
  });
});

describe("back/forward cache", () => {
  it("a page restored from it is reloaded, so a signed-out console is not shown again", async () => {
    await mount(<BfcacheReload />);
    const ev = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(ev, "persisted", { value: false });
    window.dispatchEvent(ev);
    expect(reload).not.toHaveBeenCalled();
    const restored = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(restored, "persisted", { value: true });
    window.dispatchEvent(restored);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
