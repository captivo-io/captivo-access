import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (h: unknown) => h }));
const jar = new Map<string, string>();
const set = vi.fn((name: string, value: string) => { if (value) jar.set(name, value); else jar.delete(name); });
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (n: string) => (jar.has(n) ? { value: jar.get(n) } : undefined), set }) }));
vi.mock("@/lib/auth/cookies", () => ({ cookieSecure: async () => true, cookieDomain: () => ".cloud.example" }));
const getSessionUser = vi.fn();
const destroySession = vi.fn();
vi.mock("@/lib/auth/session", () => ({
  SESSION_COOKIE: "ca_session",
  currentSessionToken: async () => jar.get("ca_session") ?? null,
  sessionCookieSetOptions: async (maxAge: number) => ({ path: "/", maxAge, httpOnly: true, sameSite: "lax", secure: true, domain: ".acme.cloud.example" }),
  getSessionUser: (...a: unknown[]) => getSessionUser(...a),
  destroySession: (...a: unknown[]) => destroySession(...a),
}));
const WEB = { amr: ["mfa"], idp: "captivo_id", idpIssuer: "https://id.example", idpSub: "acc_1", idpSid: "sid_phone" };
const webRow = { value: WEB as Record<string, unknown> | null };
vi.mock("@/lib/db", () => ({ db: { session: { findFirst: vi.fn(async () => webRow.value) } } }));
const issueMobileCode = vi.fn<(...a: unknown[]) => Promise<string>>(async () => "CODE");
vi.mock("@/lib/mobile/session", async (orig) => ({
  ...(await orig<typeof import("@/lib/mobile/session")>()),
  issueMobileCode: (...a: unknown[]) => issueMobileCode(...a),
}));
let tenant = "acme";
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => tenant }));

import { GET } from "./route";
import { signHandoff } from "@/lib/mobile/handoff";

const challenge = "c".repeat(43);
const req = () => new Request("https://acme.cloud.example/api/mobile/auth/finish") as never;
const location = (r: Response) => r.headers.get("location");

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SESSION_SECRET", "x".repeat(32));
  jar.clear();
  jar.set("ca_mobile_handoff", signHandoff(challenge));
  jar.set("ca_session", "web-token");
  getSessionUser.mockResolvedValue({ id: "u1", role: "ADMIN" });
  webRow.value = WEB;
  tenant = "acme";
});

describe("GET /api/mobile/auth/finish", () => {
  it("hands the app a code bound to its challenge and leaves no browser session behind", async () => {
    const res = await GET(req());
    expect(location(res)).toBe("captivo://auth/access?code=CODE");
    expect(issueMobileCode).toHaveBeenCalledWith("u1", challenge, expect.objectContaining({ amr: ["mfa"], from: { idp: "captivo_id", idpIssuer: "https://id.example", idpSub: "acc_1", idpSid: "sid_phone" } }));
    expect(destroySession).toHaveBeenCalledWith("web-token", "session_ended");
    expect(jar.has("ca_session")).toBe(false);
    expect(set).toHaveBeenCalledWith("ca_session", "", expect.objectContaining({ maxAge: 0, domain: ".acme.cloud.example" }));
    expect(jar.has("ca_mobile_handoff")).toBe(false);
  });

  it("a Captivo ID browser sign-in that does not name its Captivo ID session is not handed to the app", async () => {
    webRow.value = { ...WEB, idpSid: null };
    expect(location(await GET(req()))).toBe("captivo://auth/access?error=signin");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });

  it("without the hand-off cookie there is no code", async () => {
    jar.delete("ca_mobile_handoff");
    expect(location(await GET(req()))).toBe("captivo://auth/access?error=expired");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });

  it("a sign-in that did not finish goes back to the app as an error", async () => {
    getSessionUser.mockResolvedValue(null);
    expect(location(await GET(req()))).toBe("captivo://auth/access?error=signin");
  });

  it("a vendor gets no app token", async () => {
    getSessionUser.mockResolvedValue({ id: "v1", role: "VENDOR" });
    expect(location(await GET(req()))).toBe("captivo://auth/access?error=not_admin");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });

  it("a platform operator signs in on the platform host", async () => {
    tenant = "platform";
    getSessionUser.mockResolvedValue({ id: "p1", role: "PLATFORM" });
    expect(location(await GET(req()))).toBe("captivo://auth/access?code=CODE");
  });

  it("the PLATFORM role is no key anywhere else", async () => {
    getSessionUser.mockResolvedValue({ id: "p1", role: "PLATFORM" });
    expect(location(await GET(req()))).toBe("captivo://auth/access?error=not_admin");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });
});
