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

  it("goes where the server says: Captivo ID's sign-out or /login", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, redirect: "https://id.example/session/end?x=1" }) }));
    vi.stubGlobal("fetch", fetchMock);
    await mount(<SignOutButton>Sign out</SignOutButton>);
    await submit();
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toEqual({ accept: "application/json" });
    expect(replace).toHaveBeenCalledWith("https://id.example/session/end?x=1");
  });

  it("says so when the sign-out failed, instead of jumping to /login", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ error: "signout_failed" }) })));
    await mount(<SignOutButton>Sign out</SignOutButton>);
    await submit();
    expect(replace).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Sign-out failed");
    expect((document.querySelector("button") as HTMLButtonElement).disabled).toBe(false);
  });

  it("a network error is a failure too", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    await mount(<SignOutButton>Sign out</SignOutButton>);
    await submit();
    expect(replace).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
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
