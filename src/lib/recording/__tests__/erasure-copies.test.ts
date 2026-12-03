import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Erasing a recording that has copies: every holder must confirm, and the row
 * goes with the last one. An early delete would orphan the bytes on the holders
 * that have not confirmed -- nothing would be left to tell them what to erase.
 */
type Rec = { id: string; recordingKey: string; siteId: string; connectorId: string | null; purgePendingAt: Date | null; originPurgedAt: Date | null; purgeConfirmedBy?: string[]; replicas: { connectorId: string; purgedAt: Date | null }[] };
const s = vi.hoisted(() => ({ recs: [] as Rec[], sites: new Map<string, string | null>(), connectors: [] as string[] }));

vi.mock("@/lib/db", () => ({
  db: {
    sessionRecording: {
      // A copy, as a database read is: a later write by someone else is not seen in it.
      findMany: async () => s.recs.filter((r) => r.purgePendingAt).map((r) => structuredClone(r)),
      update: async ({ where, data }: { where: { id: string }; data: Partial<Rec> }) => Object.assign(s.recs.find((r) => r.id === where.id)!, data),
      deleteMany: async ({ where }: { where: { id: string } }) => {
        const i = s.recs.findIndex((r) => r.id === where.id && r.purgePendingAt);
        if (i >= 0) s.recs.splice(i, 1);
        return { count: i >= 0 ? 1 : 0 };
      },
      findUnique: async ({ where }: { where: { id: string } }) => s.recs.find((r) => r.id === where.id) ?? null,
    },
    recordingReplica: {
      updateMany: async ({ where, data }: { where: { recordingId: string; connectorId: string }; data: { purgedAt: Date } }) => {
        const r = s.recs.find((x) => x.id === where.recordingId)!;
        r.replicas.filter((c) => c.connectorId === where.connectorId && !c.purgedAt).forEach((c) => (c.purgedAt = data.purgedAt));
        return { count: 1 };
      },
    },
    connector: { findMany: async () => s.connectors.map((id) => ({ id })) },
    site: {
      findMany: async () => [...s.sites.entries()].map(([id, connectorId]) => ({ id, connectorId })),
      findUnique: async ({ where }: { where: { id: string } }) => (s.sites.has(where.id) ? { connectorId: s.sites.get(where.id) } : null),
    },
  },
}));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => "t1" }));

import { confirmErasures, erasureWaits, holdersOwing, isSettled, pendingErasuresByConnector } from "../erasure";

const rec = (over: Partial<Rec> = {}): Rec => ({ id: "r1", recordingKey: "k1", siteId: "s1", connectorId: "A", purgePendingAt: new Date(), originPurgedAt: null, replicas: [{ connectorId: "B", purgedAt: null }, { connectorId: "C", purgedAt: null }], ...over });

