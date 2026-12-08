import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claimReport, reportCenterActivity, REPORT_EVERY_MS } from "./center-activity";
import { isActivityRequest } from "./activity-request";

const ENV = { CAPTIVO_ID_ISSUER: "https://id.example.test/", CAPTIVO_ID_SERVICE_SECRET: "s".repeat(40) };
const ID = { idp: "captivo_id", idpSid: "sid-1" };

const req = (method: string, headers: Record<string, string> = {}) => ({
  method,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
});

describe("activity requests", () => {
  it("counts page loads, in-app navigation and anything that sends", () => {
    expect(isActivityRequest(req("GET", { "sec-fetch-dest": "document" }))).toBe(true);
    expect(isActivityRequest(req("GET", { rsc: "1" }))).toBe(true);
    expect(isActivityRequest(req("POST"))).toBe(true);
    expect(isActivityRequest(req("DELETE"))).toBe(true);
  });

  it("does not count prefetches or GET reads (polling)", () => {
    expect(isActivityRequest(req("GET", { rsc: "1", "next-router-prefetch": "1" }))).toBe(false);
    expect(isActivityRequest(req("GET", { "sec-fetch-dest": "empty" }))).toBe(false);
    expect(isActivityRequest(req("GET"))).toBe(false);
  });
});

describe("reporting activity to Captivo ID", () => {
  it("sends at most one report per sign-in every five minutes", () => {
    const sent = new Map<string, number>();
    expect(claimReport("a", 0, sent)).toBe(true);
    expect(claimReport("a", REPORT_EVERY_MS - 1, sent)).toBe(false);
    expect(claimReport("b", 1, sent)).toBe(true);
    expect(claimReport("a", REPORT_EVERY_MS, sent)).toBe(true);
  });

  it("posts the sid with the service secret", () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    reportCenterActivity({ idp: "captivo_id", idpSid: "sid-post" }, { env: ENV, fetch: fetch as unknown as typeof globalThis.fetch, now: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://id.example.test/api/session-activity");
    expect((init.headers as Record<string, string>)["X-Captivo-Service"]).toBe(ENV.CAPTIVO_ID_SERVICE_SECRET);
    expect(JSON.parse(init.body as string)).toEqual({ sids: ["sid-post"] });
  });

  it("sends nothing for a passkey or workspace-provider sign-in, or without configuration", () => {
    const fetch = vi.fn();
    const f = fetch as unknown as typeof globalThis.fetch;
    reportCenterActivity({ idp: null, idpSid: null }, { env: ENV, fetch: f });
    reportCenterActivity({ idp: "oidc", idpSid: "x" }, { env: ENV, fetch: f });
    reportCenterActivity({ idp: "captivo_id", idpSid: null }, { env: ENV, fetch: f });
    reportCenterActivity({ ...ID, idpSid: "sid-noenv" }, { env: {}, fetch: f });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an unreachable Captivo ID never breaks the request", () => {
    const fetch = vi.fn(async () => { throw new Error("down"); });
    expect(() => reportCenterActivity({ ...ID, idpSid: "sid-down" }, { env: ENV, fetch: fetch as unknown as typeof globalThis.fetch })).not.toThrow();
  });

  it("is wired: middleware owns the header, console, open connections and the app report", () => {
    const src = (p: string) => readFileSync(join(__dirname, p), "utf8");
    expect(src("../../middleware.ts")).toContain("headers.delete(ACTIVITY_HEADER)");
    expect(src("../current-user.ts")).toContain("getSessionUser(token, { activity })");
    expect(src("../../app/api/internal/session/resolve/route.ts")).toContain("getSessionUser(token, { activity: true })");
    expect(src("../mobile/session.ts")).toContain("reportCenterActivity(s)");
    expect(src("./session.ts")).toMatch(/opts\.activity && !s\.emergency && !isSupportSession\(s\)\) reportCenterActivity\(s\)/);
  });
});
