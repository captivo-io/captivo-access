import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type CryptoKey } from "jose";

// The back-channel receiver end to end with the database mocked: the token's
// checks, the replay cache, which sign-ins end (by sid, by sub), what ending
// them does, and the self-hosted answer.

type Row = { id: string; tokenHash: string; userId: string; idp: string | null; idpIssuer: string | null; idpSub: string | null; idpSid: string | null; mobile?: boolean; mobileVia?: string | null };
const h = vi.hoisted(() => ({
  rows: [] as Row[],
  used: new Set<string>(),
  oidc: null as null | { enabled: boolean; issuer: string; clientId: string },
  revoked: [] as Array<{ sel: unknown; reason: string }>,
  audits: [] as Array<{ action: string; summary: string; targetId?: string; metadata?: unknown }>,
  jwks: { keys: [] as unknown[] },
  ownJwks: { keys: [] as unknown[] },
}));

vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (f: unknown) => f }));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => "acme" }));
vi.mock("@/lib/auth/oidc", () => ({
  IDP_TIMEOUT_MS: 1000,
  discover: async (issuer: string) =>
    issuer.startsWith("https://id.")
      ? { issuer: "https://id.captivo.test", jwks_uri: "https://id.captivo.test/jwks" }
      : { issuer: "https://login.acme.test/", jwks_uri: "https://login.acme.test/keys" },
}));
vi.mock("@/lib/net/guarded-fetch", () => ({
  tenantFetch: async () => new Response(JSON.stringify(h.ownJwks), { headers: { "content-type": "application/json" } }),
}));
vi.mock("@/lib/gateway/ticket-revoke", () => ({ revokeTickets: async (sel: unknown, reason: string) => { h.revoked.push({ sel, reason }); } }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async (a: { action: string; summary: string }) => { h.audits.push(a); } }));
vi.mock("@/lib/db", () => {
  const match = (r: Row, w: Record<string, unknown>) => Object.entries(w).every(([k, v]) => (r as Record<string, unknown>)[k] === v);
  return {
    db: {
      oidcConfig: { findUnique: async () => h.oidc },
      logoutTokenUse: {
        deleteMany: async () => ({ count: 0 }),
        createMany: async (q: { data: Array<{ key: string }> }) => {
          const k = q.data[0].key;
          if (h.used.has(k)) return { count: 0 };
          h.used.add(k);
          return { count: 1 };
        },
      },
      session: {
        findMany: async (q: { where: Record<string, unknown> }) => h.rows.filter((r) => match(r, q.where)).map((r) => ({ ...r, user: { email: `${r.userId}@acme.test` } })),
        deleteMany: async (q: { where: { id: { in: string[] } } }) => {
          const before = h.rows.length;
          h.rows = h.rows.filter((r) => !q.where.id.in.includes(r.id));
          return { count: before - h.rows.length };
        },
      },
    },
  };
});

import { POST } from "./route";

const ISS = "https://id.captivo.test";
const EVENT = { "http://schemas.openid.net/event/backchannel-logout": {} };
let key: CryptoKey;
let otherKey: CryptoKey;
let ownKey: CryptoKey;

beforeAll(async () => {
  const kp = await generateKeyPair("ES256");
  key = kp.privateKey;
  const pub: JWK = { ...(await exportJWK(kp.publicKey)), kid: "id-1", alg: "ES256", use: "sig" };
  h.jwks = { keys: [pub] };
  otherKey = (await generateKeyPair("ES256")).privateKey;
  const own = await generateKeyPair("RS256");
  ownKey = own.privateKey;
  h.ownJwks = { keys: [{ ...(await exportJWK(own.publicKey)), kid: "own-1", alg: "RS256", use: "sig" }] };
  vi.stubGlobal("fetch", async (url: string | URL) => {
    if (String(url) === `${ISS}/jwks`) return new Response(JSON.stringify(h.jwks), { headers: { "content-type": "application/json" } });
    throw new Error(`unexpected fetch ${String(url)}`);
  });
});

function cloud() {
  vi.stubEnv("CAPTIVO_DEPLOYMENT", "saas");
  vi.stubEnv("CAPTIVO_ID_ISSUER", ISS);
  vi.stubEnv("CAPTIVO_ID_CLIENT_ID", "captivo-access");
  vi.stubEnv("CAPTIVO_ID_CLIENT_SECRET", "s3cret");
}

