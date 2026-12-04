import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { fetchWithTimeout } from "@/lib/net/fetch-timeout";
import { compareSemver } from "@/lib/updates/semver";
import { isSealedV2, isSealedValue, SEALED_PREFIX, type SealPurpose } from "@/lib/vault/seal";
import { readHistory } from "@/lib/vault/history";
import { recordAdminAction } from "@/lib/audit/admin";
import { recordConnectorEvent } from "@/lib/connector/history";
import { inTenant } from "@/lib/cron/for-each-tenant";
import { currentTenantId, outsideScope } from "@/lib/tenant/context";
import { multiTenantEnabled } from "@/lib/tenant/enabled";

// Moving stored seals from cv1 (X25519) to the hybrid cv2 (X25519 + ML-KEM-768).
//
// The cloud cannot open a seal, so it cannot re-seal one either: the connector
// that holds the key does it. For every stored cv1 seal made to a connector
// that now announces an ML-KEM key, that connector is asked (the "reseal" op,
// connector/vaultreseal.go, To = its own key) to open its copy and seal it
// again to its own two keys, for the same target and purpose. The answer is
// saved only if the stored value is still the one sent (compare and swap), so
// a secret re-entered or rotated meanwhile is left alone, and running the pass
// again finds nothing more to do: it is idempotent. A failure leaves the item
// for the next pass.
//
// Covered: a resource's secret and its group members' copies, the kept earlier
// passwords (history), the reconcile account of rotation and elevation, and a
// directory's password reset account. A resource with a rotation in flight (a
// prepared next password, `pendingSeals`) is left alone until it settles: the
// rotation saves only if `secret` is unchanged, and its own new seals are cv2
// already. New seals are cv2 from the start once a connector announces
// its key (browser, server and connector all seal to it).
//
// Runs after a connector with an ML-KEM key connects (scheduleVaultUpgrade)
// and on every site-health pass (runVaultUpgradePass).

/** The first connector release with an ML-KEM key and cv2 (connector/vaultkem.go). */
export const VAULT_CV2_MIN_CONNECTOR = "2.97.0";

type Loc =
  | { kind: "secret"; credentialId: string }
  | { kind: "extra"; credentialId: string }
  | { kind: "history"; credentialId: string; at: string }
  | { kind: "reconcile"; credentialId: string }
  | { kind: "directory"; directoryId: string };

export type UpgradeItem = { loc: Loc; key: string; sealed: string; host: string; port: number; username: string; purpose: SealPurpose };
export type UpgradePlan = { connector: { id: string; name: string; key: string }; items: UpgradeItem[] }[];

type Holder = { id: string; name: string; status: string; version: string | null; vaultPublicKey: string | null; vaultKemKey: string | null };

/** True when this connector can move its own copies to cv2 now. */
export function canUpgrade(c: Holder): boolean {
  return c.status === "ONLINE" && !!c.vaultPublicKey && !!c.vaultKemKey && !!c.version && compareSemver(c.version, VAULT_CV2_MIN_CONNECTOR) !== -1;
}

const isV1 = (v: unknown): v is string => typeof v === "string" && v.startsWith(SEALED_PREFIX) && isSealedValue(v);

