import { describe, it, expect, afterEach } from "vitest";
import { safeReturnTo } from "./return-to";

afterEach(() => {
  delete process.env.COOKIE_DOMAIN;
  delete process.env.MULTI_TENANT;
  delete process.env.CONSOLE_DOMAIN;
});

describe("on Cloud", () => {
  it("allows a workspace app host under the console domain (the data plane's sign-in bounce)", () => {
    process.env.MULTI_TENANT = "on";
    process.env.CONSOLE_DOMAIN = "cloud.example.com";
    expect(safeReturnTo("https://wiki.acme.cloud.example.com/page?x=1")).toBe("https://wiki.acme.cloud.example.com/page?x=1");
  });

  it("still refuses other hosts, plain http and the console domain look-alikes", () => {
    process.env.MULTI_TENANT = "on";
    process.env.CONSOLE_DOMAIN = "cloud.example.com";
    expect(safeReturnTo("https://evil.com/")).toBe("/");
    expect(safeReturnTo("http://wiki.acme.cloud.example.com/")).toBe("/");
    expect(safeReturnTo("https://evilcloud.example.com/")).toBe("/");
    expect(safeReturnTo("https://cloud.example.com.evil.com/")).toBe("/");
  });

  it("self-hosted ignores CONSOLE_DOMAIN", () => {
    process.env.CONSOLE_DOMAIN = "cloud.example.com";
    expect(safeReturnTo("https://wiki.acme.cloud.example.com/")).toBe("/");
  });
});

describe("safeReturnTo", () => {
  it("falls back to / when missing", () => {
    expect(safeReturnTo(null)).toBe("/");
    expect(safeReturnTo(undefined)).toBe("/");
    expect(safeReturnTo("")).toBe("/");
  });

  it("allows a single-leading-slash relative path", () => {
    expect(safeReturnTo("/settings")).toBe("/settings");
  });

  it("rejects a protocol-relative path", () => {
    expect(safeReturnTo("//evil.com")).toBe("/");
  });

  it("rejects an absolute URL when COOKIE_DOMAIN is unset", () => {
    expect(safeReturnTo("https://evil.com/")).toBe("/");
  });

  describe("with COOKIE_DOMAIN set", () => {
    it("allows a subdomain of the cookie domain", () => {
      process.env.COOKIE_DOMAIN = ".access.example.com";
      expect(safeReturnTo("https://wiki.access.example.com/x")).toBe(
        "https://wiki.access.example.com/x"
      );
    });

    it("allows the bare cookie domain", () => {
      process.env.COOKIE_DOMAIN = ".access.example.com";
      expect(safeReturnTo("https://access.example.com/")).toBe("https://access.example.com/");
    });

    it("rejects an unrelated domain", () => {
      process.env.COOKIE_DOMAIN = ".access.example.com";
      expect(safeReturnTo("https://evil.com/")).toBe("/");
    });

    it("rejects non-https even for an allowed host", () => {
      process.env.COOKIE_DOMAIN = ".access.example.com";
      expect(safeReturnTo("http://wiki.access.example.com/")).toBe("/");
    });
  });
});

describe("same-site paths", () => {
  it("keeps a path with its query", () => {
    for (const p of ["/", "/admin/sites?x=1#a", "/app?user=DOM\\bob"]) expect(safeReturnTo(p)).toBe(p);
  });

  it("refuses paths a browser reads as another site", () => {
    for (const p of ["//evil.com", "/\\evil.com", "/\t/evil.com", "/\n/evil.com", "\\\\evil.com"]) expect(safeReturnTo(p)).toBe("/");
  });
});
