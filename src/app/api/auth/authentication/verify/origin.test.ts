// A passkey assertion counts only when it was made on the console's own origin.
// The signature check is the real one; the authenticator is a key pair here.
import crypto from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const RP = "access.example.com";
const challenge = crypto.randomBytes(32).toString("base64url");
const h = vi.hoisted(() => ({ fresh: true, key: null as unknown, sessions: 0 }));

vi.mock("@/lib/tenant/request", () => ({ withTenantRoute: (f: unknown) => f }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: () => true }));
vi.mock("@/lib/auth/challenge", () => ({ readChallenge: async () => challenge, clearChallenge: async () => {}, spendChallenge: () => h.fresh }));
vi.mock("@/lib/policy/session-policy", () => ({ getSessionPolicy: async () => ({ requireSecondFactor: false }) }));
vi.mock("@/lib/directory/sync", () => ({ syncUserAtLogin: async () => ({ deprovisioned: false }) }));
vi.mock("@/lib/db", () => ({ db: { passkey: { findFirst: async () => h.key, update: async () => ({}) } } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: () => {} }) }));
vi.mock("@/lib/auth/session", () => ({
  SESSION_COOKIE: "ca_session",
  createSession: async () => { h.sessions++; return "tok"; },
  sessionCookieMaxAgeSeconds: async () => 60,
  sessionCookieSetOptions: async () => ({}),
}));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async () => {} }));
vi.mock("@/lib/auth/local-sign-in", () => ({ userLinkedNow: async () => false, retireLocalSignIn: async () => ({}), mailOwnersAboutEmergency: async () => {} }));

import { POST } from "./route";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = publicKey.export({ format: "jwk" });
const cose = Buffer.concat([
  Buffer.from([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 0x20]), Buffer.from(jwk.x!, "base64url"),
  Buffer.from([0x22, 0x58, 0x20]), Buffer.from(jwk.y!, "base64url"),
]);
const sha = (b: crypto.BinaryLike) => crypto.createHash("sha256").update(b).digest();

/** Signs in with an assertion made on `origin`, sent to the console on `host`. */
function signIn(origin: string, host: string) {
  const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }));
  const auth = Buffer.concat([sha(RP), Buffer.from([0x05]), Buffer.alloc(4)]);
  const id = Buffer.from("cred").toString("base64url");
  const response = {
    id, rawId: id, type: "public-key", clientExtensionResults: {},
    response: {
      clientDataJSON: client.toString("base64url"),
      authenticatorData: auth.toString("base64url"),
      signature: crypto.sign("sha256", Buffer.concat([auth, sha(client)]), privateKey).toString("base64url"),
    },
  };
  return POST(new NextRequest("http://access-manager:3100/api/auth/authentication/verify", {
    method: "POST", body: JSON.stringify({ response }), headers: { origin, "x-forwarded-host": host, "x-forwarded-proto": "https" },
  }));
}

beforeEach(() => {
  h.sessions = 0;
  h.key = {
    id: "pk1", userId: "u1", credentialId: Buffer.from("cred").toString("base64url"), publicKey: cose, counter: BigInt(0), transports: [], label: "k", emergency: false,
    user: { id: "u1", email: "ada@example.com", role: "ADMIN", status: "ACTIVE", directoryManaged: false },
  };
  vi.stubEnv("WEBAUTHN_RP_ID", RP);
});
afterEach(() => vi.unstubAllEnvs());

describe("where a passkey assertion may come from", () => {
  it("self-hosted: the configured console, not another host under the RP ID", async () => {
    vi.stubEnv("MULTI_TENANT", "");
    vi.stubEnv("MANAGER_PUBLIC_URL", `https://manager.${RP}`);
    expect((await signIn(`https://manager.${RP}`, `manager.${RP}`)).status).toBe(200);
    expect(h.sessions).toBe(1);
    for (const host of [`manager.${RP}`, `wiki.${RP}`]) expect((await signIn(`https://wiki.${RP}`, host)).status).toBe(401);
    expect(h.sessions).toBe(1);
  });

  it("an answer that signed somebody in once does not do it again", async () => {
    vi.stubEnv("MULTI_TENANT", "");
    vi.stubEnv("MANAGER_PUBLIC_URL", `https://manager.${RP}`);
    h.fresh = false;
    expect((await signIn(`https://manager.${RP}`, `manager.${RP}`)).status).toBe(401);
    expect(h.sessions).toBe(0);
    h.fresh = true;
  });

  it("Cloud: the workspace's own console, not an app's or another workspace's", async () => {
    vi.stubEnv("MULTI_TENANT", "1");
    vi.stubEnv("CONSOLE_DOMAIN", RP);
    vi.stubEnv("MANAGER_PUBLIC_URL", `https://platform.${RP}`);
    expect((await signIn(`https://acme.${RP}`, `acme.${RP}`)).status).toBe(200);
    expect((await signIn(`https://platform.${RP}`, `platform.${RP}`)).status).toBe(200);
    expect(h.sessions).toBe(2);
    for (const o of [`https://wiki.acme.${RP}`, `https://other.${RP}`, `https://platform.${RP}`]) expect((await signIn(o, `acme.${RP}`)).status).toBe(401);
    expect(h.sessions).toBe(2);
  });
});
