import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { fetchWithTimeout } from "@/lib/net/fetch-timeout";
import { isSealedValue, kemKeysOf } from "@/lib/vault/seal";
import { canRotate } from "@/lib/vault/rotation";
import { recordAdminAction } from "@/lib/audit/admin";
import { recordConnectorEvent } from "@/lib/connector/history";

// The reconcile accounts of password rotation, copied to connectors that came
// later -- the same copying as reshare.ts does for resource passwords, with
// the reconcile seal's own additional data ("reconcile,..."). A connector's
// copy of a Linux resource's reconcile account goes to the resource's other
// connectors; a directory's reset account goes to that directory's bound
// connectors only, and a copy held by a connector that left the binding (or
// was revoked) is dropped.

type Ref = { id: string; name: string };
type Connector = Ref & { status: string; version: string | null; vaultPublicKey: string | null; vaultKemKey?: string | null };

export type ReconcileCopy = {
  owner: { kind: "site"; credentialId: string; siteName: string; username: string } | { kind: "directory"; directoryId: string; directoryName: string; username: string };
  host: string;
  port: number;
  username: string;
  seals: Record<string, string>;
  source: Ref;
  sourceKey: string;
  to: Record<string, Ref>;
  /** Recipient key → its ML-KEM key, for the connectors that announced one (hybrid cv2). */
  toKem: Record<string, string>;
};

function sealMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, s] of Object.entries(v as Record<string, unknown>)) if (isSealedValue(s)) out[k] = s;
  return out;
}

/** Who lacks a copy, and who (online, on a rotating release, holding one) gives it. */
export function planCopy(seals: Record<string, string>, holders: Connector[]): { source: Ref; sourceKey: string; to: Record<string, Ref>; toKem: Record<string, string> } | null {
  const live = holders.filter((c) => c.status !== "REVOKED" && c.vaultPublicKey);
  const to: Record<string, Ref> = {};
  for (const c of live) if (!seals[c.vaultPublicKey!]) to[c.vaultPublicKey!] = { id: c.id, name: c.name };
  if (Object.keys(to).length === 0) return null;
  const source = [...live].sort((a, b) => a.id.localeCompare(b.id)).find((c) => seals[c.vaultPublicKey!] && canRotate(c));
  if (!source) return null;
  return { source: { id: source.id, name: source.name }, sourceKey: source.vaultPublicKey!, to, toKem: Object.fromEntries(Object.entries(kemKeysOf(live)).filter(([k]) => to[k])) };
}

const conn = { select: { id: true, name: true, status: true, version: true, vaultPublicKey: true, vaultKemKey: true } } as const;

/** Phase 1 (scoped). */
export async function planReconcileCopies(): Promise<ReconcileCopy[]> {
  const out: ReconcileCopy[] = [];
  const creds = await db.vaultCredential.findMany({
    where: { reconcileUsername: { not: null }, site: { connectorGroupId: { not: null } } },
    select: { id: true, targetHost: true, targetPort: true, reconcileUsername: true, reconcileSeals: true, site: { select: { name: true, connectorGroup: { select: { members: { select: { connector: conn } } } } } } },
  });
  for (const c of creds) {
    const seals = sealMap(c.reconcileSeals);
    const p = planCopy(seals, c.site.connectorGroup?.members.map((m) => m.connector) ?? []);
    if (p) out.push({ owner: { kind: "site", credentialId: c.id, siteName: c.site.name, username: c.reconcileUsername! }, host: c.targetHost, port: c.targetPort, username: c.reconcileUsername!, seals, ...p });
  }
  const dirs = await db.directory.findMany({
    where: { resetUsername: { not: "" } },
    select: { id: true, name: true, host: true, port: true, resetUsername: true, resetSeals: true, connectors: { orderBy: { priority: "asc" }, select: { connector: conn } } },
  });
  for (const dir of dirs) {
    if (!dir.resetSeals) continue;
    const bound = dir.connectors.map((b) => b.connector).filter((c) => c.status !== "REVOKED");
    const all = sealMap(dir.resetSeals);
    const seals = await pruneDirectorySeals(dir, all, bound);
    const p = planCopy(seals, bound);
    if (p) out.push({ owner: { kind: "directory", directoryId: dir.id, directoryName: dir.name, username: dir.resetUsername }, host: dir.host, port: dir.port, username: dir.resetUsername, seals, ...p });
  }
  return out;
}

