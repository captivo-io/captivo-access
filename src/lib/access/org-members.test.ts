import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CenterOrgMember } from "@/lib/auth/captivo-id-client";

const state = {
  tenantId: "t1",
  org: "org_acme" as string | null,
  users: [] as Array<{ id: string; email: string }>,
  members: [] as CenterOrgMember[] | null,
  maxUsers: undefined as number | undefined,
  asked: [] as Array<{ org: string; q?: string }>,
  created: [] as unknown[],
};

vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => state.tenantId }));
vi.mock("@/lib/auth/captivo-id-client", () => ({
  fetchOrgMembers: async (org: string, q?: string) => { state.asked.push({ org, q }); return state.members; },
}));
vi.mock("@/lib/tenant/envelope", async () => {
  class LimitError extends Error { constructor(public key: string, public max: number) { super("limit"); } }
  return {
    LimitError,
    assertWithinLimit: async (key: string, n: number) => { if (state.maxUsers !== undefined && n >= state.maxUsers) throw new LimitError(key, state.maxUsers); },
  };
});
vi.mock("@/lib/db", () => ({
  db: {
    tenant: { findUnique: async () => ({ captivoOrgId: state.org }) },
    user: {
      findFirst: async ({ where }: { where: { email: { equals: string } } }) => state.users.find((u) => u.email.toLowerCase() === where.email.equals.toLowerCase()) ?? null,
      count: async () => state.users.length,
      create: async ({ data }: { data: { email: string } }) => { state.created.push(data); const u = { id: `u${state.users.length + 1}`, email: data.email }; state.users.push(u); return { id: u.id }; },
    },
  },
}));

import { emailOfPickId, orgMemberPickId, orgMembersWithoutUser, provisionOrgMember, toPicks } from "./org-members";

const TUGCE: CenterOrgMember = { email: "tugce@vendor.test", name: "Tuğçe G", role: "ADMIN", status: "member" };
const NEW: CenterOrgMember = { email: "new@acme.test", name: null, role: "MEMBER", status: "invited" };

beforeEach(() => {
  state.tenantId = "t1";
  state.org = "org_acme";
  state.users = [{ id: "u_owner", email: "Owner@acme.test" }];
  state.members = [TUGCE, NEW, { email: "owner@acme.test", name: "Owner", role: "OWNER", status: "member" }];
  state.maxUsers = undefined;
  state.asked = [];
  state.created = [];
});

describe("pick ids", () => {
  it("round-trip and reject anything that is not an address", () => {
    expect(emailOfPickId(orgMemberPickId("A@B.test"))).toBe("a@b.test");
    expect(emailOfPickId("org:not-an-email")).toBeNull();
    expect(emailOfPickId("cuid123")).toBeNull();
  });
});

describe("toPicks / orgMembersWithoutUser", () => {
  it("lists the organisation's people who are not users here, with the mapped role and status", async () => {
    const picks = await orgMembersWithoutUser(state.users.map((u) => u.email));
    expect(picks).toEqual([
      { id: "org:tugce@vendor.test", name: "Tuğçe G", email: "tugce@vendor.test", role: "ADMIN", company: null, status: "NOT_SIGNED_IN" },
      { id: "org:new@acme.test", name: "new", email: "new@acme.test", role: "STAFF", company: null, status: "INVITED" },
    ]);
    expect(state.asked).toEqual([{ org: "org_acme", q: undefined }]);
  });

  it("nothing on the platform host, without an organisation, or when the centre does not answer", async () => {
    state.tenantId = "platform";
    expect(await orgMembersWithoutUser([])).toEqual([]);
    state.tenantId = "t1";
    state.org = null;
    expect(await orgMembersWithoutUser([])).toEqual([]);
    state.org = "org_acme";
    state.members = null;
    expect(await orgMembersWithoutUser([])).toEqual([]);
  });

  it("toPicks is case-insensitive on existing addresses", () => {
    expect(toPicks([TUGCE], ["TUGCE@vendor.test"])).toEqual([]);
  });
});

describe("provisionOrgMember", () => {
  it("creates the user as the first sign-in would, after asking the centre for that address", async () => {
    const r = await provisionOrgMember("tugce@vendor.test");
    expect(r).toEqual({ ok: true, userId: "u2", created: true });
    expect(state.created).toEqual([{ email: "tugce@vendor.test", name: "Tuğçe G", role: "ADMIN", centerRole: "ADMIN", status: "ACTIVE" }]);
    expect(state.asked).toEqual([{ org: "org_acme", q: "tugce@vendor.test" }]);
  });

  it("an invited member becomes STAFF with centre role MEMBER", async () => {
    await provisionOrgMember("new@acme.test");
    expect(state.created).toEqual([{ email: "new@acme.test", name: "new", role: "STAFF", centerRole: "MEMBER", status: "ACTIVE" }]);
  });

  it("someone the centre does not list is refused; the browser's word is not enough", async () => {
    expect(await provisionOrgMember("stranger@evil.test")).toEqual({ ok: false, error: "invalid_user" });
    expect(state.created).toEqual([]);
  });

  it("an existing user is returned as is, without asking the centre", async () => {
    expect(await provisionOrgMember("owner@acme.test")).toEqual({ ok: true, userId: "u_owner", created: false });
    expect(state.asked).toEqual([]);
  });

  it("centre down and plan limit", async () => {
    state.members = null;
    expect(await provisionOrgMember("tugce@vendor.test")).toEqual({ ok: false, error: "centre_unavailable" });
    state.members = [TUGCE];
    state.maxUsers = 1;
    expect(await provisionOrgMember("tugce@vendor.test")).toEqual({ ok: false, error: "user_limit" });
    expect(state.created).toEqual([]);
  });
});
