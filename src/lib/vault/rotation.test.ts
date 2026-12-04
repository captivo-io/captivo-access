import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction: vi.fn() }));
vi.mock("@/lib/connector/history", () => ({ recordConnectorEvent: vi.fn() }));
vi.mock("@/lib/mobile/push", () => ({ pushToCapability: vi.fn() }));
vi.mock("@/lib/tenant/console-url", () => ({ consoleBaseUrl: async () => "" }));

import { acceptPrepared, CHOOSE_DIRECTORY, canRotate, directoryForCredential, isDbMethod, rotationMinConnector, nativeBlocksRotation, nextScheduled, planJob, retryDelayMs, rotationMethod, runJob, windowsAccountOf, type RotationJob } from "./rotation";
import { planCopy } from "./reconcile-reshare";

const SEAL = (n: number) => "cv1:" + Buffer.alloc(60, n).toString("base64");
const conn = (id: string, over: Partial<{ status: string; version: string | null; vaultPublicKey: string | null }> = {}) => ({ id, name: id.toUpperCase(), status: "ONLINE", version: "2.45.0", vaultPublicKey: `k-${id}`, ...over });
const NOW = new Date("2026-11-21T12:00:00Z");

function row(over: Record<string, unknown> = {}) {
  return {
    id: "vc1", secret: SEAL(1), sealedTo: "k-a", extraSeals: { "k-b": SEAL(2) }, protocol: "SSH", secretKind: "PASSWORD",
    targetHost: "10.0.0.7", targetPort: 22, username: "alice", guacParams: null,
    rotateAfterSession: true, rotateEveryDays: null, rotateVerifyDaily: false, rotateDueAt: new Date(NOW.getTime() - 1000), rotatedAt: null, verifiedAt: null,
    rotationFailures: 0, pendingSeals: null, sshHostKey: null, reconcileUsername: null, reconcileKind: null, reconcileSeals: null,
    site: { id: "s1", name: "Build", connector: conn("a"), connectorGroup: { members: [{ connector: conn("a") }, { connector: conn("b", { version: "2.44.0" }) }] } },
    ...over,
  } as never;
}

describe("rotationMethod", () => {
  it("changes Redis and MongoDB passwords from 2.78.0 on, as a database account", () => {
    expect(isDbMethod("redis")).toBe(true);
    expect(isDbMethod("mongodb")).toBe(true);
    expect(rotationMinConnector("redis")).toBe("2.78.0");
    expect(rotationMinConnector("mongodb")).toBe("2.78.0");
    expect(canRotate({ status: "ONLINE", version: "2.77.0" }, "redis")).toBe(false);
    expect(canRotate({ status: "ONLINE", version: "2.78.0" }, "mongodb")).toBe(true);
  });

  it("rotates SSH passwords and directory accounts over an encrypted connection only", () => {
    expect(rotationMethod({ protocol: "SSH", secretKind: "PASSWORD" }, null)).toEqual({ method: "linux" });
    expect(rotationMethod({ protocol: "SSH", secretKind: "KEY" }, null)).toHaveProperty("unsupported");
    expect(rotationMethod({ protocol: "VNC", secretKind: "PASSWORD" }, null)).toHaveProperty("unsupported");
    const dir = { enabled: true, host: "dc1", port: 636, security: "LDAPS", caCertPem: "", insecureSkipVerify: false, baseDN: "DC=x", resetUsername: "", resetSeals: null };
    const ad = { protocol: "RDP", secretKind: "PASSWORD", username: "CORP\\bob" };
    expect(rotationMethod(ad, dir)).toEqual({ method: "ad" });
    expect(rotationMethod(ad, { ...dir, security: "PLAIN" })).toHaveProperty("unsupported");
    expect(rotationMethod(ad, null)).toHaveProperty("unsupported");
    // A local account of the server needs no directory.
    expect(rotationMethod({ protocol: "RDP", secretKind: "PASSWORD", username: "Administrator" }, null)).toEqual({ method: "windows" });
    expect(rotationMethod({ protocol: "RDP", secretKind: "PASSWORD", username: "WEB01\\svc", rotationAccount: "local" }, null)).toEqual({ method: "windows" });
    expect(rotationMethod({ protocol: "RDP", secretKind: "PASSWORD", username: "bob", rotationAccount: "domain" }, null)).toHaveProperty("unsupported");
    expect(rotationMethod({ protocol: "POSTGRES", secretKind: "PASSWORD" }, null)).toEqual({ method: "postgres" });
    expect(rotationMethod({ protocol: "MYSQL", secretKind: "PASSWORD" }, null)).toEqual({ method: "mysql" });
    expect(rotationMethod({ protocol: "MSSQL", secretKind: "PASSWORD" }, null)).toEqual({ method: "mssql" });
    expect(rotationMethod({ protocol: "REDIS", secretKind: "PASSWORD" }, null)).toEqual({ method: "redis" });
    expect(rotationMethod({ protocol: "MONGODB", secretKind: "PASSWORD" }, null)).toEqual({ method: "mongodb" });
    expect(rotationMethod({ protocol: "VNC", secretKind: "PASSWORD" }, null)).toHaveProperty("unsupported");
  });
});