/** Drops the reset account's copies held outside the directory's binding; returns what stays. */
async function pruneDirectorySeals(dir: { id: string; name: string; resetUsername: string }, seals: Record<string, string>, bound: Connector[]): Promise<Record<string, string>> {
  const keep = new Set(bound.filter((c) => c.vaultPublicKey).map((c) => c.vaultPublicKey!));
  const dropped = Object.keys(seals).filter((k) => !keep.has(k));
  if (dropped.length === 0) return seals;
  const kept = Object.fromEntries(Object.entries(seals).filter(([k]) => keep.has(k)));
  const done = await db.directory.updateMany({
    where: { id: dir.id, resetUsername: dir.resetUsername },
    data: Object.keys(kept).length ? { resetSeals: kept as Prisma.InputJsonValue } : { resetUsername: "", resetSeals: Prisma.DbNull },
  });
  if (done.count === 0) return kept;
  const holders = await db.connector.findMany({ where: { vaultPublicKey: { in: dropped } }, select: { name: true } });
  await recordAdminAction({
    actor: { id: "system", email: null }, action: "config.directory_reset_account", targetType: "directory", targetId: dir.id,
    summary: Object.keys(kept).length
      ? `Removed the password reset account (${dir.resetUsername}) of ${dir.name} from ${holders.map((h) => h.name).join(", ") || `${dropped.length} connector key(s)`}: no longer bound to the directory`
      : `Removed the password reset account (${dir.resetUsername}) of ${dir.name}: none of its connectors is bound to the directory any more`,
    metadata: { directoryId: dir.id, droppedKeys: dropped.length },
  });
  return kept;
}

/** Phase 2 (unscoped). Index in the plan → recipient key → seal. */
export async function runReconcileCopies(plan: ReconcileCopy[]): Promise<Map<number, Record<string, string>>> {
  const out = new Map<number, Record<string, string>>();
  const base = (process.env.DATAPLANE_URL || "http://access-dataplane:3102").replace(/\/+$/, "");
  for (const [i, c] of plan.entries()) {
    const res = await fetchWithTimeout(`${base}/vault-reseal`, {
      timeoutMs: 25_000,
      method: "POST",
      headers: { "content-type": "application/json", "x-dataplane-secret": process.env.DATAPLANE_SECRET ?? "" },
      body: JSON.stringify({ connectorId: c.source.id, items: [{ id: String(i), sealed: c.seals[c.sourceKey], host: c.host, port: String(c.port), username: c.username, to: Object.keys(c.to), toKem: c.toKem, purpose: "reconcile" }] }),
    }).catch(() => null);
    if (!res?.ok) continue;
    const data = (await res.json().catch(() => null)) as { items?: { id?: unknown; seals?: unknown }[] } | null;
    const r = data?.items?.find((x) => x.id === String(i));
    if (!r?.seals || typeof r.seals !== "object") continue;
    const seals: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.seals as Record<string, unknown>)) if (c.to[k] && isSealedValue(v)) seals[k] = v;
    if (Object.keys(seals).length) out.set(i, seals);
  }
  return out;
}

/** Phase 3 (scoped): merge into what is stored now, if it is still the same account. */
export async function saveReconcileCopies(plan: ReconcileCopy[], got: Map<number, Record<string, string>>): Promise<number> {
  let n = 0;
  for (const [i, copies] of got) {
    const c = plan[i];
    let fresh = copies;
    if (c.owner.kind === "site") {
      const row = await db.vaultCredential.findFirst({ where: { id: c.owner.credentialId, reconcileUsername: c.username, targetHost: c.host, targetPort: c.port }, select: { reconcileSeals: true } });
      if (!row) continue;
      await db.vaultCredential.update({ where: { id: c.owner.credentialId }, data: { reconcileSeals: { ...sealMap(row.reconcileSeals), ...fresh } as Prisma.InputJsonValue } });
    } else {
      const row = await db.directory.findFirst({
        where: { id: c.owner.directoryId, resetUsername: c.username, host: c.host, port: c.port },
        select: { resetSeals: true, connectors: { select: { connector: { select: { status: true, vaultPublicKey: true } } } } },
      });
      if (!row) continue;
      // Merge only copies for connectors still bound now.
      const bound = new Set(row.connectors.map((b) => b.connector).filter((k) => k.status !== "REVOKED" && k.vaultPublicKey).map((k) => k.vaultPublicKey!));
      fresh = Object.fromEntries(Object.entries(fresh).filter(([k]) => bound.has(k)));
      if (Object.keys(fresh).length === 0) continue;
      await db.directory.update({ where: { id: c.owner.directoryId }, data: { resetSeals: { ...sealMap(row.resetSeals), ...fresh } as Prisma.InputJsonValue } });
    }
    n++;
    const what = c.owner.kind === "site" ? `the reconcile account (${c.username}) of ${c.owner.siteName}` : `the password reset account (${c.username}) of the directory ${c.owner.directoryName}`;
    for (const k of Object.keys(fresh)) {
      const to = c.to[k];
      await recordAdminAction({
        actor: { id: "system", email: null }, action: "connector.vault_reshare", targetType: "connector", targetId: to.id,
        summary: `${c.source.name} copied ${what} to ${to.name}`,
        metadata: { fromConnectorId: c.source.id, toConnectorId: to.id, purpose: "reconcile" },
      });
      await recordConnectorEvent(to.id, "info", `Received ${what} from ${c.source.name}`);
    }
  }
  return n;
}
