import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/tenant/internal", () => ({
  requireDataplaneSecret: (h: unknown) => h,
  withTenantFrom: () => (h: unknown) => h,
  resolveTenantByConnector: async () => "t1",
}));
vi.mock("@/lib/tenant/context", () => ({ currentTenantId: () => "t1" }));
vi.mock("@/lib/settings/platform", () => ({ resolvedConnectorLogLevel: async () => "info", resolvedRecordingRetentionDays: async () => 0 }));
vi.mock("@/lib/recording/erasure", () => ({ pendingErasuresByConnector: async () => new Map() }));
vi.mock("@/lib/vault/store", () => ({ sealLegacyCredentials: vi.fn(async () => 0) }));
vi.mock("@/lib/connector/history", () => ({ recordConnectorEvent: vi.fn() }));
vi.mock("@/lib/vault/upgrade", () => ({ scheduleVaultUpgrade: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { connector: { findUnique: vi.fn(), updateMany: vi.fn() } } }));

import { POST } from "./route";
import { db } from "@/lib/db";
import { recordConnectorEvent } from "@/lib/connector/history";
import { scheduleVaultUpgrade } from "@/lib/vault/upgrade";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

const report = (b: Record<string, unknown>) =>
  POST(new NextRequest("http://x/api/internal/connector/status", { method: "POST", body: JSON.stringify({ connectorId: "c1", ...b }), headers: { "content-type": "application/json", "x-dataplane-secret": "s" } }));

describe("connector status reports", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATAPLANE_SECRET = "s";
  });

  it("a dropped tunnel (no version) keeps the stored version and notes no update", async () => {
    vi.mocked(db.connector.findUnique).mockResolvedValue({ status: "ONLINE", version: "2.35.1" } as never);
    await report({ status: "OFFLINE", version: "" });
    const data = (vi.mocked(db.connector.updateMany).mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data).not.toHaveProperty("version");
    expect(vi.mocked(recordConnectorEvent).mock.calls.map((c) => c[2])).toEqual(["Tunnel dropped"]);
  });

  it("the reconnect with a new version notes the update", async () => {
    vi.mocked(db.connector.findUnique).mockResolvedValue({ status: "OFFLINE", version: "2.35.1" } as never);
    await report({ status: "ONLINE", version: "2.41.0" });
    const data = (vi.mocked(db.connector.updateMany).mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data.version).toBe("2.41.0");
    expect(vi.mocked(recordConnectorEvent).mock.calls.map((c) => c[2])).toEqual(["Tunnel opened", "Updated 2.35.1 → 2.41.0"]);
  });

  const CA = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ9bX0m1cV7eT0b1Yk2pQ0o5a3o0sY0xv7oQe3Xc2kqL";

  it("keeps the connector's SSH certificate authority, one clean ed25519 line only", async () => {
    vi.mocked(db.connector.findUnique).mockResolvedValue({ status: "ONLINE", version: "2.69.0" } as never);
    await report({ status: "ONLINE", version: "2.69.0", sshCaPublicKey: CA });
    expect((vi.mocked(db.connector.updateMany).mock.calls[0][0] as { data: Record<string, unknown> }).data.sshCaPublicKey).toBe(CA);
    for (const bad of [CA + " ana@acme", CA + "\nssh-rsa AAAA", "ssh-rsa AAAA", "", 7]) {
      vi.mocked(db.connector.updateMany).mockClear();
      await report({ status: "ONLINE", version: "2.69.0", sshCaPublicKey: bad });
      expect((vi.mocked(db.connector.updateMany).mock.calls[0][0] as { data: Record<string, unknown> }).data).not.toHaveProperty("sshCaPublicKey");
    }
  });

  it("keeps the ML-KEM key with the vault key, clears it on a connect without one, and re-seals in the background", async () => {
    const X = Buffer.alloc(32, 7).toString("base64");
    const KEM = Buffer.from(ml_kem768.keygen().publicKey).toString("base64");
    const data = () => (vi.mocked(db.connector.updateMany).mock.calls.at(-1)![0] as { data: Record<string, unknown> }).data;
    vi.mocked(db.connector.findUnique).mockResolvedValue({ status: "ONLINE", version: "2.97.0" } as never);
    await report({ status: "ONLINE", version: "2.97.0", vaultPublicKey: X, vaultKemKey: KEM });
    expect(data().vaultKemKey).toBe(KEM);
    expect(scheduleVaultUpgrade).toHaveBeenCalledWith("c1");
    // An older (or rolled back) connector says no ML-KEM key: it must get cv1 seals.
    vi.mocked(scheduleVaultUpgrade).mockClear();
    await report({ status: "ONLINE", version: "2.96.0", vaultPublicKey: X });
    expect(data().vaultKemKey).toBeNull();
    expect(scheduleVaultUpgrade).not.toHaveBeenCalled();
    // A malformed one counts as none; a drop says nothing about keys.
    await report({ status: "ONLINE", version: "2.97.0", vaultPublicKey: X, vaultKemKey: Buffer.alloc(1184, 0xff).toString("base64") });
    expect(data().vaultKemKey).toBeNull();
    await report({ status: "OFFLINE", version: "" });
    expect(data()).not.toHaveProperty("vaultKemKey");
  });

  it("says so when the ML-KEM key changes under the same vault key", async () => {
    const X = Buffer.alloc(32, 7).toString("base64");
    const [k1, k2] = [ml_kem768.keygen().publicKey, ml_kem768.keygen().publicKey].map((k) => Buffer.from(k).toString("base64"));
    vi.mocked(db.connector.findUnique).mockResolvedValue({ status: "ONLINE", version: "2.97.0", vaultPublicKey: X, vaultKemKey: k1 } as never);
    await report({ status: "ONLINE", version: "2.97.0", vaultPublicKey: X, vaultKemKey: k1 });
    expect(recordConnectorEvent).not.toHaveBeenCalled();
    await report({ status: "ONLINE", version: "2.97.0", vaultPublicKey: X, vaultKemKey: k2 });
    expect(vi.mocked(recordConnectorEvent).mock.calls.map((c) => c[1])).toEqual(["bad"]);
  });
});
