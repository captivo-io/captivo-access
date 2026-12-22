import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";

const ask = (host: string, secret = "s3cret") =>
  POST(new NextRequest("http://access-manager:3100/api/internal/console-origin", { method: "POST", headers: { "x-dataplane-secret": secret }, body: JSON.stringify({ host }) }));

beforeEach(() => {
  vi.stubEnv("DATAPLANE_SECRET", "s3cret");
  vi.stubEnv("MULTI_TENANT", "1");
  vi.stubEnv("CONSOLE_DOMAIN", "cloud.example.com");
  vi.stubEnv("MANAGER_PUBLIC_URL", "https://platform.cloud.example.com");
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/internal/console-origin", () => {
  it("answers the data plane only", async () => {
    expect((await ask("acme.cloud.example.com", "wrong")).status).toBe(403);
  });
  it("names the console a host is, and nothing for any other host", async () => {
    expect(await (await ask("acme.cloud.example.com")).json()).toEqual({ origin: "https://acme.cloud.example.com" });
    expect(await (await ask("wiki.acme.cloud.example.com")).json()).toEqual({ origin: "" });
    expect(await (await ask("")).json()).toEqual({ origin: "" });
  });
  it("is the configured address when self-hosted", async () => {
    vi.stubEnv("MULTI_TENANT", "");
    vi.stubEnv("MANAGER_PUBLIC_URL", "https://manager.access.example.com");
    expect(await (await ask("access-dataplane:3103")).json()).toEqual({ origin: "https://manager.access.example.com" });
  });
});
