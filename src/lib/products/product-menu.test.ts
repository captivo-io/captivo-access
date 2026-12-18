import { describe, it, expect } from "vitest";
import { productMenu, ACCESS_SSO_ENTRY, PORTAL_SSO_ENTRY, TRUST_ORIGIN, TRUST_SSO_ENTRY } from "./product-menu";
import type { CenterEntitlements } from "@/lib/auth/captivo-id-client";

const NOW = new Date("2026-09-22T12:00:00Z");
const HREFS = { portal: "https://app.captivo.io", accessSetup: "https://platform.cloud.captivo.io" };

// A bridge address must never equal the fallback it is meant to beat. When the
// two match, "the bridge's address wins" and "the fallback is used" produce the
// same menu, and every assertion about that rule passes either way -- which is
// exactly how this suite once stayed green with the rule deleted.
const BRIDGED_PORTAL = "https://portal.example.test";
const ACME = "https://acme.cloud.captivo.io";

const ent = (product: string, expiresAt: string | null = null) => ({
  product, plan: "free", limits: null, expiresAt,
});
const link = (product: string, consoleOrigin: string | null = null) => ({
  product, tenantId: "t_" + product, consoleOrigin,
});
const data = (entitlements: CenterEntitlements["entitlements"], links: CenterEntitlements["links"] = []) =>
  ({ entitlements, links }) as CenterEntitlements;

