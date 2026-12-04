import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/directory/config", () => ({ getDirectoryBindPassword: async () => "pw" }));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => "tenant-a" }));

import { callDirectory, connectorOrder, isFailoverError, NO_CONNECTOR } from "./route";
import type { BoundConnector } from "./config";

const c = (id: string, online: boolean, priority: number): BoundConnector => ({ id, name: id, status: online ? "ONLINE" : "OFFLINE", online, version: "2.91.8", vaultPublicKey: `k-${id}`, vaultKemKey: null, priority });
const DIR = { id: "d1", host: "dc.acme.local", port: 636, security: "LDAPS" as const, insecureSkipVerify: false, caCertPem: "", baseDN: "DC=acme,DC=local", bindDN: "svc@acme.local" };

describe("connectorOrder", () => {
  it("puts online connectors first, then follows the failover priority", () => {
    expect(connectorOrder([c("lab", false, 0), c("home", true, 1), c("dr", true, 2)]).map((x) => x.id)).toEqual(["home", "dr", "lab"]);
  });
  it("never lists a revoked connector", () => {
    expect(connectorOrder([{ ...c("old", true, 0), status: "REVOKED" }, c("home", true, 1)]).map((x) => x.id)).toEqual(["home"]);
  });
});

describe("isFailoverError", () => {
  it("fails over when this connector is offline or cannot reach the directory", () => {
    for (const m of ["connector offline", "directory unreachable", "target not allowed"]) expect(isFailoverError(m)).toBe(true);
  });
  it("returns the directory's own answer as is", () => {
    for (const m of ["bind failed: LDAP Result Code 49 \"Invalid Credentials\"", "TLS certificate could not be verified", "the connector belongs to another tenant", undefined]) expect(isFailoverError(m)).toBe(false);
  });
});

describe("callDirectory", () => {
  it("tries the next bound connector after an offline one, with this tenant and the directory's own settings", async () => {
    const call = vi.fn(async (b: { connectorId: string }) => (b.connectorId === "home" ? { ok: false, error: "connector offline" } : { ok: true }));
    const r = await callDirectory({ ...DIR, connectors: [c("home", true, 0), c("lab", true, 1)] }, call, (error) => ({ ok: false, error }));
    expect(r).toMatchObject({ result: { ok: true }, connectorId: "lab", tried: ["home", "lab"] });
    expect(call.mock.calls.map(([b]) => b)).toEqual([
      expect.objectContaining({ tenantId: "tenant-a", connectorId: "home", host: "dc.acme.local", bindPassword: "pw" }),
      expect.objectContaining({ tenantId: "tenant-a", connectorId: "lab" }),
    ]);
  });
  it("stops at the directory's answer: a wrong password is wrong through every connector", async () => {
    const call = vi.fn(async () => ({ ok: false, error: "bind failed: Invalid Credentials" }));
    const r = await callDirectory({ ...DIR, connectors: [c("home", true, 0), c("lab", true, 1)] }, call, (error) => ({ ok: false, error }));
    expect(call).toHaveBeenCalledTimes(1);
    expect(r.connectorId).toBe("home");
  });
  it("only ever calls connectors of the directory's binding", async () => {
    const call = vi.fn(async (b: { connectorId: string }) => ({ ok: false, error: `directory unreachable from ${b.connectorId}` }));
    await callDirectory({ ...DIR, connectors: [c("home", true, 0), c("lab", false, 1)] }, call, (error) => ({ ok: false, error }));
    expect(call.mock.calls.map(([b]) => b.connectorId).sort()).toEqual(["home", "lab"]);
  });
  it("does not start another attempt the deadline leaves no time for", async () => {
    const call = vi.fn(async () => ({ ok: false, error: "connector offline" }));
    await callDirectory({ ...DIR, connectors: [c("home", true, 0), c("lab", true, 1)] }, call, (error) => ({ ok: false, error }), { deadline: Date.now() + 100, minAttemptMs: 500 });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("says so when nothing is bound, without calling anyone", async () => {
    const call = vi.fn();
    const r = await callDirectory({ ...DIR, connectors: [] }, call, (error) => ({ ok: false, error }));
    expect(r.result.error).toBe(NO_CONNECTOR);
    expect(call).not.toHaveBeenCalled();
  });
});