const row = (id: string, sub: string, sid: string | null, extra: Partial<Row> = {}): Row => ({
  id, tokenHash: `hash-${id}`, userId: `u-${sub}`, idp: "captivo_id", idpIssuer: ISS, idpSub: sub, idpSid: sid, ...extra,
});

async function token(claims: Record<string, unknown> = {}, opts: { key?: CryptoKey; kid?: string; alg?: string; typ?: string | null; iat?: number } = {}) {
  const base: Record<string, unknown> = { sub: "acct-1", sid: "sid-A", events: EVENT, jti: crypto.randomUUID(), ...claims };
  for (const k of Object.keys(base)) if (base[k] === undefined) delete base[k];
  const header: Record<string, string> = { alg: opts.alg ?? "ES256", kid: opts.kid ?? "id-1" };
  if (opts.typ !== null) header.typ = opts.typ ?? "logout+jwt";
  const iat = opts.iat ?? Math.floor(Date.now() / 1000);
  return new SignJWT(base)
    .setProtectedHeader(header as { alg: string })
    .setIssuer((claims.iss as string) ?? ISS)
    .setAudience((claims.aud as string) ?? "captivo-access")
    .setIssuedAt(iat)
    .setExpirationTime(iat + 120)
    .sign(opts.key ?? key);
}

function send(logoutToken: string | null, contentType = "application/x-www-form-urlencoded") {
  const body = logoutToken === null ? "" : new URLSearchParams({ logout_token: logoutToken }).toString();
  return POST(new Request("https://acme.cloud.captivo.test/api/auth/oidc/backchannel", { method: "POST", headers: { "content-type": contentType }, body }));
}

