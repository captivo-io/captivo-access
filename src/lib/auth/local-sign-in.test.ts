import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tenant: "t-acme",
  org: "org-1" as string | null,
  oidc: { enabled: true, isPlatform: true } as null | { enabled: boolean; isPlatform: boolean },
  retiredAt: null as Date | null,
  updates: [] as string[],
  audits: [] as string[],
  mails: [] as { to: string | string[]; subject: string }[],
  owners: [{ email: "owner@acme.test" }],
  signIn: null as null | { idp: string | null; reauthAt: Date | null },
  emergencyCount: 0,
}));

vi.mock("@/lib/tenant/context", () => ({ afterCommit: (fn: () => Promise<unknown>) => fn(), currentTenantId: () => h.tenant }));
vi.mock("@/lib/auth/oidc-config", () => ({ getOidcConfig: async () => h.oidc }));
vi.mock("@/lib/db", () => ({
  db: {
    tenant: { findUnique: async () => ({ captivoOrgId: h.org }) },
    passkey: {
      updateMany: async () => { h.updates.push("passkey"); return { count: 1 }; },
      count: async () => h.emergencyCount,
    },
    totpSecret: { updateMany: async () => { h.updates.push("totp"); return { count: 1 }; } },
    user: {
      updateMany: async () => {
        if (h.retiredAt) return { count: 0 };
        h.retiredAt = new Date();
        return { count: 1 };
      },
      findMany: async () => h.owners,
    },
  },
}));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: async (a: { action: string }) => { h.audits.push(a.action); } }));
vi.mock("@/lib/email/mailer", () => ({
  sendMail: async (m: { to: string | string[]; subject: string }) => { h.mails.push({ to: m.to, subject: m.subject }); return { sent: true }; },
  getAdminEmails: async () => ["admin@acme.test"],
}));
vi.mock("@/lib/mobile/views", () => ({ workspaceView: async () => ({ name: "Acme", slug: "acme", origin: "https://acme.cloud.test" }) }));
vi.mock("./session", () => ({ currentSignIn: async () => h.signIn }));

import { emergencyEnableRefusal, retireLocalSignIn, userLinkedNow, workspaceLinkedNow } from "./local-sign-in";

beforeEach(() => {
  h.tenant = "t-acme"; h.org = "org-1"; h.oidc = { enabled: true, isPlatform: true };
  h.retiredAt = null; h.updates = []; h.audits = []; h.mails = []; h.signIn = null; h.emergencyCount = 0;
  h.owners = [{ email: "owner@acme.test" }];
});

describe("workspaceLinkedNow", () => {
  it("a Cloud workspace of an organisation signing in with Captivo ID", async () => {
    expect(await workspaceLinkedNow()).toBe(true);
  });
  it("self-hosted without Captivo ID: unchanged, nobody is linked", async () => {
    h.tenant = "default"; h.org = null; h.oidc = null;
    expect(await workspaceLinkedNow()).toBe(false);
    expect(await userLinkedNow({ role: "ADMIN", centerRole: null, captivoSub: null })).toBe(false);
  });
  it("a workspace using its own provider", async () => {
    h.oidc = { enabled: true, isPlatform: false };
    expect(await workspaceLinkedNow()).toBe(false);
  });
  it("the platform console", async () => {
    h.tenant = "platform"; h.org = null;
    expect(await userLinkedNow({ role: "PLATFORM", centerRole: null, captivoSub: "acct" })).toBe(false);
  });
  it("vendors without a Captivo account stay local on a linked workspace", async () => {
    expect(await userLinkedNow({ role: "VENDOR", centerRole: null, captivoSub: null })).toBe(false);
    expect(await userLinkedNow({ role: "STAFF", centerRole: "MEMBER", captivoSub: null })).toBe(true);
  });
});

describe("retireLocalSignIn", () => {
  const ada = { id: "u1", email: "ada@acme.test", name: "Ada" };
  it("disables passkeys and recovery, audits, and mails the person and the owners, once", async () => {
    expect(await retireLocalSignIn(ada, { ip: "203.0.113.9", via: "passkey" })).toEqual({ first: true });
    expect(h.updates).toEqual(["passkey", "totp"]);
    expect(h.audits).toEqual(["auth.local_sign_in_disabled"]);
    expect(h.mails.map((m) => m.to)).toEqual(["ada@acme.test", ["owner@acme.test"]]);

    expect(await retireLocalSignIn(ada, { ip: null, via: "passkey" })).toEqual({ first: false });
    expect(h.audits).toHaveLength(1);
    expect(h.mails).toHaveLength(2);
  });
  it("does not mail an owner about themselves twice", async () => {
    h.owners = [{ email: "ada@acme.test" }];
    await retireLocalSignIn(ada, { ip: null, via: "recovery" });
    expect(h.mails.map((m) => m.to)).toEqual(["ada@acme.test"]);
  });
});

describe("emergencyEnableRefusal", () => {
  const now = new Date();
  it("owners only", async () => {
    h.signIn = { idp: "captivo_id", reauthAt: now };
    expect(await emergencyEnableRefusal({ id: "u1", centerRole: "ADMIN" }, now)).toBe("owners_only");
  });
  it("needs a fresh Captivo ID sign-in on this session", async () => {
    expect(await emergencyEnableRefusal({ id: "u1", centerRole: "OWNER" }, now)).toBe("reauth_required");
    h.signIn = { idp: "captivo_id", reauthAt: null };
    expect(await emergencyEnableRefusal({ id: "u1", centerRole: "OWNER" }, now)).toBe("reauth_required");
    h.signIn = { idp: null, reauthAt: now };
    expect(await emergencyEnableRefusal({ id: "u1", centerRole: "OWNER" }, now)).toBe("reauth_required");
  });
  it("at most two", async () => {
    h.signIn = { idp: "captivo_id", reauthAt: now };
    h.emergencyCount = 1;
    expect(await emergencyEnableRefusal({ id: "u1", centerRole: "OWNER" }, now)).toBeNull();
    h.emergencyCount = 2;
    expect(await emergencyEnableRefusal({ id: "u1", centerRole: "OWNER" }, now)).toBe("emergency_limit");
  });
});