describe("windowsAccountOf", () => {
  it("reads whose account it is from the user name unless an admin said", () => {
    expect(windowsAccountOf({ username: "Administrator" })).toEqual({ account: "local", chosen: false });
    expect(windowsAccountOf({ username: ".\\alice" })).toEqual({ account: "local", chosen: false });
    expect(windowsAccountOf({ username: "CORP\\alice" })).toEqual({ account: "domain", chosen: false });
    expect(windowsAccountOf({ username: "alice@corp.example" })).toEqual({ account: "domain", chosen: false });
    expect(windowsAccountOf({ username: "alice", guacParams: { domain: "CORP" } })).toEqual({ account: "domain", chosen: false });
    expect(windowsAccountOf({ username: "CORP\\alice", rotationAccount: "local" })).toEqual({ account: "local", chosen: true });
  });
});

describe("nativeBlocksRotation", () => {
  it("blocks for unrecorded native clients, not for recorded ones", () => {
    expect(nativeBlocksRotation({ nativeRdp: true, nativeSsh: false, recorded: true })).toBe(false);
    expect(nativeBlocksRotation({ nativeRdp: true, nativeSsh: false, recorded: false })).toBe(true);
    expect(nativeBlocksRotation({ nativeRdp: false, nativeSsh: true, recorded: false })).toBe(true);
    expect(nativeBlocksRotation({ nativeRdp: false, nativeSsh: true, recorded: true })).toBe(false);
    expect(nativeBlocksRotation({ nativeRdp: false, nativeSsh: false, recorded: false })).toBe(false);
  });
});

describe("scheduling", () => {
  it("backs off 5 min, 15 min, 1 h, then 6 h", () => {
    expect([1, 2, 3, 4, 9].map(retryDelayMs)).toEqual([300_000, 900_000, 3_600_000, 21_600_000, 21_600_000]);
  });
  it("schedules from the last rotation, never in the past", () => {
    expect(nextScheduled({ rotateEveryDays: null, rotatedAt: NOW }, NOW)).toBeNull();
    expect(nextScheduled({ rotateEveryDays: 30, rotatedAt: NOW }, NOW)?.toISOString()).toBe("2026-12-21T12:00:00.000Z");
    expect(nextScheduled({ rotateEveryDays: 7, rotatedAt: new Date("2026-01-01") }, NOW)).toEqual(NOW);
  });
  it("lets only online connectors on 2.45.0 or later rotate", () => {
    expect(canRotate({ status: "ONLINE", version: "2.45.0" })).toBe(true);
    expect(canRotate({ status: "ONLINE", version: "2.44.1" })).toBe(false);
    expect(canRotate({ status: "OFFLINE", version: "2.45.0" })).toBe(false);
  });
  it("needs 2.54.0 for a database account", () => {
    expect(canRotate({ status: "ONLINE", version: "2.53.0" }, "postgres")).toBe(false);
    expect(canRotate({ status: "ONLINE", version: "2.54.0" }, "mysql")).toBe(true);
    expect(canRotate({ status: "ONLINE", version: "2.53.0" }, "linux")).toBe(true);
    expect(canRotate({ status: "ONLINE", version: "2.55.0" }, "mssql")).toBe(false);
    expect(canRotate({ status: "ONLINE", version: "2.56.0" }, "mssql")).toBe(true);
  });
});

