import { describe, it, expect, vi, beforeEach } from "vitest";

// syncUserAtLogin with several directories: which one decides, and the rule
// that a person is deprovisioned only on a definitive "absent" everywhere.

const dirs = { value: [] as unknown[] };
const userRow = { value: { directoryLastVerifiedAt: null as Date | null, directoryId: null as string | null } };
const resolve = vi.fn();
const mappingsFor = vi.fn();
const audit = vi.fn();
const updates: unknown[] = [];
const notifications: unknown[] = [];

vi.mock("@/lib/directory/config", () => ({ listDirectories: async () => dirs.value, getDirectoryBindPassword: async () => "pw" }));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => "t1" }));
vi.mock("@/lib/connector/dataplane", () => ({ resolveDirectoryUser: (...a: unknown[]) => resolve(...a), directoryResolveTimeoutMs: () => 4000 }));
vi.mock("@/lib/directory/mappings", () => ({ listGroupMappingsLite: (id: string) => mappingsFor(id) }));
vi.mock("@/lib/audit/append", () => ({ appendAuditEvents: (e: unknown) => audit(e) }));
vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: async () => userRow.value,
      update: async (a: unknown) => { updates.push(a); return {}; },
    },
    accessGrant: { findMany: async () => [], create: (a: unknown) => a, updateMany: (a: unknown) => a },
    notification: { findFirst: async () => null, create: async (a: unknown) => { notifications.push(a); return {}; } },
    $transaction: async (ops: unknown[]) => { updates.push(...ops); return ops; },
  },
}));

const DIR = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: `${id}.local`, enabled: true, domain: `${id}.local`, netbiosName: "", upnSuffixes: [], emailDomains: [], userAttribute: "mail", priority: 100,
  host: `dc.${id}.local`, port: 636, security: "LDAPS", insecureSkipVerify: false, caCertPem: "", baseDN: `DC=${id},DC=local`, bindDN: "svc", hasBindPassword: true,
  resetUsername: "", resetKeys: [], lastTestedAt: null, lastTestOk: null, lastTestDetail: null,
  connectors: [{ id: `conn-${id}`, name: id, status: "ONLINE", online: true, version: "2.91.8", vaultPublicKey: null, priority: 0 }],
  ...over,
});
const ADMINS = { kind: "ROLE", groupDN: "Domain Admins", role: "ADMIN", enabled: true };
const user = { id: "u1", email: "jdoe@x.com", role: "STAFF" as const, directoryManaged: true };
const paths = () => audit.mock.calls.map(([e]) => (e as { path: string }[])[0].path);
const answer = (by: Record<string, unknown>) => resolve.mockImplementation(async (b: { connectorId: string }) => by[b.connectorId.replace("conn-", "")]);

describe("syncUserAtLogin across directories", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updates.length = 0;
    notifications.length = 0;
    userRow.value = { directoryLastVerifiedAt: null, directoryId: null };
    dirs.value = [DIR("acme"), DIR("css")];
    mappingsFor.mockImplementation(async (id: string) => (id === "acme" ? [ADMINS] : []));
  });

  it("deprovisions only when every enabled directory says the user is not there", async () => {
    answer({ acme: { found: false }, css: { found: false } });
    const { syncUserAtLogin } = await import("./sync");
    expect(await syncUserAtLogin(user)).toEqual({ deprovisioned: true });
    expect(paths()).toEqual(["directory.deprovision"]);
  });

  it("does not deprovision while one directory could not be asked, and says so", async () => {
    userRow.value.directoryId = "acme";
    answer({ acme: { found: false }, css: { found: false, error: "connector offline" } });
    const { syncUserAtLogin } = await import("./sync");
    expect(await syncUserAtLogin(user)).toEqual({ deprovisioned: false });
    expect(paths()).toEqual(["directory.unresolved"]);
    expect(updates).toEqual([]);
  });

  it("changes nothing for a user found in two directories, and tells the admins", async () => {
    answer({ acme: { found: true, memberOf: [] }, css: { found: true, memberOf: [] } });
    const { syncUserAtLogin } = await import("./sync");
    expect(await syncUserAtLogin(user)).toEqual({ deprovisioned: false });
    expect(paths()).toEqual(["directory.ambiguous"]);
    expect(updates).toEqual([]);
    expect(notifications).toHaveLength(1);
  });

  it("matches groups only against the mappings of the directory that knows the user", async () => {
    // "Domain Admins" is mapped in acme only; css's group of the same name grants nothing.
    answer({ acme: { found: false }, css: { found: true, memberOf: ["CN=Domain Admins,CN=Users,DC=css,DC=lab"] } });
    const { syncUserAtLogin } = await import("./sync");
    expect(await syncUserAtLogin(user)).toEqual({ deprovisioned: true });
    expect(mappingsFor).toHaveBeenCalledWith("css");
    expect(mappingsFor).not.toHaveBeenCalledWith("acme");
  });

  it("binds a newly provisioned user to their directory, and moves them when it changes", async () => {
    answer({ acme: { found: true, memberOf: ["CN=Domain Admins,CN=Users,DC=acme,DC=local"] }, css: { found: false } });
    const { syncUserAtLogin } = await import("./sync");
    expect(await syncUserAtLogin(user)).toEqual({ deprovisioned: false });
    expect(updates[0]).toMatchObject({ data: { directoryId: "acme", role: "ADMIN", directoryManaged: true } });
    expect(paths()).toEqual(["directory.bind", "directory.provision"]);

    vi.clearAllMocks();
    updates.length = 0;
    userRow.value.directoryId = "css";
    answer({ acme: { found: true, memberOf: ["CN=Domain Admins,CN=Users,DC=acme,DC=local"] }, css: { found: false } });
    await syncUserAtLogin({ ...user, role: "ADMIN" });
    expect(paths()).toEqual(["directory.move"]);
  });

  it("asks a directory through its own connectors only", async () => {
    answer({ acme: { found: false }, css: { found: false } });
    const { syncUserAtLogin } = await import("./sync");
    await syncUserAtLogin(user);
    const calls = resolve.mock.calls.map(([b]) => b as { connectorId: string; host: string; tenantId: string });
    expect(calls.find((b) => b.host === "dc.acme.local")).toMatchObject({ connectorId: "conn-acme", tenantId: "t1" });
    expect(calls.find((b) => b.host === "dc.css.local")).toMatchObject({ connectorId: "conn-css" });
  });

  it("never reconciles the Captivo Support account", async () => {
    const { syncUserAtLogin } = await import("./sync");
    const { SUPPORT_USER_EMAIL } = await import("@/lib/support/session");
    expect(await syncUserAtLogin({ ...user, email: SUPPORT_USER_EMAIL })).toEqual({ deprovisioned: false });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("leaves a local user alone when no directory knows them", async () => {
    answer({ acme: { found: false }, css: { found: false } });
    const { syncUserAtLogin } = await import("./sync");
    expect(await syncUserAtLogin({ ...user, directoryManaged: false })).toEqual({ deprovisioned: false });
    expect(paths()).toEqual([]);
  });
});
