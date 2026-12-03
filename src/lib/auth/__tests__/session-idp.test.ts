import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "../tokens";

const h = vi.hoisted(() => ({
  cookie: "",
  host: "acme.cloud.captivo.io",
  rows: [] as { tokenHash: string; cookieDomain: string | null }[],
  created: [] as Record<string, unknown>[],
}));
vi.mock("@/lib/db", () => ({
  db: {
    session: {
      findMany: async (q: { where: { tokenHash?: { in: string[] }; userId?: string } }) =>
        q.where.tokenHash ? h.rows.filter((r) => q.where.tokenHash!.in.includes(r.tokenHash)) : [],
      create: async (q: { data: Record<string, unknown> }) => { h.created.push(q.data); return {}; },
    },
    user: { findUnique: async () => null },
  },
}));
vi.mock("@/lib/policy/session-policy", () => ({
  getSessionPolicy: async () => ({ maxConcurrentPerUser: null, idleTimeoutMinutes: null, maxSessionHours: null }),
  sessionTtlMs: () => 3600e3,
  idleExpired: () => false,
  evictionIds: () => [],
}));
vi.mock("@/lib/auth/captivo-id-client", () => ({ reportLastProduct: vi.fn() }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: vi.fn() }));
vi.mock("@/lib/crypto", () => ({ encrypt: (s: string) => `enc:${s}` }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: async () => new Headers({ host: h.host, cookie: h.cookie }) }));

import { createSession, currentSessionToken } from "../session";

beforeEach(() => {
  h.cookie = ""; h.host = "acme.cloud.captivo.io"; h.rows = []; h.created = [];
  vi.stubEnv("MULTI_TENANT", "1");
  vi.stubEnv("CONSOLE_DOMAIN", "cloud.captivo.io");
  vi.stubEnv("COOKIE_DOMAIN", ".cloud.captivo.io");
});
afterEach(() => vi.unstubAllEnvs());

describe("a sign-in records how it was made and where its cookie went", () => {
  it("through Captivo ID: provider, sub, sid, the ID token encrypted, and the workspace's cookie domain", async () => {
    await createSession("u1", { idp: { idp: "captivo_id", issuer: "https://id.captivo.io", sub: "sub-1", sid: "sid-1", idToken: "eyJ.x.y" } });
    expect(h.created[0]).toMatchObject({
      idp: "captivo_id", idpIssuer: "https://id.captivo.io", idpSub: "sub-1", idpSid: "sid-1", idpIdToken: "enc:eyJ.x.y",
      cookieDomain: ".acme.cloud.captivo.io",
    });
  });

  it("a passkey: no provider; on the platform console a host-only cookie", async () => {
    h.host = "platform.cloud.captivo.io";
    await createSession("u1", {});
    expect(h.created[0].idp).toBeUndefined();
    expect(h.created[0].cookieDomain).toBe("");
  });
});

describe("which ca_session is this request's sign-in", () => {
  it("one cookie is taken as it is", async () => {
    h.cookie = "ca_session=tok-a";
    expect(await currentSessionToken()).toBe("tok-a");
  });

  it("with an old shared-domain cookie of another workspace sent first, this workspace's own sign-in wins", async () => {
    h.cookie = "ca_session=tok-globex; ca_session=tok-a";
    h.rows = [{ tokenHash: sha256("tok-a"), cookieDomain: ".acme.cloud.captivo.io" }];
    expect(await currentSessionToken()).toBe("tok-a");
  });

  it("two live sign-ins of this workspace: the one already on this host's domain", async () => {
    h.cookie = "ca_session=tok-old; ca_session=tok-new";
    h.rows = [{ tokenHash: sha256("tok-old"), cookieDomain: null }, { tokenHash: sha256("tok-new"), cookieDomain: ".acme.cloud.captivo.io" }];
    expect(await currentSessionToken()).toBe("tok-new");
  });

  it("none of them live here: no sign-in", async () => {
    h.cookie = "ca_session=tok-x; ca_session=tok-y";
    expect(await currentSessionToken()).toBeNull();
  });
});
