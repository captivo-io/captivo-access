import { describe, it, expect } from "vitest";
import { platformConsoleItems, platformConsolesBase, supportUrl, ACCESS_PLATFORM_HOME } from "./platform-consoles";

const SAAS = { CAPTIVO_DEPLOYMENT: "saas", CAPTIVO_ID_ISSUER: "https://id.example.test/", CAPTIVO_ID_CLIENT_ID: "c", CAPTIVO_ID_CLIENT_SECRET: "s" };

describe("Platform consoles switcher entries", () => {
  it("lists the four products in order with their console labels", () => {
    const items = platformConsoleItems("https://id.example.test");
    expect(items.map((i) => [i.title, i.label])).toEqual([
      ["Captivo Portal", "Admin console"],
      ["Captivo Access", "Platform console"],
      ["Captivo Trust", "Platform console"],
      ["Captivo ID", "Operator console"],
    ]);
  });

  it("links every other product through Captivo ID's operator redirect", () => {
    const items = platformConsoleItems("https://id.example.test/");
    expect(items.map((i) => i.href)).toEqual([
      "https://id.example.test/platform/go/portal",
      ACCESS_PLATFORM_HOME,
      "https://id.example.test/platform/go/trust",
      "https://id.example.test/platform/go/id",
    ]);
  });

  it("marks Access, and only Access, as the current console", () => {
    const items = platformConsoleItems("https://id.example.test");
    expect(items.filter((i) => i.current).map((i) => i.product)).toEqual(["access"]);
    expect(items.find((i) => i.current)?.href).toBe("/platform");
  });

  it("is empty without a Captivo ID base", () => {
    expect(platformConsoleItems(null)).toEqual([]);
    expect(platformConsoleItems(undefined)).toEqual([]);
    expect(platformConsoleItems("  ")).toEqual([]);
  });
});

describe("Platform consoles base URL", () => {
  it("is the Captivo ID sign-in issuer, without a trailing slash", () => {
    expect(platformConsolesBase(SAAS)).toBe("https://id.example.test");
  });

  it("is null where Captivo ID sign-in is not configured", () => {
    expect(platformConsolesBase({})).toBeNull();
    expect(platformConsolesBase({ ...SAAS, CAPTIVO_ID_CLIENT_SECRET: "" })).toBeNull();
    // A self-hosted console never signs in through Captivo ID, even with the variables copied over.
    expect(platformConsolesBase({ ...SAAS, CAPTIVO_DEPLOYMENT: undefined })).toBeNull();
  });
});

describe("Support desk URL", () => {
  it("is Captivo ID's new support request form with Access preselected", () => {
    expect(supportUrl(SAAS)).toBe("https://id.example.test/account/support/new?product=ACCESS");
    expect(supportUrl(SAAS, "ACCESS")).toBe("https://id.example.test/account/support/new?product=ACCESS");
  });

  it("names the product it is asked for", () => {
    expect(supportUrl(SAAS, "TRUST")).toBe("https://id.example.test/account/support/new?product=TRUST");
  });

  it("is null where Captivo ID is not configured, so callers keep the e-mail address", () => {
    expect(supportUrl({})).toBeNull();
    expect(supportUrl({ ...SAAS, CAPTIVO_ID_ISSUER: " " })).toBeNull();
    expect(supportUrl({ ...SAAS, CAPTIVO_DEPLOYMENT: undefined })).toBeNull();
  });
});
