import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";

const read = (...p: string[]) => readFileSync(path.join(__dirname, ...p), "utf-8");
const NAV = read("sidebar.tsx");
const LAYOUT = read("..", "layout.tsx");

describe("the switcher is wired into the console", () => {
  it("the layout fetches the menu and hands it to the nav", () => {
    expect(LAYOUT).toMatch(/getProductMenu\(\)/);
    expect(LAYOUT).toMatch(/products=\{/);
  });

  it("the layout calls it INSIDE the tenant scope, not in the wrapper", () => {
    // The one mistake here looks like success. getProductMenu() ends up reading
    // currentTenantId(), which only resolves the real tenant inside the scope
    // that the exported wrapper opens around AppLayoutImpl. Move the call up
    // into that wrapper and currentTenantId() returns "default": the wrong
    // tenant is queried, with no error, no type failure and no crash.
    //
    // Asserting the call merely APPEARS in the file cannot see that move, so
    // this reads the implementation's body and asserts it is in there.
    // Both anchors are literal text in another file. If either is renamed,
    // indexOf answers -1, slice(start, -1) hands back nearly the whole file,
    // and this guard passes while guarding nothing -- which is the same class
    // of silent pass it was written to close. So assert they were found first:
    // a rename then fails here loudly and gets a new anchor.
    const start = LAYOUT.indexOf("async function AppLayoutImpl");
    const end = LAYOUT.indexOf("export default async function AppLayout");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const body = LAYOUT.slice(start, end);
    expect(body).toContain("getProductMenu()");
  });

  it("the nav builds its rows from the shared item list, so an empty menu adds no Portal row", () => {
    // Self-hosted, no organisation, a silent centre and a single-product
    // organisation all arrive as an empty list; switcherItems() then lists
    // Access (and Captivo ID where there is a centre) only.
    expect(NAV).toMatch(/switcherItems\(products, accountUrl\)\.map/);
  });

  it("the nav reuses the existing menu machinery rather than a second one", () => {
    // A second dropdown would bring its own outside-click handling and could
    // sit open at the same time as the account menu.
    expect(NAV).toMatch(/menu === "products"/);
  });

  it("a product that needs setup is labelled, not just styled", () => {
    expect(NAV).toMatch(/Needs setup/);
  });
});

describe("the switcher sits in one place and stays in the tab", () => {
  const SHELL = ["app-header.tsx", "shell.tsx", "sidebar.tsx"].map((f) => read(f)).join("\n");
  const PLATFORM = ["sidebar.tsx", "topbar.tsx", "platform-shell.tsx"].map((f) => read("..", "..", "(platform)", "_shell", f)).join("\n");

  it("appears exactly once, in the sidebar header", () => {
    expect(SHELL.match(/sb-pop-products/g)).toHaveLength(1);
    expect(SHELL.match(/className="sb-product"/g)).toHaveLength(1);
    expect(read("app-header.tsx")).not.toMatch(/switchProductOnClick|Switch product|\/go"/);
    // The platform shell's lockup is the operators' consoles switcher
    // (consoles-switcher.tsx), styled like this one but never this one: no
    // tenant product menu, no tenant product links.
    const PLATFORM_ALL = PLATFORM + "\n" + read("..", "..", "(platform)", "_shell", "consoles-switcher.tsx");
    expect(PLATFORM_ALL).not.toMatch(/sb-pop-products|Switch product|switcherItems|getProductMenu|PRODUCT_LINES/);
    expect(PLATFORM_ALL).toContain(">Platform consoles<");
  });

  it("the header is a menu button and the popover is headed Switch product", () => {
    expect(NAV).toMatch(/className="sb-product"\s+aria-haspopup="menu"\s+aria-expanded=/);
    expect(NAV).toContain(">Switch product<");
  });

  it("no product link opens a new tab or carries an external-link icon", () => {
    expect(NAV).not.toContain('target="_blank"');
    expect(NAV).not.toMatch(/name="ext"/);
    expect(read("..", "settings", "preferences", "preferences-view.tsx")).not.toContain('target="_blank"');
  });

  it("every product link goes through the transition", () => {
    expect(NAV.match(/switchProductOnClick\(e, /g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("the keyboard opens it onto the first item and Escape returns to the header", () => {
    expect(NAV).toMatch(/e\.key !== "Enter" && e\.key !== " "/);
    expect(NAV).toMatch(/productBtnRef\.current\?\.focus\(\)/);
    expect(NAV).toMatch(/"ArrowDown", "ArrowUp", "Home", "End"/);
  });
});
