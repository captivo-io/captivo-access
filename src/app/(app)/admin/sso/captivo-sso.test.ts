import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { enterpriseSignInUrl, ID_SSO_DOC_URL } from "./captivo-sso";

describe("SSO page on Cloud", () => {
  it("links to the organisation's Enterprise sign-in in Captivo ID, or the account page without one", () => {
    expect(enterpriseSignInUrl("https://id.captivo.io/account", "org_1")).toBe("https://id.captivo.io/account/org/org_1/sso");
    expect(enterpriseSignInUrl("https://id.captivo.io/account", null)).toBe("https://id.captivo.io/account");
    expect(ID_SSO_DOC_URL).toBe("https://captivo.io/en/docs/id-kurumsal-giris");
  });

  it("shows no provider form where Captivo ID is configured", () => {
    const page = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(page.indexOf("return <CaptivoSso")).toBeGreaterThan(-1);
    expect(page.indexOf("return <CaptivoSso")).toBeLessThan(page.indexOf("<SsoForm"));
  });
});
