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
vi.mock("@/lib/mobile/views", () => ({ workspaceView: async () => ({ name: "Acme <b>", slug: "acme" }) }));
vi.mock("@/lib/http/console-origin", () => ({ consoleOrigin: () => "https://acme.cloud.example" }));

import { GET, POST } from "./route";
import { signHandoff } from "@/lib/mobile/handoff";

const challenge = "c".repeat(43);
const req = (answer = "yes", origin: string | null = "https://acme.cloud.example") => new Request("https://acme.cloud.example/api/mobile/auth/finish", {
  method: "POST", body: new URLSearchParams({ answer }), headers: origin ? { origin } : {},
}) as never;
const open = () => (GET as unknown as () => Promise<Response>)();
const location = (r: Response) => r.headers.get("location");

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SESSION_SECRET", "x".repeat(32));
  jar.clear();
  jar.set("ca_mobile_handoff", signHandoff(challenge));
  jar.set("ca_session", "web-token");
  getSessionUser.mockResolvedValue({ id: "u1", role: "ADMIN", email: "ada@acme.test" });
  webRow.value = WEB;
  tenant = "acme";
});

describe("GET /api/mobile/auth/finish", () => {
  it("asks first: names the account and the workspace, hands nothing over, ends nothing", async () => {
    const res = await open();
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("ada@acme.test");
    expect(html).toContain("Acme &#60;b&#62;");
    expect(html).not.toContain("<script");
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self' captivo:");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(issueMobileCode).not.toHaveBeenCalled();
    expect(destroySession).not.toHaveBeenCalled();
    expect(jar.has("ca_mobile_handoff")).toBe(true);
  });

  it("someone the app is not for, or who is not signed in, goes straight back to it", async () => {
    getSessionUser.mockResolvedValue({ id: "v1", role: "VENDOR" });
    expect(location(await open())).toBe("captivo://auth/access?error=not_admin");
    getSessionUser.mockResolvedValue(null);
    jar.set("ca_mobile_handoff", signHandoff(challenge));
    expect(location(await open())).toBe("captivo://auth/access?error=signin");
  });
});

describe("POST /api/mobile/auth/finish", () => {
  it("takes the answer from this console's own page only", async () => {
    for (const origin of [null, "https://wiki.acme.cloud.example", "https://evil.example", "null"]) {
      expect((await POST(req("yes", origin))).status).toBe(403);
    }
    expect(issueMobileCode).not.toHaveBeenCalled();
    expect(jar.has("ca_session")).toBe(true);
  });

  it("Cancel hands nothing over and ends the browser session", async () => {
    expect(location(await POST(req("no")))).toBe("captivo://auth/access?error=cancelled");
    expect(issueMobileCode).not.toHaveBeenCalled();
    expect(jar.has("ca_session")).toBe(false);
  });

  it("hands the app a code bound to its challenge and leaves no browser session behind", async () => {
    const res = await POST(req());
    expect(location(res)).toBe("captivo://auth/access?code=CODE");
    expect(issueMobileCode).toHaveBeenCalledWith("u1", challenge, expect.objectContaining({ amr: ["mfa"], from: { idp: "captivo_id", idpIssuer: "https://id.example", idpSub: "acc_1", idpSid: "sid_phone" } }));
    expect(destroySession).toHaveBeenCalledWith("web-token", "session_ended");
    expect(jar.has("ca_session")).toBe(false);
    expect(set).toHaveBeenCalledWith("ca_session", "", expect.objectContaining({ maxAge: 0, domain: ".acme.cloud.example" }));
    expect(jar.has("ca_mobile_handoff")).toBe(false);
  });

  it("a Captivo ID browser sign-in that does not name its Captivo ID session is not handed to the app", async () => {
    webRow.value = { ...WEB, idpSid: null };
    expect(location(await POST(req()))).toBe("captivo://auth/access?error=signin");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });

  it("a support session or an emergency passkey's sign-in is never turned into an app sign-in", async () => {
    for (const row of [{ ...WEB, supportOriginId: "op" }, { ...WEB, idp: null, emergency: true }]) {
      webRow.value = row;
      jar.set("ca_mobile_handoff", signHandoff(challenge));
      expect(location(await open())).toBe("captivo://auth/access?error=signin");
      jar.set("ca_mobile_handoff", signHandoff(challenge));
      expect(location(await POST(req()))).toBe("captivo://auth/access?error=signin");
    }
    webRow.value = { ...WEB, idp: null };
    getSessionUser.mockResolvedValue({ id: "s1", role: "ADMIN", email: "platform-support@captivo.local" });
    jar.set("ca_mobile_handoff", signHandoff(challenge));
    expect(location(await POST(req()))).toBe("captivo://auth/access?error=signin");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });

  it("without the hand-off cookie there is no code", async () => {
    jar.delete("ca_mobile_handoff");
    expect(location(await POST(req()))).toBe("captivo://auth/access?error=expired");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });

  it("a sign-in that did not finish goes back to the app as an error", async () => {
    getSessionUser.mockResolvedValue(null);
    expect(location(await POST(req()))).toBe("captivo://auth/access?error=signin");
  });

  it("a vendor gets no app token", async () => {
    getSessionUser.mockResolvedValue({ id: "v1", role: "VENDOR" });
    expect(location(await POST(req()))).toBe("captivo://auth/access?error=not_admin");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });

  it("a platform operator signs in on the platform host", async () => {
    tenant = "platform";
    getSessionUser.mockResolvedValue({ id: "p1", role: "PLATFORM" });
    expect(location(await POST(req()))).toBe("captivo://auth/access?code=CODE");
  });

  it("the PLATFORM role is no key anywhere else", async () => {
    getSessionUser.mockResolvedValue({ id: "p1", role: "PLATFORM" });
    expect(location(await POST(req()))).toBe("captivo://auth/access?error=not_admin");
    expect(issueMobileCode).not.toHaveBeenCalled();
  });
});
