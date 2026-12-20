import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import { buildCsp, framedBySelf, isPagePath, newNonce, STATIC_PAGE_CSP } from "./csp";

const directives = (csp: string) => Object.fromEntries(csp.split("; ").map((d) => { const [k, ...v] = d.split(" "); return [k, v.join(" ")]; }));

describe("console Content-Security-Policy", () => {
  it("allows scripts only from this origin and with the nonce, no eval, no plugins, no framing", () => {
    const d = directives(buildCsp("abc"));
    expect(d["script-src"]).toBe("'self' 'nonce-abc'");
    expect(d["default-src"]).toBe("'self'");
    expect(d["object-src"]).toBe("'none'");
    expect(d["base-uri"]).toBe("'self'");
    expect(d["frame-ancestors"]).toBe("'none'");
    expect(d["form-action"]).toBe("'self' https:");
    expect(buildCsp("abc")).not.toContain("unsafe-eval");
  });

  it("lets only the live viewer be framed by this origin, and next dev evaluate code", () => {
    expect(directives(buildCsp("n", { framedBySelf: true }))["frame-ancestors"]).toBe("'self'");
    expect(directives(buildCsp("n", { dev: true }))["script-src"]).toBe("'self' 'nonce-n' 'unsafe-eval'");
    expect(framedBySelf("/live/abc")).toBe(true);
    expect(framedBySelf("/live")).toBe(true);
    expect(framedBySelf("/lively")).toBe(false);
  });

  it("makes a fresh 128-bit nonce each time", () => {
    const a = newNonce();
    expect(atob(a)).toHaveLength(16);
    expect(newNonce()).not.toBe(a);
  });

  it("treats everything outside /api and /_next as a page", () => {
    expect(isPagePath("/login")).toBe(true);
    expect(isPagePath("/platform")).toBe(true);
    expect(isPagePath("/api/health")).toBe(false);
    expect(isPagePath("/apidocs")).toBe(true);
  });

  it("the sign-out failure page runs no script", () => {
    expect(STATIC_PAGE_CSP).toContain("default-src 'none'");
    expect(STATIC_PAGE_CSP).not.toContain("script-src");
    expect(readFileSync(path.join(__dirname, "../../app/api/auth/logout/route.ts"), "utf-8")).toContain('"content-security-policy": STATIC_PAGE_CSP');
  });
});

describe("middleware sets the policy on every page", () => {
  const run = (url: string, cookie?: string) => middleware(new NextRequest(url, cookie ? { headers: { cookie } } : undefined));
  const pages = [
    "https://platform.cloud.example.test/login", // the public sign-in page (had none before)
    "https://platform.cloud.example.test/platform",
    "https://acme.cloud.example.test/admin/users",
    "https://acme.cloud.example.test/access",
    "https://acme.cloud.example.test/no-such-page",
  ];

  it.each(pages)("%s answers with a nonce policy, the same one Next.js sees on the request", (url) => {
    const res = run(url, "ca_session=x");
    const csp = res.headers.get("content-security-policy");
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]{24}'/);
    expect(csp).toContain("frame-ancestors 'none'");
    // NextResponse.next({ request: { headers } }) hands the request headers on as x-middleware-request-*.
    expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(csp);
  });

  it("gives every response its own nonce", () => {
    const a = run(pages[0]).headers.get("content-security-policy");
    const b = run(pages[0]).headers.get("content-security-policy");
    expect(a).not.toBe(b);
  });

  it("lets the live viewer be framed by the console only", () => {
    expect(run("https://acme.cloud.example.test/live/s1", "ca_session=x").headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
  });

  it("leaves /api route handlers their own headers", () => {
    expect(run("https://acme.cloud.example.test/api/health").headers.get("content-security-policy")).toBeNull();
  });
});

describe("next.config", () => {
  const cfg = readFileSync(path.join(__dirname, "../../../next.config.ts"), "utf-8");
  it("drops X-Powered-By and no longer sets a CSP of its own", () => {
    expect(cfg).toContain("poweredByHeader: false");
    expect(cfg).not.toMatch(/key: "Content-Security-Policy"/);
  });
});
