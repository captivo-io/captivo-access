import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  connector: { findMany: vi.fn() },
  vaultCredential: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
  directory: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db }));
const recordAdminAction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/admin", () => ({ recordAdminAction }));
vi.mock("@/lib/connector/history", () => ({ recordConnectorEvent: vi.fn() }));

import { canUpgrade, credentialItems, planVaultUpgrade, runVaultUpgrade, saveVaultUpgrade, swapCredential, type UpgradePlan } from "./upgrade";
import { kemKeysOf } from "./seal";

const V1 = (n: number) => "cv1:" + Buffer.alloc(60, n).toString("base64");
const V2 = (n: number) => "cv2:" + Buffer.alloc(32 + 1088 + 12 + 20, n).toString("base64");
const KEM = "K".repeat(1579) + "=";
const conn = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), status: "ONLINE", version: "2.97.0", vaultPublicKey: `k-${id}`, vaultKemKey: KEM, ...over });

const cred = (over: Record<string, unknown> = {}) => ({
  id: "vc1", secret: V1(1), sealedTo: "k-a", extraSeals: { "k-b": V1(2), "k-c": V1(3) }, pendingSeals: null as unknown,
  history: [{ at: "2026-01-01T00:00:00.000Z", why: "rotated", target: { host: "old", port: 22, username: "u0" }, seals: { "k-a": V1(5), "k-b": V2(6) } }],
  reconcileSeals: { "k-a": V1(7) }, reconcileUsername: "root", targetHost: "10.0.0.5", targetPort: 22, username: "alice",
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("canUpgrade", () => {
  it("needs an online connector on 2.97.0 or later that announced an ML-KEM key", () => {
    expect(canUpgrade(conn("a"))).toBe(true);
    expect(canUpgrade(conn("a", { version: "dev" }))).toBe(true);
    expect(canUpgrade(conn("a", { version: "2.96.0" }))).toBe(false);
    expect(canUpgrade(conn("a", { vaultKemKey: null }))).toBe(false);
    expect(canUpgrade(conn("a", { status: "OFFLINE" }))).toBe(false);
  });
});

describe("credentialItems", () => {
  it("finds every cv1 seal of the given keys, with the target and purpose it was sealed for", () => {
    const items = credentialItems(cred(), new Set(["k-a", "k-b"]));
    expect(items.map((i) => [i.loc.kind, i.key, i.purpose, i.host, i.username])).toEqual([
      ["secret", "k-a", "target", "10.0.0.5", "alice"],
      ["extra", "k-b", "target", "10.0.0.5", "alice"],
      ["history", "k-a", "target", "old", "u0"],
      ["reconcile", "k-a", "reconcile", "10.0.0.5", "root"],
    ]);
  });

  it("leaves a resource with a rotation in flight alone (the rotation saves only over the secret it started from)", () => {
    expect(credentialItems(cred({ pendingSeals: { "k-a": V1(4) } }), new Set(["k-a", "k-b"]))).toEqual([]);
  });

  it("skips cv2 seals, other keys and legacy (server-encrypted) secrets", () => {
    expect(credentialItems(cred({ secret: V2(1), extraSeals: null, pendingSeals: null, history: null, reconcileSeals: null }), new Set(["k-a"]))).toEqual([]);
    expect(credentialItems(cred(), new Set(["k-z"]))).toEqual([]);
    expect(credentialItems(cred({ sealedTo: null, secret: "legacy", extraSeals: null, pendingSeals: null, history: null, reconcileSeals: null }), new Set(["k-a"]))).toEqual([]);
  });
});

describe("planVaultUpgrade", () => {
  it("plans per connector, leaves a key two connectors share alone, includes directory reset accounts", async () => {
    db.connector.findMany.mockResolvedValue([conn("a"), conn("b"), conn("x", { vaultPublicKey: "k-b" }), conn("o", { version: "2.96.0" })]);
    db.vaultCredential.findMany.mockResolvedValue([cred()]);
    db.directory.findMany.mockResolvedValue([{ id: "d1", host: "dc", port: 636, resetUsername: "svc", resetSeals: { "k-a": V1(8), "k-o": V1(9) } }]);
    const plan = await planVaultUpgrade();
    expect(plan.map((b) => b.connector.id)).toEqual(["a"]);
    expect(plan[0].items.map((i) => i.loc.kind)).toEqual(["secret", "history", "reconcile", "directory"]);
    expect(plan[0].items.at(-1)).toMatchObject({ key: "k-a", host: "dc", port: 636, username: "svc", purpose: "reconcile" });
  });
});

describe("runVaultUpgrade", () => {
  it("asks each connector to re-seal to its own key, keeps only cv2 seals for that key", async () => {
    const plan: UpgradePlan = [{ connector: { id: "a", name: "A", key: "k-a" }, items: credentialItems(cred(), new Set(["k-a"])) }];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ items: [
      { id: "0", seals: { "k-a": V2(1) } },
      { id: "1", seals: { "k-a": V1(9) } }, // not cv2: ignored
      { id: "2", seals: { "k-evil": V2(3) } }, // another key: ignored
      { id: "2", seals: { "k-a": V2(4) } },
      { id: "99", seals: { "k-a": V2(5) } }, // never asked
    ] })));
    vi.stubGlobal("fetch", fetchMock);
    const got = await runVaultUpgrade(plan);
    expect([...got.get("a")!.entries()]).toEqual([[0, V2(1)], [2, V2(4)]]);
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.connectorId).toBe("a");
    expect(body.items[0]).toEqual({ id: "0", sealed: V1(1), host: "10.0.0.5", port: "22", username: "alice", to: ["k-a"] });
    expect(body.items[2]).toMatchObject({ id: "2", purpose: "reconcile", username: "root" });
  });

  it("leaves everything for the next pass when the connector does not answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 502 })));
    const plan: UpgradePlan = [{ connector: { id: "a", name: "A", key: "k-a" }, items: credentialItems(cred(), new Set(["k-a"])) }];
    expect((await runVaultUpgrade(plan)).size).toBe(0);
  });
});