beforeEach(() => {
  h.rows = [row("s1", "acct-1", "sid-A"), row("s2", "acct-1", "sid-B"), row("s3", "acct-2", "sid-C")];
  h.used = new Set(); h.oidc = null; h.revoked = []; h.audits = [];
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/auth/oidc/backchannel", () => {
  it("ends only the sign-in with that sid, as signing out does, and says so in the audit log", async () => {
    cloud();
    const res = await send(await token());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(h.rows.map((r) => r.id)).toEqual(["s2", "s3"]);
    expect(h.revoked).toEqual([{ sel: { signInIds: ["s1"], tokenHashes: ["hash-s1"] }, reason: "signed_out" }]);
    expect(h.audits).toEqual([expect.objectContaining({ action: "auth.signed_out_at_idp", summary: "Signed out at Captivo ID", targetId: "u-acct-1" })]);
  });

  it("the app sign-in made on that device (handed the same Captivo ID session) ends with it", async () => {
    cloud();
    h.rows.push(row("app1", "acct-1", "sid-A", { mobile: true, mobileVia: "captivo_id" }), row("app2", "acct-1", "sid-B", { mobile: true, mobileVia: "captivo_id" }));
    expect((await send(await token())).status).toBe(200);
    expect(h.rows.map((r) => r.id).sort()).toEqual(["app2", "s2", "s3"]);
    expect(h.revoked[0]).toEqual({ sel: { signInIds: ["s1", "app1"], tokenHashes: ["hash-s1", "hash-app1"] }, reason: "signed_out" });
  });

  it("a token with sub only ends every sign-in of that person from this provider", async () => {
    cloud();
    h.rows.push(row("s4", "acct-1", null, { idp: "oidc", idpIssuer: "https://login.acme.test/" }));
    const res = await send(await token({ sid: undefined }));
    expect(res.status).toBe(200);
    expect(h.rows.map((r) => r.id).sort()).toEqual(["s3", "s4"]);
  });

  it("a sid that matches nothing (already signed out) is still 200 and ends nothing", async () => {
    cloud();
    const res = await send(await token({ sid: "sid-gone" }));
    expect(res.status).toBe(200);
    expect(h.rows).toHaveLength(3);
    expect(h.revoked).toEqual([]);
  });

  it("a sid of another person's sign-in does not end it when the sub differs", async () => {
    cloud();
    const res = await send(await token({ sub: "acct-2", sid: "sid-A" }));
    expect(res.status).toBe(200);
    expect(h.rows).toHaveLength(3);
  });

  const refused: Array<[string, () => Promise<Response>]> = [
    ["a bad signature", async () => send(await token({}, { key: otherKey }))],
    ["the wrong audience", async () => send(await token({ aud: "captivo-portal" }))],
    ["the wrong issuer", async () => send(await token({ iss: "https://evil.test" }))],
    ["a stale iat", async () => send(await token({}, { iat: Math.floor(Date.now() / 1000) - 3600 }))],
    ["an iat in the future", async () => send(await token({}, { iat: Math.floor(Date.now() / 1000) + 600 }))],
    ["neither sid nor sub", async () => send(await token({ sid: undefined, sub: undefined }))],
    ["a nonce", async () => send(await token({ nonce: "n" }))],
    ["no back-channel event", async () => send(await token({ events: { "http://example.test/other": {} } }))],
    ["an event that is not an object", async () => send(await token({ events: { "http://schemas.openid.net/event/backchannel-logout": "yes" } }))],
    ["no jti", async () => send(await token({ jti: undefined }))],
    ["an ID token's typ", async () => send(await token({}, { typ: "at+jwt" }))],
    ["an unsigned token", async () => send("eyJhbGciOiJub25lIn0.eyJpc3MiOiJodHRwczovL2lkLmNhcHRpdm8udGVzdCJ9.")],
    ["no token", async () => send(null)],
    ["a JSON body", async () => send(await token(), "application/json")],
  ];
  for (const [what, call] of refused) {
    it(`refuses ${what} with 400 and ends nothing`, async () => {
      cloud();
      const res = await call();
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "invalid_request" });
      expect(h.rows).toHaveLength(3);
      expect(h.revoked).toEqual([]);
    });
  }

  it("accepts a token without typ (older providers)", async () => {
    cloud();
    expect((await send(await token({}, { typ: null }))).status).toBe(200);
  });

  it("refuses the same token sent twice", async () => {
    cloud();
    const t = await token();
    expect((await send(t)).status).toBe(200);
    h.rows.push(row("s1", "acct-1", "sid-A"));
    const again = await send(t);
    expect(again.status).toBe(400);
    expect(h.rows.map((r) => r.id)).toContain("s1");
  });

  it("is not there on a self-hosted console without its own provider", async () => {
    vi.stubEnv("CAPTIVO_DEPLOYMENT", "selfhost");
    vi.stubEnv("CAPTIVO_ID_ISSUER", ISS);
    vi.stubEnv("CAPTIVO_ID_CLIENT_ID", "captivo-access");
    vi.stubEnv("CAPTIVO_ID_CLIENT_SECRET", "s3cret");
    const res = await send(await token());
    expect(res.status).toBe(404);
    expect(h.rows).toHaveLength(3);
  });

  it("self-hosted: a Captivo ID token is not accepted, the workspace's own provider's is", async () => {
    vi.stubEnv("CAPTIVO_DEPLOYMENT", "selfhost");
    h.oidc = { enabled: true, issuer: "https://login.acme.test", clientId: "access-at-acme" };
    h.rows.push(row("o1", "okta-9", "okta-sid", { idp: "oidc", idpIssuer: "https://login.acme.test/" }));
    expect((await send(await token())).status).toBe(400);
    const own = await token({ iss: "https://login.acme.test/", aud: "access-at-acme", sub: "okta-9", sid: "okta-sid" }, { key: ownKey, kid: "own-1", alg: "RS256" });
    const res = await send(own);
    expect(res.status).toBe(200);
    expect(h.rows.map((r) => r.id)).not.toContain("o1");
    expect(h.audits[0]).toEqual(expect.objectContaining({ summary: "Signed out at login.acme.test" }));
  });

  it("the workspace's own provider's token must name the workspace's client", async () => {
    vi.stubEnv("CAPTIVO_DEPLOYMENT", "selfhost");
    h.oidc = { enabled: true, issuer: "https://login.acme.test", clientId: "access-at-acme" };
    const own = await token({ iss: "https://login.acme.test/", aud: "captivo-access" }, { key: ownKey, kid: "own-1", alg: "RS256" });
    expect((await send(own)).status).toBe(400);
  });
});
