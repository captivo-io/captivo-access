import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/db", () => ({ db: { site: { findFirst: vi.fn(async ({ where }: { where: { hostname: string } }) => (where.hostname.startsWith("wiki.") ? { id: "s1" } : null)) } }, base: {} }));
vi.mock("@/lib/tenant/resolve", () => ({ resolveTenantBySlug: vi.fn(async (slug: string) => (slug === "acme" ? "t1" : null)) }));
vi.mock("@/lib/tenant/internal", async (real) => ({ ...(await real<object>()), resolveTenantByHostname: vi.fn(async () => null) }));
import { GET } from "./route";

const status = async (domain: string) => (await GET(new NextRequest(`http://access-manager:3100/api/internal/tls-check?domain=${domain}`))).status;

beforeEach(() => {
  vi.stubEnv("ACCESS_DOMAIN", "access.example.com");
  vi.stubEnv("MANAGER_PUBLIC_URL", "https://manager.access.example.com");
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/internal/tls-check", () => {
  it("answers for resources, and for the isolated browser's host only while it is on", async () => {
    vi.stubEnv("MULTI_TENANT", "");
    expect(await status("wiki.access.example.com")).toBe(200);
    expect(await status("view.access.example.com")).toBe(403);
    vi.stubEnv("ISOLATED_VIEWER_HOST", "1");
    expect(await status("view.access.example.com")).toBe(200);
    expect(await status("view.other.example.com")).toBe(403);
    expect(await status("")).toBe(403);
  });
  it("Cloud: for a workspace that exists", async () => {
    vi.stubEnv("MULTI_TENANT", "true");
    vi.stubEnv("CONSOLE_DOMAIN", "cloud.example.com");
    vi.stubEnv("ISOLATED_VIEWER_HOST", "1");
    expect(await status("view.acme.cloud.example.com")).toBe(200);
    expect(await status("view.nobody.cloud.example.com")).toBe(404);
  });
});