describe("planJob", () => {
  it("has a connector that can rotate do it, sealing the next password to every member", () => {
    const j = planJob(row(), null, NOW) as RotationJob;
    expect(j.op).toBe("apply");
    expect(j.connector.id).toBe("a");
    expect(j.recipients).toEqual(["k-a", "k-b"]);
  });
  it("waits when no connector is new enough, and is quiet when nothing is due", () => {
    const old = row({ site: { id: "s1", name: "Build", connector: conn("a", { version: "2.44.0" }), connectorGroup: null } });
    expect(planJob(old, null, NOW)).toHaveProperty("reason");
    expect(planJob(row({ rotateDueAt: null }), null, NOW)).toBeNull();
  });
  it("plans a database account with how to connect and its reconcile account", () => {
    const db = row({
      protocol: "MYSQL", dbParams: { database: "crm", tls: "disable", caCertPem: null },
      reconcileUsername: "root", reconcileKind: "PASSWORD", reconcileSeals: { "k-a": SEAL(7), "k-b": SEAL(8) },
      site: { id: "s1", name: "CRM", connector: conn("a", { version: "2.54.0" }), connectorGroup: null },
    });
    const j = planJob(db, null, NOW) as RotationJob;
    expect(j.method).toBe("mysql");
    expect(j.db).toEqual({ database: "crm", tls: "disable", caCertPem: "" });
    expect(j.reconcile).toMatchObject({ username: "root", host: j.target.host, port: j.target.port, secretKey: false });
    const old = row({ protocol: "POSTGRES", dbParams: {}, site: { id: "s1", name: "CRM", connector: conn("a", { version: "2.53.0" }), connectorGroup: null } });
    expect(planJob(old, null, NOW)).toMatchObject({ reason: expect.stringContaining("2.54.0") });
  });
  it("picks a connector that holds the pending seal when one is pending", () => {
    const j = planJob(row({ pendingSeals: { "k-b": SEAL(5) }, site: { id: "s1", name: "B", connector: conn("a"), connectorGroup: { members: [{ connector: conn("a") }, { connector: conn("b") }] } } }), null, NOW) as RotationJob;
    expect(j.connector.id).toBe("b");
  });
  it("plans a daily check when only that is due", () => {
    const j = planJob(row({ rotateDueAt: null, rotateVerifyDaily: true, verifiedAt: new Date(NOW.getTime() - 2 * 86_400_000) }), null, NOW) as RotationJob;
    expect(j.op).toBe("verify");
  });
});

describe("runJob", () => {
  const job = () => planJob(row(), null, NOW) as RotationJob;
  it("never starts under a session, or when the data plane cannot say", async () => {
    const call = vi.fn();
    expect(await runJob(job(), async (fn) => fn(), { call, liveSites: async () => new Set(["s1"]) })).toEqual({ kind: "busy" });
    expect(await runJob(job(), async (fn) => fn(), { call, liveSites: async () => null })).toEqual({ kind: "busy" });
    expect(call).not.toHaveBeenCalled();
  });
  it("accepts only a complete set of prepared seals", () => {
    const j = job();
    expect(acceptPrepared(j, { "k-a": SEAL(7) })).toBeNull();
    expect(acceptPrepared(j, { "k-a": SEAL(7), "k-b": "plain" })).toBeNull();
    expect(acceptPrepared(j, { "k-a": SEAL(7), "k-b": SEAL(8), "k-evil": SEAL(9) })).toEqual({ "k-a": SEAL(7), "k-b": SEAL(8) });
  });
});

describe("reconcile account copies", () => {
  it("are given by a member on a rotating release to members without one", () => {
    expect(planCopy({ "k-a": SEAL(1) }, [conn("a"), conn("b"), conn("r", { status: "REVOKED" })])).toEqual({ source: { id: "a", name: "A" }, sourceKey: "k-a", to: { "k-b": { id: "b", name: "B" } }, toKem: {} });
    // A recipient that announced an ML-KEM key gets a cv2 copy; the giver's own key is never named.
    expect(planCopy({ "k-a": SEAL(1) }, [{ ...conn("a"), vaultKemKey: "KEM-A" }, { ...conn("b"), vaultKemKey: "KEM-B" }, conn("c")])?.toKem).toEqual({ "k-b": "KEM-B" });
    expect(planCopy({ "k-a": SEAL(1) }, [conn("a", { version: "2.44.0" }), conn("b")])).toBeNull();
    expect(planCopy({ "k-a": SEAL(1), "k-b": SEAL(2) }, [conn("a"), conn("b")])).toBeNull();
  });
});