describe("productMenu", () => {
  it("marks the product you are on as current and gives it no address", () => {
    const menu = productMenu(data([ent("PORTAL"), ent("ACCESS")]), "ACCESS", HREFS, NOW);
    expect(menu[1]).toEqual({ product: "ACCESS", state: "current", href: "" });
  });

  it("sends an already set up product to its own console", () => {
    // Access console hosts are per tenant; Portal's one host serves every
    // tenant, so only the bridge can say where the other product lives.
    const menu = productMenu(
      data([ent("PORTAL"), ent("ACCESS")], [link("PORTAL", BRIDGED_PORTAL)]),
      "ACCESS", HREFS, NOW,
    );
    expect(menu[0]).toEqual({ product: "PORTAL", state: "open", href: BRIDGED_PORTAL + PORTAL_SSO_ENTRY });
    expect(menu[0].href).not.toBe(HREFS.portal);
  });

  it("offers setup for an entitled product that is not set up", () => {
    const menu = productMenu(data([ent("PORTAL"), ent("ACCESS")]), "ACCESS", HREFS, NOW);
    expect(menu[0]).toEqual({ product: "PORTAL", state: "setup", href: HREFS.portal + PORTAL_SSO_ENTRY });
  });

  it("keeps a bridged product whose console origin was never recorded", () => {
    // Portal registers no origin by design. Dropping the item would strand
    // someone from a product they actually have.
    const menu = productMenu(data([ent("PORTAL"), ent("ACCESS")], [link("PORTAL", null)]), "ACCESS", HREFS, NOW);
    expect(menu[0]).toEqual({ product: "PORTAL", state: "open", href: HREFS.portal + PORTAL_SSO_ENTRY });
  });

  it("leaves out a product the organisation is not entitled to", () => {
    // Showing someone a product they cannot have is worse than saying nothing.
    const menu = productMenu(data([ent("ACCESS")]), "PORTAL", HREFS, NOW);
    expect(menu.some((m) => m.product === "PORTAL")).toBe(false);
  });

  it("renders no menu when there is nothing to switch to", () => {
    // A single-option menu is noise.
    expect(productMenu(data([ent("ACCESS")]), "ACCESS", HREFS, NOW)).toEqual([]);
  });

  it("leaves out an expired entitlement", () => {
    // Expire the product the viewer is ON, not the other one: with only one
    // other item left, the menu still renders (it is not a collapse case),
    // so the assertion below is provably about the expiry rule and nothing
    // else -- an empty array would have been true for the wrong reason.
    const menu = productMenu(
      data([ent("ACCESS", "2026-09-01T00:00:00.000Z"), ent("PORTAL")]), "ACCESS", HREFS, NOW,
    );
    expect(menu).toEqual([{ product: "PORTAL", state: "setup", href: HREFS.portal + PORTAL_SSO_ENTRY }]);
  });

  it("keeps an entitlement that expires in the future", () => {
    const menu = productMenu(
      data([ent("PORTAL", "2027-01-01T00:00:00.000Z"), ent("ACCESS")]), "ACCESS", HREFS, NOW,
    );
    expect(menu.map((m) => m.product)).toEqual(["PORTAL", "ACCESS"]);
  });

  it("treats an unparseable expiry as expired", () => {
    // Unknown is not valid. As above, expire the viewer's own product so the
    // surviving menu is non-empty and the assertion is about absence, not
    // about the collapse rule getting there first.
    const menu = productMenu(data([ent("ACCESS", "not-a-date"), ent("PORTAL")]), "ACCESS", HREFS, NOW);
    expect(menu).toEqual([{ product: "PORTAL", state: "setup", href: HREFS.portal + PORTAL_SSO_ENTRY }]);
  });

  it("still shows the way out when your own entitlement has lapsed", () => {
    // An entitlement can lapse while someone is signed in. The surviving item
    // is a real destination and must not be collapsed away.
    const menu = productMenu(
      data([ent("PORTAL")], [link("PORTAL", BRIDGED_PORTAL)]), "ACCESS", HREFS, NOW,
    );
    expect(menu).toEqual([{ product: "PORTAL", state: "open", href: BRIDGED_PORTAL + PORTAL_SSO_ENTRY }]);
  });

  it("does not let one product's bridge mark another as set up", () => {
    const menu = productMenu(data([ent("PORTAL"), ent("ACCESS")], [link("ACCESS", null)]), "ACCESS", HREFS, NOW);
    expect(menu[0].state).toBe("setup");
  });

  it("orders the menu the same way whatever the centre returns", () => {
    // An order that followed the centre's would move under the reader between
    // page loads.
    const menu = productMenu(data([ent("ACCESS"), ent("PORTAL")]), "ACCESS", HREFS, NOW);
    expect(menu.map((m) => m.product)).toEqual(["PORTAL", "ACCESS"]);
  });

  it("reads a bridge's own address on the ACCESS row too, not just on Portal's", () => {
    // The mirror's whole point is per-tenant Access consoles, and every other
    // case here leaves ACCESS as `current`, which carries no address at all.
    // Without this, a change that read the bridge only on the PORTAL row would
    // pass the whole file while sending every Access customer to the generic
    // setup page instead of their own console.
    const menu = productMenu(
      data([ent("PORTAL"), ent("ACCESS")], [link("ACCESS", ACME)]),
      "PORTAL", HREFS, NOW,
    );
    expect(menu[1]).toEqual({ product: "ACCESS", state: "open", href: ACME + ACCESS_SSO_ENTRY });
  });

  it("looks from Portal's side too: marks it current and offers Access setup", () => {
    // Every other case in this file passes current: "ACCESS". That leaves
    // `product === current` exercised only against the ACCESS row, and
    // hrefs.accessSetup never read at all -- both gaps the Portal suite does
    // not have. Looking from Portal's side closes them: it asserts the full
    // shape of both items, so a broken `current` comparison or a collapsed
    // fallback ternary both show up here.
    const menu = productMenu(data([ent("PORTAL"), ent("ACCESS")]), "PORTAL", HREFS, NOW);
    expect(menu).toEqual([
      { product: "PORTAL", state: "current", href: "" },
      { product: "ACCESS", state: "setup", href: HREFS.accessSetup + ACCESS_SSO_ENTRY },
    ]);
  });
  it("sends the Access link to the session door, NOT to the console's front page", () => {
    // The person is signed in already; landing them on a login form turns
    // "take me there as me" into a second button press. True for a set-up
    // console (bridge address) and for the setup address alike.
    const opened = productMenu(
      data([ent("PORTAL"), ent("ACCESS")], [link("ACCESS", ACME)]), "PORTAL", HREFS, NOW,
    );
    expect(opened[1].href).toBe(ACME + "/api/auth/oidc/start");

    const notSetUp = productMenu(data([ent("PORTAL"), ent("ACCESS")]), "PORTAL", HREFS, NOW);
    expect(notSetUp[1].href).toBe(HREFS.accessSetup + "/api/auth/oidc/start");
  });

  it("points the Portal link at Portal's own linkable SSO door", () => {
    // Auth.js's own entry needs a POST (/api/auth/signin/captivo-id answers a
    // redirect to /login), so Portal has /sso/start for links. Without it the
    // switcher landed a signed-in person on Portal's login page.
    const menu = productMenu(data([ent("PORTAL"), ent("ACCESS")]), "ACCESS", HREFS, NOW);
    expect(menu[0].href).toBe(HREFS.portal + PORTAL_SSO_ENTRY);
    expect(menu[0].href).not.toContain("/api/");
  });

  it("does not produce a doubled slash from a trailing slash", () => {
    const menu = productMenu(
      data([ent("PORTAL"), ent("ACCESS")], [link("ACCESS", ACME + "/")]), "PORTAL", HREFS, NOW,
    );
    expect(menu[1].href).toBe(ACME + "/api/auth/oidc/start");
    expect(menu[1].href).not.toContain("//api");
  });

  it("does not let the session door change whether a product is set up", () => {
    // Address and state are separate facts: no bridge still means SETUP.
    const menu = productMenu(data([ent("PORTAL"), ent("ACCESS")]), "PORTAL", HREFS, NOW);
    expect(menu[1].state).toBe("setup");
  });

  describe("Captivo Trust", () => {
    const TRUST_HREF = "https://trust.captivo.io/api/auth/oidc/start";

    it("lists Trust, open, at its SSO door when the organisation holds a live TRUST entitlement", () => {
      const menu = productMenu(data([ent("ACCESS"), ent("TRUST")]), "ACCESS", HREFS, NOW);
      expect(menu).toEqual([
        { product: "ACCESS", state: "current", href: "" },
        { product: "TRUST", state: "open", href: TRUST_HREF },
      ]);
      expect(TRUST_ORIGIN + TRUST_SSO_ENTRY).toBe(TRUST_HREF);
    });

    it("keeps Trust when its entitlement expires in the future", () => {
      const menu = productMenu(data([ent("ACCESS"), ent("TRUST", "2027-01-01T00:00:00.000Z")]), "ACCESS", HREFS, NOW);
      expect(menu.map((m) => m.product)).toEqual(["ACCESS", "TRUST"]);
    });

    it("leaves Trust out without an entitlement", () => {
      const menu = productMenu(data([ent("ACCESS"), ent("PORTAL")]), "ACCESS", HREFS, NOW);
      expect(menu.some((m) => m.product === "TRUST")).toBe(false);
    });

    it("leaves Trust out when its entitlement has expired or the expiry is unreadable", () => {
      // PORTAL keeps the menu non-empty, so absence is about the expiry rule.
      for (const expiresAt of ["2026-09-01T00:00:00.000Z", "not-a-date"]) {
        const menu = productMenu(data([ent("ACCESS"), ent("PORTAL"), ent("TRUST", expiresAt)]), "ACCESS", HREFS, NOW);
        expect(menu.map((m) => m.product)).toEqual(["PORTAL", "ACCESS"]);
      }
    });

    it("is never setup, and ignores a bridge's console origin", () => {
      // Trust creates the tenant at the first sign-in and has one host.
      const none = productMenu(data([ent("ACCESS"), ent("TRUST")]), "ACCESS", HREFS, NOW);
      const bridged = productMenu(
        data([ent("ACCESS"), ent("TRUST")], [link("TRUST", "https://elsewhere.example.test")]), "ACCESS", HREFS, NOW,
      );
      expect(none[1]).toEqual({ product: "TRUST", state: "open", href: TRUST_HREF });
      expect(bridged[1]).toEqual({ product: "TRUST", state: "open", href: TRUST_HREF });
    });

    it("orders Portal, Access, Trust whatever the centre returns", () => {
      const menu = productMenu(data([ent("TRUST"), ent("ACCESS"), ent("PORTAL")]), "ACCESS", HREFS, NOW);
      expect(menu.map((m) => m.product)).toEqual(["PORTAL", "ACCESS", "TRUST"]);
    });
  });
});
