import { describe, it, expect } from "vitest";
import { isSameOriginRequest } from "./same-origin";

const req = (method: string, headers: Record<string, string>) => new Request("http://x/api/platform/probe", { method, headers });

describe("isSameOriginRequest", () => {
  it("lets safe methods through without any header", () => {
    expect(isSameOriginRequest(req("GET", {}))).toBe(true);
    expect(isSameOriginRequest(req("HEAD", {}))).toBe(true);
  });

  it("accepts a write the browser marks same-origin", () => {
    expect(isSameOriginRequest(req("POST", { "sec-fetch-site": "same-origin" }))).toBe(true);
  });

  it("refuses a write from a sibling host, which SameSite=Lax would let through", () => {
    expect(isSameOriginRequest(req("POST", { "sec-fetch-site": "same-site" }))).toBe(false);
    expect(isSameOriginRequest(req("POST", { "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(isSameOriginRequest(req("DELETE", { "sec-fetch-site": "none" }))).toBe(false);
  });

  it("falls back to Origin against the forwarded host", () => {
    const h = { host: "manager:3100", "x-forwarded-host": "platform.cloud.example.com" };
    expect(isSameOriginRequest(req("POST", { ...h, origin: "https://platform.cloud.example.com" }))).toBe(true);
    expect(isSameOriginRequest(req("POST", { ...h, origin: "https://acme.cloud.example.com" }))).toBe(false);
    expect(isSameOriginRequest(req("POST", { ...h, origin: "null" }))).toBe(false);
  });

  it("refuses a write with neither Sec-Fetch-Site nor Origin", () => {
    expect(isSameOriginRequest(req("POST", { host: "platform.cloud.example.com" }))).toBe(false);
  });
});
