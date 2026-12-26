// Passkey sign-in and the one-identity-centre rule (lib/auth/id-linked.ts):
// a user linked to Captivo ID is refused with use_captivo and their local
// credentials retired; an owner's emergency passkey opens a marked, one-hour
// session that is audited and mailed; everyone else is unchanged.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type User = { id: string; email: string; name: string; role: string; status: string; directoryManaged: boolean; centerRole: string | null; captivoSub: string | null };
type Key = { id: string; userId: string; credentialId: string; publicKey: Buffer; counter: bigint; transports: string[]; label: string; emergency: boolean; user: User };

const h = vi.hoisted(() => ({ fresh: true,
  key: null as Key | null,
  linked: false,
  sessions: [] as { userId: string; emergency?: boolean }[],
  cookie: null as null | { maxAge: number },
  retired: [] as string[],
  audits: [] as { action: string }[],
  mails: [] as string[],
}));

vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (f: unknown) => f }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: () => true }));
vi.mock("@/lib/auth/challenge", () => ({ readChallenge: async () => "chal", clearChallenge: async () => {}, spendChallenge: () => h.fresh }));
vi.mock("@/lib/auth/rp", () => ({ getRpId: () => "acme.test", originMatchesRp: () => true }));
vi.mock("@/lib/auth/webauthn", () => ({
  verifyAuthentication: async () => ({ verified: true, authenticationInfo: { newCounter: 2, userVerified: true, credentialBackedUp: false, credentialDeviceType: "singleDevice" } }),
}));
vi.mock("@/lib/policy/session-policy", () => ({ getSessionPolicy: async () => ({ requireSecondFactor: false }) }));
vi.mock("@/lib/directory/sync", () => ({ syncUserAtLogin: async () => ({ deprovisioned: false }) }));
vi.mock("@/lib/db", () => ({
  db: {
    passkey: {
      findFirst: async () => h.key,
      update: async () => ({}),
    },
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: (_n: string, _v: string, o: { maxAge: number }) => { h.cookie = o; } }) }));
vi.mock("@/lib/auth/session", () => ({
  SESSION_COOKIE: "ca_session",
  createSession: async (userId: string, meta: { emergency?: boolean }) => { h.sessions.push({ userId, emergency: meta.emergency }); return "tok"; },
  sessionCookieMaxAgeSeconds: async (emergency = false) => (emergency ? 3600 : 43200),
  sessionCookieSetOptions: async (maxAge: number) => ({ maxAge }),
}));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async (a: { action: string }) => { h.audits.push(a); } }));
vi.mock("@/lib/auth/local-sign-in", () => ({
  userLinkedNow: async () => h.linked,
  retireLocalSignIn: async (u: { id: string }) => { h.retired.push(u.id); return { first: true }; },
  mailOwnersAboutEmergency: async (kind: string) => { h.mails.push(kind); },
}));

import { POST } from "./route";

const user = (over: Partial<User> = {}): User => ({ id: "u1", email: "ada@acme.test", name: "Ada", role: "ADMIN", status: "ACTIVE", directoryManaged: false, centerRole: null, captivoSub: null, ...over });
const key = (u: User, over: Partial<Key> = {}): Key => ({ id: "pk1", userId: u.id, credentialId: "cred", publicKey: Buffer.from([1]), counter: BigInt(1), transports: [], label: "YubiKey", emergency: false, user: u, ...over });
const call = () => POST(new NextRequest("https://acme.test/api/auth/authentication/verify", { method: "POST", body: JSON.stringify({ response: { id: "cred" } }), headers: { host: "acme.test", "content-type": "application/json" } }));

beforeEach(() => {
  h.key = null; h.linked = false; h.sessions = []; h.cookie = null; h.retired = []; h.audits = []; h.mails = [];
});

describe("passkey sign-in for a user who is not linked to Captivo ID", () => {
  it("is unchanged: self-hosted, vendors, local accounts sign in with their passkey", async () => {
    h.key = key(user({ role: "VENDOR" }));
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.sessions).toEqual([{ userId: "u1", emergency: false }]);
    expect(h.cookie?.maxAge).toBe(43200);
    expect(h.retired).toEqual([]);
  });
});

describe("passkey sign-in for a user linked to Captivo ID", () => {
  it("is refused with use_captivo; no session; credentials retired; the refusal audited", async () => {
    h.linked = true;
    h.key = key(user({ centerRole: "MEMBER" }));
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "use_captivo" });
    expect(h.sessions).toEqual([]);
    expect(h.retired).toEqual(["u1"]);
    expect(h.audits.map((a) => a.action)).toEqual(["auth.sign_in_failed"]);
  });

  it("an owner's ordinary passkey is refused too", async () => {
    h.linked = true;
    h.key = key(user({ centerRole: "OWNER" }));
    expect((await call()).status).toBe(403);
  });

  it("an owner's emergency passkey opens a marked one-hour session, audited and mailed to the owners", async () => {
    h.linked = true;
    h.key = key(user({ centerRole: "OWNER" }), { emergency: true });
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, emergency: true });
    expect(h.sessions).toEqual([{ userId: "u1", emergency: true }]);
    expect(h.cookie?.maxAge).toBe(3600);
    expect(h.audits.map((a) => a.action)).toContain("auth.emergency_sign_in");
    expect(h.mails).toEqual(["used"]);
    expect(h.retired).toEqual([]);
  });

  it("an emergency passkey of someone no longer an owner is refused", async () => {
    h.linked = true;
    h.key = key(user({ centerRole: "ADMIN" }), { emergency: true });
    expect((await call()).status).toBe(403);
    expect(h.sessions).toEqual([]);
  });
});
