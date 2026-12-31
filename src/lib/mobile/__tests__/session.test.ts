import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, vi } from "vitest";

type Row = { id: string; userId: string; tokenHash: string; mobile: boolean; mobileChallenge: string | null; mobileVia?: string | null; idp?: string | null; idpSid?: string | null; expiresAt: Date; lastSeenAt: Date; user: { id: string; status: string; role: string } };
let rows: Row[] = [];
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const match = (r: Row, w: Record<string, unknown>) =>
  Object.entries(w).every(([k, v]) => {
    const val = (r as Record<string, unknown>)[k];
    if (v && typeof v === "object" && "not" in (v as object)) return val !== (v as { not: unknown }).not;
    return val === v;
  });

vi.mock("@/lib/db", () => ({
  db: {
    session: {
      create: vi.fn(async ({ data }: { data: Row }) => { rows.push({ ...data, id: `s${rows.length + 1}`, lastSeenAt: new Date(), user: { id: data.userId, status: "ACTIVE", role: "ADMIN" } }); }),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => rows.find((r) => match(r, where)) ?? null),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = rows.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      update: vi.fn(async () => ({})),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const before = rows.length;
        rows = rows.filter((r) => !match(r, where));
        return { count: before - rows.length };
      }),
    },
  },
}));

import { issueMobileCode, redeemMobileCode, mobileSessionFromRequest, reachableFrom } from "../session";

const CAPTIVO = { idp: "captivo_id", idpIssuer: "https://id.example", idpSub: "acc_1", idpSid: "sid_phone" };
const LOCAL = { idp: null, idpIssuer: null, idpSub: null, idpSid: null };

const verifier = "v".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const bearer = (t: string) => new Request("https://acme.cloud.example/api/mobile/me", { headers: { authorization: `Bearer ${t}` } });

beforeEach(() => { rows = []; });

describe("app sign-in codes and tokens", () => {
  it("a code is redeemed once, for a token that is not the code", async () => {
    const code = await issueMobileCode("u1", challenge, { amr: ["mfa"], from: CAPTIVO });
    const first = await redeemMobileCode(code, verifier, "iPhone");
    expect(first?.userId).toBe("u1");
    expect(first?.token).not.toBe(code);
    expect(await redeemMobileCode(code, verifier)).toBeNull();
    expect(rows).toHaveLength(1);
    expect(rows[0].mobileChallenge).toBeNull();
    expect(rows[0].tokenHash).toBe(sha(first!.token));
    expect(rows[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
  });

  it("a wrong verifier burns the code", async () => {
    const code = await issueMobileCode("u1", challenge, { amr: [], from: LOCAL });
    expect(await redeemMobileCode(code, "w".repeat(64))).toBeNull();
    expect(rows).toHaveLength(0);
    expect(await redeemMobileCode(code, verifier)).toBeNull();
  });

  it("an expired code is refused", async () => {
    const code = await issueMobileCode("u1", challenge, { amr: [], from: LOCAL });
    rows[0].expiresAt = new Date(Date.now() - 1000);
    expect(await redeemMobileCode(code, verifier)).toBeNull();
  });

  it("the code itself is never a bearer, the token is", async () => {
    const code = await issueMobileCode("u1", challenge, { amr: [], from: LOCAL });
    expect(await mobileSessionFromRequest(bearer(code))).toBeNull();
    const { token } = (await redeemMobileCode(code, verifier))!;
    expect((await mobileSessionFromRequest(bearer(token)))?.user.id).toBe("u1");
  });

  it("a console cookie token is not a bearer", async () => {
    const web = "c".repeat(43);
    rows.push({ id: "w1", userId: "u1", tokenHash: sha(web), mobile: false, mobileChallenge: null, expiresAt: new Date(Date.now() + 3600e3), lastSeenAt: new Date(), user: { id: "u1", status: "ACTIVE", role: "ADMIN" } });
    expect(await mobileSessionFromRequest(bearer(web))).toBeNull();
  });

  it("the app's sign-in keeps the provider session it was handed from, so a back-channel logout naming it ends the app too", async () => {
    const code = await issueMobileCode("u1", challenge, { amr: ["mfa"], from: CAPTIVO });
    await redeemMobileCode(code, verifier, "iPhone");
    expect(rows[0]).toMatchObject({ mobileVia: "captivo_id", idp: "captivo_id", idpIssuer: "https://id.example", idpSub: "acc_1", idpSid: "sid_phone" });
    const local = await issueMobileCode("u1", challenge, { amr: ["passkey"], from: LOCAL });
    await redeemMobileCode(local, verifier);
    expect(rows[1]).toMatchObject({ mobileVia: "local", idp: null, idpSid: null });
  });

  it("an app sign-in from before 2.95.0, or a Captivo ID one without its sid, opens nothing", async () => {
    const legacy = "l".repeat(43);
    rows.push({ id: "old", userId: "u1", tokenHash: sha(legacy), mobile: true, mobileChallenge: null, mobileVia: null, expiresAt: new Date(Date.now() + 3600e3), lastSeenAt: new Date(), user: { id: "u1", status: "ACTIVE", role: "ADMIN" } });
    expect(await mobileSessionFromRequest(bearer(legacy))).toBeNull();
    const noSid = "n".repeat(43);
    rows.push({ id: "nosid", userId: "u1", tokenHash: sha(noSid), mobile: true, mobileChallenge: null, mobileVia: "captivo_id", idp: "captivo_id", idpSid: null, expiresAt: new Date(Date.now() + 3600e3), lastSeenAt: new Date(), user: { id: "u1", status: "ACTIVE", role: "ADMIN" } });
    expect(await mobileSessionFromRequest(bearer(noSid))).toBeNull();
    expect(reachableFrom(CAPTIVO)).toBe(true);
    expect(reachableFrom(LOCAL)).toBe(true);
    expect(reachableFrom({ ...CAPTIVO, idpSid: null })).toBe(false);
    expect(reachableFrom({ ...CAPTIVO, idp: "oidc", idpSid: null })).toBe(true);
  });

  it("a token of the support user opens nothing", async () => {
    const code = await issueMobileCode("u1", challenge, { amr: [], from: LOCAL });
    const { token } = (await redeemMobileCode(code, verifier))!;
    Object.assign(rows[0].user, { email: "platform-support@captivo.local" });
    expect(await mobileSessionFromRequest(bearer(token))).toBeNull();
  });

  it("a disabled person's token stops working", async () => {
    const code = await issueMobileCode("u1", challenge, { amr: [], from: LOCAL });
    const { token } = (await redeemMobileCode(code, verifier))!;
    rows[0].user.status = "DISABLED";
    expect(await mobileSessionFromRequest(bearer(token))).toBeNull();
  });
});
