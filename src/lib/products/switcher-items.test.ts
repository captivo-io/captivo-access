import { describe, expect, it } from "vitest";
import { switcherItems } from "./switcher-items";
import type { ProductMenuItem } from "./product-menu";

const ID = "https://id.captivo.io/account";
const portal = (state: "open" | "setup"): ProductMenuItem => ({ product: "PORTAL", state, href: "https://app.captivo.io/sso/start" });
const trust: ProductMenuItem = { product: "TRUST", state: "open", href: "https://trust.captivo.io/api/auth/oidc/start" };
const access: ProductMenuItem = { product: "ACCESS", state: "current", href: "" };

describe("switcherItems", () => {
  it("lists Portal, Access, Captivo ID in that order, Access current", () => {
    const items = switcherItems([access, portal("open")], ID);
    expect(items.map((i) => i.product)).toEqual(["PORTAL", "ACCESS", "ID"]);
    expect(items.map((i) => i.state)).toEqual(["open", "current", "open"]);
  });

  it("keeps the order whatever order the menu arrives in", () => {
    expect(switcherItems([portal("open"), access], ID).map((i) => i.product)).toEqual(["PORTAL", "ACCESS", "ID"]);
  });

  it("Portal goes through /go, which records the switch; ID goes to the account page", () => {
    const [p, , id] = switcherItems([access, portal("open")], ID);
    expect(p.href).toBe("/go");
    expect(id.href).toBe(ID);
  });

  it("an entitled Portal that is not set up says Needs setup", () => {
    expect(switcherItems([access, portal("setup")], ID)[0]).toMatchObject({ product: "PORTAL", state: "setup", href: "/go" });
  });

  it("a Portal the organisation cannot have is not listed", () => {
    expect(switcherItems([], ID).map((i) => i.product)).toEqual(["ACCESS", "ID"]);
  });

  it("with no centre (self-hosted) only Access is listed", () => {
    expect(switcherItems([], null)).toEqual([{ product: "ACCESS", state: "current", href: "" }]);
  });

  it("lists Trust between Access and Captivo ID when the menu has it", () => {
    const items = switcherItems([trust, access, portal("open")], ID);
    expect(items.map((i) => i.product)).toEqual(["PORTAL", "ACCESS", "TRUST", "ID"]);
    expect(items.map((i) => i.state)).toEqual(["open", "current", "open", "open"]);
  });

  it("links Trust straight to its SSO door, not through /go", () => {
    // /go only records a Portal switch.
    const t = switcherItems([access, trust], ID).find((i) => i.product === "TRUST");
    expect(t).toEqual({ product: "TRUST", state: "open", href: "https://trust.captivo.io/api/auth/oidc/start" });
  });

  it("does not list Trust when the menu lacks it", () => {
    expect(switcherItems([access, portal("open")], ID).map((i) => i.product)).toEqual(["PORTAL", "ACCESS", "ID"]);
  });

  it("lists Trust even when there is no account page to link", () => {
    expect(switcherItems([access, trust], null).map((i) => i.product)).toEqual(["ACCESS", "TRUST"]);
  });
});