describe("erasing a recording with copies", () => {
  beforeEach(() => {
    s.recs = [rec()];
    s.sites = new Map([["s1", "A"]]);
    s.connectors = ["A", "B", "C"];
  });

  it("owes the erasure to the original and to every copy", async () => {
    const owed = await pendingErasuresByConnector();
    expect([...owed.entries()].sort()).toEqual([["A", ["k1"]], ["B", ["k1"]], ["C", ["k1"]]]);
    expect((await holdersOwing("r1")).sort()).toEqual(["A", "B", "C"]);
  });

  it("deletes the row only with the last confirmation, whatever the order", async () => {
    expect(await confirmErasures(["k1"], "B")).toBe(0);
    expect(await confirmErasures(["k1"], "A")).toBe(0);
    expect(s.recs).toHaveLength(1);
    expect((await holdersOwing("r1")).sort()).toEqual(["C"]);
    // A holder that confirmed is not asked again.
    expect([...(await pendingErasuresByConnector()).keys()]).toEqual(["C"]);
    expect(await confirmErasures(["k1"], "C")).toBe(1);
    expect(s.recs).toHaveLength(0);
  });

  it("the original and a copy confirming at the same moment still delete the row (2.92.1 left it pending)", async () => {
    s.recs = [rec({ replicas: [{ connectorId: "B", purgedAt: null }] })];
    s.connectors = ["A", "B"];
    s.sites = new Map([["s1", "A"]]);
    const [a, b] = await Promise.all([confirmErasures(["k1"], "A"), confirmErasures(["k1"], "B")]);
    expect(a + b).toBe(1);
    expect(s.recs).toHaveLength(0);
  });

  it("a row every holder already confirmed is removed on the next push and says so meanwhile", async () => {
    s.recs = [rec({ originPurgedAt: new Date(), replicas: [{ connectorId: "B", purgedAt: new Date() }] })];
    expect(isSettled(s.recs[0]!)).toBe(true);
    expect((await erasureWaits(["r1"])).get("r1")).toEqual({ connectors: [], removed: 0, settled: true });
    expect([...(await pendingErasuresByConnector()).keys()]).toEqual([]);
    expect(s.recs).toHaveLength(0);
  });

  it("a recording without copies is deleted by its connector's confirmation, as before", async () => {
    s.recs = [rec({ replicas: [] })];
    expect(await confirmErasures(["k1"], "A")).toBe(1);
  });

  it("a stranger's confirmation changes nothing, and a recording nobody asked to erase is not touched", async () => {
    expect(await confirmErasures(["k1"], "Z")).toBe(0);
    expect(s.recs[0]!.originPurgedAt).toBeNull();
    s.recs = [rec({ purgePendingAt: null })];
    expect(await confirmErasures(["k1"], "A")).toBe(0);
    expect(s.recs).toHaveLength(1);
  });

  it("an original no one names keeps the erasure pending until every connector confirmed, not just the copies", async () => {
    s.recs = [rec({ connectorId: null })];
    s.sites = new Map([["s1", null]]);
    s.connectors = ["A", "B", "C"];
    await confirmErasures(["k1"], "B");
    expect(await confirmErasures(["k1"], "C")).toBe(0);
    expect(s.recs).toHaveLength(1);
  });

  it("finds the original through the site for an older recording", async () => {
    s.recs = [rec({ connectorId: null, replicas: [] })];
    expect(await confirmErasures(["k1"], "A")).toBe(1);
  });
});

describe("erasing a recording no connector is known to hold", () => {
  // From before 2.46.0, with its resource deleted: neither it nor a site names a connector.
  const orphan = () => rec({ connectorId: null, siteId: "gone", replicas: [] });

  it("asks every connector in the workspace", async () => {
    s.recs = [orphan()];
    s.sites = new Map();
    s.connectors = ["Home", "Lab"];
    const got = await pendingErasuresByConnector();
    expect(got.get("Home")).toEqual(["k1"]);
    expect(got.get("Lab")).toEqual(["k1"]);
    expect(await holdersOwing("r1")).toEqual(["Home", "Lab"]);
  });

  it("is erased only once every connector has confirmed", async () => {
    s.recs = [orphan()];
    s.sites = new Map();
    s.connectors = ["Home", "Lab"];
    expect(await confirmErasures(["k1"], "Home")).toBe(0);
    expect(s.recs).toHaveLength(1);
    expect(s.recs[0].purgeConfirmedBy).toEqual(["Home"]);
    // Home is not asked again; Lab still owes it.
    expect((await pendingErasuresByConnector()).get("Home")).toBeUndefined();
    expect(await holdersOwing("r1")).toEqual(["Lab"]);
    expect(await confirmErasures(["k1"], "Lab")).toBe(1);
    expect(s.recs).toHaveLength(0);
  });

  it("stays pending when the workspace has no connector to ask", async () => {
    s.recs = [orphan()];
    s.sites = new Map();
    s.connectors = [];
    expect((await pendingErasuresByConnector()).size).toBe(0);
    expect(s.recs).toHaveLength(1);
  });
});

describe("unknownHolderErased", () => {
  it("needs a confirmation and every current connector", async () => {
    const { unknownHolderErased } = await import("../erasure");
    expect(unknownHolderErased([], [])).toBe(false);
    expect(unknownHolderErased(["A", "B"], ["A"])).toBe(false);
    expect(unknownHolderErased(["A"], ["A", "removed"])).toBe(true);
  });
});
