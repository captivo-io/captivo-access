import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const user = { id: "u1", role: "VENDOR" };
const registerViewerTicket = vi.fn<(t: Record<string, unknown>) => Promise<boolean>>(async () => true);
vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (h: unknown) => h }));
vi.mock("@/lib/current-user", () => ({ requireUser: vi.fn(async () => user) }));
vi.mock("@/lib/auth/session", () => ({ currentSessionToken: vi.fn(async () => "tok") }));
const sessionOwner = { id: "u1" };
vi.mock("@/lib/db", () => ({
  db: {
    site: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ iso: { accessMode: "ISOLATED" }, web: { accessMode: "TRANSPARENT" } })[where.id] ?? null) },
    session: { findFirst: vi.fn(async ({ where }: { where: { userId: string } }) => (where.userId === sessionOwner.id ? { id: "sess1" } : null)) },
  },
}));
vi.mock("@/lib/dataplane/client", () => ({
  registerViewerTicket: (t: Record<string, unknown>) => registerViewerTicket(t),
  findOwnSession: vi.fn(async (id: string) => ({ live: { kind: "isolated" }, rdp: { kind: "gateway" } })[id] ?? null),
}));
import { POST } from "./route";

const ask = (body: unknown) => POST(new Request("https://manager.access.example.com/api/isolated/viewer", { method: "POST", headers: { host: "manager.access.example.com" }, body: JSON.stringify(body) }));

beforeEach(() => {
  vi.stubEnv("MULTI_TENANT", "");
  vi.stubEnv("ACCESS_DOMAIN", "access.example.com");
  vi.stubEnv("MANAGER_PUBLIC_URL", "https://manager.access.example.com");
  vi.stubEnv("ISOLATED_VIEWER_HOST", "1");
  user.role = "VENDOR";
  sessionOwner.id = "u1";
  registerViewerTicket.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/isolated/viewer", () => {
  it("hands out an address that carries a new ticket and nothing of the sign-in", async () => {
    const res = await ask({ site: "iso" });
    const { url } = (await res.json()) as { url: string };
    expect(url).toMatch(/^https:\/\/view\.access\.example\.com\/open\?ticket=[\w-]{43}$/);
    const sent = registerViewerTicket.mock.calls[0][0];
    expect(sent).toEqual({ ticket: new URL(url).searchParams.get("ticket"), origin: "https://view.access.example.com", console: "https://manager.access.example.com", userId: "u1", sessionToken: "tok", siteId: "iso" });
    expect((await (await ask({ site: "iso" })).json()).url).not.toBe(url);
  });
  it("is for isolated resources, and for watching only with that right", async () => {
    expect((await ask({ site: "web" })).status).toBe(404);
    expect((await ask({ site: "gone" })).status).toBe(404);
    expect((await ask({})).status).toBe(400);
    expect((await ask({ site: "iso", session: "live" })).status).toBe(400);
    expect((await ask({ session: "live" })).status).toBe(403);
    user.role = "ADMIN";
    expect((await ask({ session: "rdp" })).status).toBe(404);
    expect((await ask({ session: "live" })).status).toBe(200);
    expect(registerViewerTicket.mock.calls.map((c) => c[0].watch)).toEqual(["live"]);
  });
  it("gives nothing for a sign-in that is not this user's, with the setting off, or when the data plane has not taken the ticket", async () => {
    sessionOwner.id = "someone-else";
    expect((await ask({ site: "iso" })).status).toBe(403);
    sessionOwner.id = "u1";
    registerViewerTicket.mockResolvedValueOnce(false);
    expect((await ask({ site: "iso" })).status).toBe(503);
    vi.stubEnv("ISOLATED_VIEWER_HOST", "");
    expect((await ask({ site: "iso" })).status).toBe(404);
  });
});
