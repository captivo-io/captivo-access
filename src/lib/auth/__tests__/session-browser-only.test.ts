import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { centerBrowserSession } from "@/lib/auth/oidc";
import { serializeCookie } from "@/lib/auth/session-cookie";

const read = (p: string) => readFileSync(path.join(__dirname, "..", "..", "..", p), "utf-8");

describe("a Captivo ID sign-in without 'Remember me' ends with the browser here too", () => {
  it("reads the claim only when it is exactly true", () => {
    expect(centerBrowserSession({ captivo: { browserSession: true } } as never)).toBe(true);
    for (const v of [undefined, false, "true", 1, {}]) expect(centerBrowserSession({ captivo: { browserSession: v } } as never)).toBe(false);
    expect(centerBrowserSession({} as never)).toBe(false);
  });

  it("a browser-session cookie carries neither Max-Age nor Expires", () => {
    const c = serializeCookie("ca_session", "v", { maxAge: null, secure: true });
    expect(c).not.toMatch(/Max-Age|Expires/);
    expect(serializeCookie("ca_session", "v", { maxAge: 60, secure: true })).toContain("Max-Age=60");
    expect(serializeCookie("ca_session", "", { maxAge: 0, secure: true })).toContain("Expires=Thu, 01 Jan 1970");
  });

  it("is wired end to end: callback, row, cookie, cookie move", () => {
    expect(read("app/api/auth/oidc/callback/route.ts")).toContain("browserOnly: cfg.isPlatform && centerBrowserSession(claims)");
    const session = read("lib/auth/session.ts");
    expect(session).toContain("browserOnly: meta.idp.browserOnly === true");
    expect(session).toContain("sessionCookieSetOptions(idp?.browserOnly ? null : maxAge)");
    expect(session).toContain("...(maxAge === null ? {} : { maxAge })");
    expect(read("lib/auth/cookie-sync.ts")).toContain("maxAge: r.browserOnly ? null :");
  });
});