describe("several directories", () => {
  const d = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: id, domain: `${id}.local`, netbiosName: id.toUpperCase(), upnSuffixes: [] as string[], enabled: true, host: `dc.${id}.local`, port: 636, security: "LDAPS",
    caCertPem: "", insecureSkipVerify: false, baseDN: `DC=${id},DC=local`, resetUsername: "", resetSeals: null, connectorIds: [] as string[], connectorKeys: [] as string[], ...over,
  });
  const acme = d("acme", { connectorIds: ["a", "b"], connectorKeys: ["k-a", "k-b"] });
  const css = d("css", { domain: "css.lab", netbiosName: "CSS", upnSuffixes: ["css.example"], connectorIds: ["cw"], connectorKeys: ["k-cw"] });

  it("picks the directory: chosen, then by name, then by connectors, then the only one", () => {
    expect(directoryForCredential({ username: "bob", directoryId: "css" }, ["a"], [acme, css])?.id).toBe("css");
    expect(directoryForCredential({ username: "bob@css.example" }, ["a"], [acme, css])?.id).toBe("css");
    expect(directoryForCredential({ username: "ACME\\bob" }, ["cw"], [acme, css])?.id).toBe("acme");
    expect(directoryForCredential({ username: "bob", guacParams: { domain: "CSS" } }, [], [acme, css])?.id).toBe("css");
    // A bare name on Home (acme's connector): DC-Native-RDP.
    expect(directoryForCredential({ username: "bob" }, ["a"], [acme, css])?.id).toBe("acme");
    expect(directoryForCredential({ username: "bob" }, ["x"], [acme])?.id).toBe("acme");
    expect(directoryForCredential({ username: "bob" }, ["x"], [acme, css])).toBeNull();
  });

  it("asks the admin to choose when it cannot tell", () => {
    expect(rotationMethod({ protocol: "RDP", secretKind: "PASSWORD", username: "bob", rotationAccount: "domain" }, null, { directories: true })).toEqual({ unsupported: CHOOSE_DIRECTORY });
  });

  const rdp = (connector: ReturnType<typeof conn>, over: Record<string, unknown> = {}) => row({
    protocol: "RDP", username: "ACME\\svc", rotationAccount: "domain", sealedTo: "k-a", extraSeals: { "k-b": SEAL(2), "k-cw": SEAL(3) },
    site: { id: "s1", name: "DC", connector, connectorGroup: { members: [{ connector: conn("cw") }, { connector: conn("b") }] } }, ...over,
  });

  it("has only a connector bound to the directory change a domain account", () => {
    const j = planJob(rdp(conn("a")), [acme, css], NOW) as RotationJob;
    expect(j.method).toBe("ad");
    expect(j.connector.id).toBe("b");
    expect(j.directory).toMatchObject({ host: "dc.acme.local", domain: "ACME" });
  });

  it("skips with a reason when none of the resource's connectors is bound", () => {
    const solo = rdp(conn("cw"), { extraSeals: null, sealedTo: "k-cw", site: { id: "s1", name: "DC", connector: conn("cw"), connectorGroup: null } });
    expect(planJob(solo, [acme, css], NOW)).toMatchObject({ reason: expect.stringContaining("bound to the directory acme") });
  });

  it("never hands the reset account to a connector outside the binding", () => {
    const leaky = { ...acme, resetUsername: "ACME\\reset", resetSeals: { "k-b": SEAL(7), "k-cw": SEAL(8) } };
    const j = planJob(rdp(conn("a")), [leaky, css], NOW) as RotationJob;
    expect(j.connector.id).toBe("b");
    expect(j.reconcile).toMatchObject({ username: "ACME\\reset", sealed: SEAL(7) });
    // Bound to cw only: cw never gets acme's reset account, even with a stray copy.
    const onlyCw = { ...leaky, connectorIds: ["cw"], connectorKeys: ["k-cw"], resetSeals: { "k-b": SEAL(7) } };
    const k = planJob(rdp(conn("a")), [onlyCw], NOW) as RotationJob;
    expect(k.connector.id).toBe("cw");
    expect(k.reconcile).toBeNull();
  });
});