function map(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** The cv1 seals in one credential row made to one of `keys`. */
export function credentialItems(
  c: { id: string; secret: string; sealedTo: string | null; extraSeals: unknown; pendingSeals: unknown; history: unknown; reconcileSeals: unknown; reconcileUsername: string | null; targetHost: string; targetPort: number; username: string },
  keys: Set<string>,
): UpgradeItem[] {
  const out: UpgradeItem[] = [];
  if (c.pendingSeals != null) return out; // a rotation in flight: next pass
  const t = { host: c.targetHost, port: c.targetPort, username: c.username, purpose: "target" as const };
  if (c.sealedTo && keys.has(c.sealedTo) && isV1(c.secret)) out.push({ loc: { kind: "secret", credentialId: c.id }, key: c.sealedTo, sealed: c.secret, ...t });
  for (const [k, v] of Object.entries(map(c.extraSeals))) if (keys.has(k) && isV1(v)) out.push({ loc: { kind: "extra", credentialId: c.id }, key: k, sealed: v, ...t });
  for (const e of readHistory(c.history)) {
    for (const [k, v] of Object.entries(e.seals)) if (keys.has(k) && isV1(v)) out.push({ loc: { kind: "history", credentialId: c.id, at: e.at }, key: k, sealed: v, ...e.target, purpose: "target" });
  }
  if (c.reconcileUsername) {
    for (const [k, v] of Object.entries(map(c.reconcileSeals))) {
      if (keys.has(k) && isV1(v)) out.push({ loc: { kind: "reconcile", credentialId: c.id }, key: k, sealed: v, host: c.targetHost, port: c.targetPort, username: c.reconcileUsername, purpose: "reconcile" });
    }
  }
  return out;
}

const holderSelect = { id: true, name: true, status: true, version: true, vaultPublicKey: true, vaultKemKey: true } as const;

/** Phase 1 (scoped): every stored cv1 seal whose connector can move it now. */
export async function planVaultUpgrade(where: { connectorId?: string } = {}): Promise<UpgradePlan> {
  const holders = (await db.connector.findMany({ where: { status: "ONLINE", vaultKemKey: { not: null }, ...(where.connectorId ? { id: where.connectorId } : {}) }, select: holderSelect })).filter(canUpgrade);
  if (holders.length === 0) return [];
  // A key two connectors reported (a copied /data) is ambiguous: left alone.
  const byKey = new Map<string, Holder>();
  const dup = new Set<string>();
  for (const h of holders) {
    if (byKey.has(h.vaultPublicKey!)) dup.add(h.vaultPublicKey!);
    else byKey.set(h.vaultPublicKey!, h);
  }
  for (const k of dup) byKey.delete(k);
  const keys = new Set(byKey.keys());
  if (keys.size === 0) return [];
  const items: UpgradeItem[] = [];
  const creds = await db.vaultCredential.findMany({
    where: { sealedTo: { not: null } },
    select: { id: true, secret: true, sealedTo: true, extraSeals: true, pendingSeals: true, history: true, reconcileSeals: true, reconcileUsername: true, targetHost: true, targetPort: true, username: true },
  });
  for (const c of creds) items.push(...credentialItems(c, keys));
  const dirs = await db.directory.findMany({ where: { resetUsername: { not: "" } }, select: { id: true, host: true, port: true, resetUsername: true, resetSeals: true } });
  for (const d of dirs) {
    for (const [k, v] of Object.entries(map(d.resetSeals))) {
      if (keys.has(k) && isV1(v)) items.push({ loc: { kind: "directory", directoryId: d.id }, key: k, sealed: v, host: d.host, port: d.port, username: d.resetUsername, purpose: "reconcile" });
    }
  }
  const plan = new Map<string, UpgradePlan[number]>();
  for (const it of items) {
    const h = byKey.get(it.key)!;
    const b = plan.get(h.id) ?? { connector: { id: h.id, name: h.name, key: it.key }, items: [] };
    b.items.push(it);
    plan.set(h.id, b);
  }
  return [...plan.values()];
}

/** Item index in its batch → the connector's new cv2 seal. */
export type UpgradeResult = Map<string, Map<number, string>>; // connectorId → index → cv2

const BATCH = 500;
const TIMEOUT_MS = 25_000; // above dataplane Reseal's 20 s stream deadline

/** Phase 2 (unscoped): each connector re-seals its own copies. */
export async function runVaultUpgrade(plan: UpgradePlan): Promise<UpgradeResult> {
  const out: UpgradeResult = new Map();
  const base = (process.env.DATAPLANE_URL || "http://access-dataplane:3102").replace(/\/+$/, "");
  for (const b of plan) {
    const got = new Map<number, string>();
    for (let i = 0; i < b.items.length; i += BATCH) {
      const slice = b.items.slice(i, i + BATCH);
      const res = await fetchWithTimeout(`${base}/vault-reseal`, {
        timeoutMs: TIMEOUT_MS,
        method: "POST",
        headers: { "content-type": "application/json", "x-dataplane-secret": process.env.DATAPLANE_SECRET ?? "" },
        body: JSON.stringify({
          connectorId: b.connector.id,
          items: slice.map((it, j) => ({
            id: String(i + j), sealed: it.sealed, host: it.host, port: String(it.port), username: it.username, to: [b.connector.key],
            ...(it.purpose === "reconcile" ? { purpose: "reconcile" } : {}),
          })),
        }),
      }).catch(() => null);
      if (!res?.ok) {
        console.warn(`vault: ${b.connector.id} could not move secrets to cv2 (${res ? res.status : "dataplane unreachable"})`);
        continue;
      }
      const data = (await res.json().catch(() => null)) as { items?: { id?: unknown; seals?: unknown }[] } | null;
      for (const r of data?.items ?? []) {
        const idx = typeof r.id === "string" ? Number(r.id) : NaN;
        if (!Number.isInteger(idx) || idx < i || idx >= i + slice.length) continue;
        // Only the connector's own key, only a cv2 seal: never a key it chose itself.
        const v = map(r.seals)[b.connector.key];
        if (typeof v === "string" && isSealedV2(v) && isSealedValue(v)) got.set(idx, v);
      }
    }
    if (got.size) out.set(b.connector.id, got);
  }
  return out;
}

type Swap = { item: UpgradeItem; next: string };

/** Applies the swaps to one credential row's columns; null when nothing still matches. */
export function swapCredential(
  row: { secret: string; sealedTo: string | null; extraSeals: unknown; pendingSeals: unknown; history: unknown; reconcileSeals: unknown },
  swaps: Swap[],
): { data: Record<string, unknown>; applied: number } | null {
  const data: Record<string, unknown> = {};
  let applied = 0;
  if (row.pendingSeals != null) return null; // a rotation started meanwhile
  const extra = { ...map(row.extraSeals) };
  const reconcile = { ...map(row.reconcileSeals) };
  const history = Array.isArray(row.history) ? (row.history as unknown[]).map((e) => (e && typeof e === "object" ? { ...(e as Record<string, unknown>) } : e)) : null;
  for (const { item, next } of swaps) {
    const l = item.loc;
    if (l.kind === "secret" && row.sealedTo === item.key && row.secret === item.sealed) {
      data.secret = next;
      applied++;
    } else if (l.kind === "extra" && extra[item.key] === item.sealed) {
      extra[item.key] = next;
      data.extraSeals = extra;
      applied++;
    } else if (l.kind === "reconcile" && reconcile[item.key] === item.sealed) {
      reconcile[item.key] = next;
      data.reconcileSeals = reconcile;
      applied++;
    } else if (l.kind === "history" && history) {
      const e = history.find((x) => x && typeof x === "object" && (x as Record<string, unknown>).at === l.at) as Record<string, unknown> | undefined;
      const seals = e ? { ...map(e.seals) } : null;
      if (e && seals && seals[item.key] === item.sealed) {
        seals[item.key] = next;
        e.seals = seals;
        data.history = history;
        applied++;
      }
    }
  }
  return applied ? { data, applied } : null;
}

const credCols = { secret: true, sealedTo: true, extraSeals: true, pendingSeals: true, history: true, reconcileSeals: true, updatedAt: true } as const;

/** Phase 3 (scoped): save what still matches; record it. Returns how many seals moved. */
export async function saveVaultUpgrade(plan: UpgradePlan, result: UpgradeResult): Promise<number> {
  let total = 0;
  for (const b of plan) {
    const got = result.get(b.connector.id);
    if (!got) continue;
    const byRow = new Map<string, Swap[]>();
    for (const [idx, next] of got) {
      const item = b.items[idx];
      if (!item) continue;
      const row = item.loc.kind === "directory" ? `d:${item.loc.directoryId}` : `c:${item.loc.credentialId}`;
      byRow.set(row, [...(byRow.get(row) ?? []), { item, next }]);
    }
    let moved = 0;
    for (const [row, swaps] of byRow) {
      if (row.startsWith("d:")) {
        const id = row.slice(2);
        const d = await db.directory.findUnique({ where: { id }, select: { resetSeals: true, updatedAt: true } });
        if (!d) continue;
        const seals = { ...map(d.resetSeals) };
        let n = 0;
        for (const { item, next } of swaps) if (seals[item.key] === item.sealed) { seals[item.key] = next; n++; }
        if (!n) continue;
        // Compare and swap on the row's version: a change meanwhile wins.
        const r = await db.directory.updateMany({ where: { id, updatedAt: d.updatedAt }, data: { resetSeals: seals as Prisma.InputJsonValue } });
        if (r.count) moved += n;
        continue;
      }
      const id = row.slice(2);
      const c = await db.vaultCredential.findUnique({ where: { id }, select: credCols });
      if (!c) continue;
      const s = swapCredential(c, swaps);
      if (!s) continue;
      const r = await db.vaultCredential.updateMany({ where: { id, updatedAt: c.updatedAt }, data: s.data as Prisma.VaultCredentialUpdateManyMutationInput });
      if (r.count) moved += s.applied;
    }
    if (!moved) continue;
    total += moved;
    const what = `${moved} saved secret${moved === 1 ? "" : "s"}`;
    await recordAdminAction({
      actor: { id: "system", email: null },
      action: "connector.vault_upgrade",
      targetType: "connector", targetId: b.connector.id,
      summary: `${b.connector.name} re-sealed ${what} to its hybrid post-quantum key (cv2: X25519 + ML-KEM-768)`,
      metadata: { connectorId: b.connector.id, count: moved },
    });
    await recordConnectorEvent(b.connector.id, "info", `Re-sealed ${what} with X25519 + ML-KEM-768 (cv2)`);
  }
  return total;
}

/** All three phases for one tenant (null = self-host), each DB phase in its own scope. */
export async function runVaultUpgradePass(tenantId: string | null, where: { connectorId?: string } = {}): Promise<number> {
  const plan = await inTenant(tenantId, () => planVaultUpgrade(where));
  if (plan.length === 0) return 0;
  const got = await runVaultUpgrade(plan);
  if (got.size === 0) return 0;
  return inTenant(tenantId, () => saveVaultUpgrade(plan, got));
}

const UPGRADE_DELAY_MS = 10_000;

/** After a connector with an ML-KEM key connects: a pass for it, once its tunnel is up, outside the caller's scope. */
export function scheduleVaultUpgrade(connectorId: string): void {
  if (process.env.NODE_ENV === "test") return;
  const tenantId = multiTenantEnabled() ? currentTenantId() : null;
  outsideScope(() => {
    const t = setTimeout(() => {
      runVaultUpgradePass(tenantId, { connectorId }).catch((e) => console.error("vault: moving secrets to cv2 failed", e));
    }, UPGRADE_DELAY_MS);
    t.unref?.();
  });
}