describe("swapCredential / saveVaultUpgrade", () => {
  it("replaces only values that are still the ones re-sealed", () => {
    const row = cred();
    const items = credentialItems(row, new Set(["k-a", "k-b"]));
    const s = swapCredential({ ...row, extraSeals: { "k-b": V1(42) } }, items.map((item, i) => ({ item, next: V2(10 + i) })));
    expect(s?.applied).toBe(3); // the extra seal changed meanwhile
    expect(s?.data.secret).toBe(V2(10));
    expect(s?.data.extraSeals).toBeUndefined();
    expect((s?.data.history as { seals: Record<string, string> }[])[0].seals).toEqual({ "k-a": V2(12), "k-b": V2(6) });
    expect(s?.data.reconcileSeals).toEqual({ "k-a": V2(13) });
    // A rotation started meanwhile: nothing is swapped.
    expect(swapCredential({ ...row, pendingSeals: { "k-a": V1(4) } }, items.map((item) => ({ item, next: V2(1) })))).toBeNull();
    expect(swapCredential({ ...row, secret: V1(99), pendingSeals: null, history: null, reconcileSeals: null, extraSeals: null }, items.slice(0, 1).map((item) => ({ item, next: V2(1) })))).toBeNull();
  });

  it("saves with compare and swap on the row, records it once per connector, and is a no-op on a second run", async () => {
    const row = { ...cred(), updatedAt: new Date(1) };
    const plan: UpgradePlan = [{ connector: { id: "a", name: "A", key: "k-a" }, items: credentialItems(row, new Set(["k-a"])) }];
    db.vaultCredential.findUnique.mockResolvedValue(row);
    db.vaultCredential.updateMany.mockResolvedValue({ count: 1 });
    const got = new Map([["a", new Map([[0, V2(1)], [1, V2(2)]])]]);
    expect(await saveVaultUpgrade(plan, got)).toBe(2);
    expect(db.vaultCredential.updateMany).toHaveBeenCalledWith({ where: { id: "vc1", updatedAt: new Date(1) }, data: { secret: V2(1), history: [{ ...row.history[0], seals: { "k-a": V2(2), "k-b": V2(6) } }] } });
    expect(recordAdminAction).toHaveBeenCalledTimes(1);
    expect(recordAdminAction.mock.calls[0][0]).toMatchObject({ action: "connector.vault_upgrade", targetId: "a", metadata: { count: 2 } });

    // Changed meanwhile: nothing saved, nothing recorded.
    recordAdminAction.mockClear();
    db.vaultCredential.updateMany.mockResolvedValue({ count: 0 });
    expect(await saveVaultUpgrade(plan, got)).toBe(0);
    expect(recordAdminAction).not.toHaveBeenCalled();

    // Already cv2: the planner finds nothing to do.
    expect(credentialItems({ ...row, secret: V2(1), history: null, reconcileSeals: null, extraSeals: null }, new Set(["k-a"]))).toEqual([]);
  });
});

describe("kemKeysOf", () => {
  it("maps announced ML-KEM keys and drops a key reported with two different ones", () => {
    expect(kemKeysOf([{ vaultPublicKey: "a", vaultKemKey: "KA" }, { vaultPublicKey: "b", vaultKemKey: null }, { vaultPublicKey: null, vaultKemKey: "X" }])).toEqual({ a: "KA" });
    expect(kemKeysOf([{ vaultPublicKey: "a", vaultKemKey: "KA" }, { vaultPublicKey: "a", vaultKemKey: "KB" }])).toEqual({});
    expect(kemKeysOf([{ vaultPublicKey: "a", vaultKemKey: "KA" }, { vaultPublicKey: "a", vaultKemKey: null }])).toEqual({});
  });
});
