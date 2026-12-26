import { db } from "@/lib/db";
import { currentTenantId } from "@/lib/tenant/context";
import { isRecordingKey } from "@/lib/recording/key";

/**
 * Erasure of a recording whose bytes are not ours to delete.
 *
 * The content lives on the customer's connector, so an administrator's deletion is a
 * REQUEST, not an act: the row is marked pending, the connector is asked on its next
 * policy push, and the row is removed only once the connector confirms.
 *
 * The consequence is real and must be surfaced, never smoothed over: while a
 * connector is offline, an accepted erasure has not happened. Reporting it as done
 * would be a false compliance claim.
 *
 * A recording with copies on other members of its connector group is held by
 * several connectors, and the erasure is complete only when EVERY holder has
 * confirmed: the original (`originPurgedAt`) and each copy (`RecordingReplica.purgedAt`).
 * The row goes with the last confirmation.
 *
 * A recording that names no connector (from before 2.46.0, whose resource was
 * deleted) has an unknown holder. Its erasure is asked of every connector in the
 * workspace, each confirmation is kept (`purgeConfirmedBy`; a connector that never
 * had it confirms too), and the original counts as erased once all of them have.
 */

/** Mark a recording for erasure. Returns false when it does not exist. */
export async function requestErasure(id: string): Promise<boolean> {
  const rec = await db.sessionRecording.findUnique({ where: { id }, select: { id: true } });
  if (!rec) return false;
  await db.sessionRecording.update({
    where: { id },
    data: { purgePendingAt: new Date() },
  });
  return true;
}

/**
 * Recording keys this tenant still owes the connectors, grouped per connector.
 * A pending row every holder already confirmed is removed on the way: it owes
 * nothing, and leaving it would show an erasure as pending forever.
 */
export async function pendingErasuresByConnector(): Promise<Map<string, string[]>> {
  const pending = await db.sessionRecording.findMany({
    where: { purgePendingAt: { not: null } },
    select: { id: true, recordingKey: true, siteId: true, connectorId: true, originPurgedAt: true, purgeConfirmedBy: true, replicas: { select: { connectorId: true, purgedAt: true } } },
  });
  if (pending.length === 0) return new Map();
  let everyConnector: string[] | null = null;

  const sites = await db.site.findMany({
    where: { id: { in: [...new Set(pending.map((p) => p.siteId))] } },
    select: { id: true, connectorId: true },
  });
  const connectorBySite = new Map(sites.map((s) => [s.id, s.connectorId]));

  const out = new Map<string, string[]>();
  const owe = (connectorId: string, key: string) => {
    const list = out.get(connectorId) ?? [];
    if (!list.includes(key)) list.push(key);
    out.set(connectorId, list);
  };
  for (const p of pending) {
    // A key that names no recording (planted before 2.111.0) is never sent to a
    // connector: an older one would erase the directory above it. There is
    // nothing stored under it, so its row goes.
    if (!isRecordingKey(p.recordingKey)) {
      await db.sessionRecording.deleteMany({ where: { id: p.id } });
      continue;
    }
    // Every holder already confirmed, but the row stayed: a race between two
    // confirmations left it behind before 2.92.2. Nothing is owed, so it goes now.
    if (isSettled(p)) {
      await db.sessionRecording.deleteMany({ where: { id: p.id, purgePendingAt: { not: null } } });
      continue;
    }
    // A connector group's recording is on the member that carried it.
    const connectorId = p.connectorId ?? connectorBySite.get(p.siteId);
    if (connectorId && !p.originPurgedAt) owe(connectorId, p.recordingKey);
    // No connector named: every connector in the workspace is asked. With none
    // left it stays pending on purpose: silently dropping it would report an
    // erasure that no one performed.
    if (!connectorId && !p.originPurgedAt) {
      everyConnector ??= await workspaceConnectors();
      for (const c of everyConnector) if (!(p.purgeConfirmedBy ?? []).includes(c)) owe(c, p.recordingKey);
    }
    // Every member holding a copy owes the erasure too.
    for (const r of p.replicas ?? []) if (!r.purgedAt) owe(r.connectorId, p.recordingKey);
  }
  return out;
}

/**
 * Apply a connector's confirmation: the bytes are gone from THAT connector. With
 * its `connectorId` the confirmation is recorded against the holder (the original
 * or a copy) and the index row goes when the last holder has confirmed. Without
 * one -- how a confirmation arrived before copies existed -- it deletes the row.
 * Only rows that were actually pending are touched: a confirmation for something
 * nobody asked to erase must not delete an administrator's recording.
 */
export async function confirmErasures(recordingKeys: string[], connectorId?: string): Promise<number> {
  if (recordingKeys.length === 0) return 0;
  if (connectorId) return confirmHolder(recordingKeys, connectorId);
  const res = await db.sessionRecording.deleteMany({
    where: {
      tenantId: currentTenantId(),
      recordingKey: { in: recordingKeys },
      purgePendingAt: { not: null },
    },
  });
  return res.count;
}

async function confirmHolder(recordingKeys: string[], connectorId: string): Promise<number> {
  const tenantId = currentTenantId();
  const pending = await db.sessionRecording.findMany({
    where: { tenantId, recordingKey: { in: recordingKeys }, purgePendingAt: { not: null } },
    select: { id: true, siteId: true, connectorId: true, originPurgedAt: true, purgeConfirmedBy: true, replicas: { select: { connectorId: true, purgedAt: true } } },
  });
  if (pending.length === 0) return 0;
  let everyConnector: string[] | null = null;
  const sites = await db.site.findMany({
    where: { id: { in: [...new Set(pending.filter((p) => !p.connectorId).map((p) => p.siteId))] } },
    select: { id: true, connectorId: true },
  });
  const connectorBySite = new Map(sites.map((s) => [s.id, s.connectorId]));
  const now = new Date();
  let deleted = 0;
  for (const rec of pending) {
    const origin = rec.connectorId ?? connectorBySite.get(rec.siteId) ?? null;
    let originDone = rec.originPurgedAt !== null;
    if (origin === connectorId && !originDone) {
      await db.sessionRecording.update({ where: { id: rec.id }, data: { originPurgedAt: now } });
      originDone = true;
    } else if (origin === null && !originDone) {
      // Unknown holder: this connector has it no more (or never had it). The
      // original is erased once every connector in the workspace has said so.
      const confirmed = [...new Set([...(rec.purgeConfirmedBy ?? []), connectorId])];
      everyConnector ??= await workspaceConnectors();
      originDone = unknownHolderErased(everyConnector, confirmed);
      await db.sessionRecording.update({
        where: { id: rec.id },
        data: originDone ? { purgeConfirmedBy: confirmed, originPurgedAt: now } : { purgeConfirmedBy: confirmed },
      });
    }
    await db.recordingReplica.updateMany({ where: { recordingId: rec.id, connectorId, purgedAt: null }, data: { purgedAt: now } });
    // Decided on a fresh read, not on the snapshot above: the original and a copy
    // confirming at the same moment each saw the other still owing, and neither
    // deleted the row (2.92.1). Read after both writes, at least one sees both.
    if (originDone && (await erasureSettled(rec.id))) {
      const res = await db.sessionRecording.deleteMany({ where: { id: rec.id, purgePendingAt: { not: null } } });
      deleted += res.count;
    }
  }
  return deleted;
}

/**
 * Whether every holder of a pending erasure has confirmed it, read now: the
 * original marked erased and no copy still owing. An original nobody names is
 * marked erased only once every connector confirmed (unknownHolderErased), so a
 * workspace with no connectors left keeps it pending, as it must.
 */
async function erasureSettled(recordingId: string): Promise<boolean> {
  const rec = await db.sessionRecording.findUnique({
    where: { id: recordingId },
    select: { originPurgedAt: true, replicas: { select: { purgedAt: true } } },
  });
  return !!rec && isSettled(rec);
}

/** Pure: the original is erased and every copy confirmed. */
export function isSettled(rec: { originPurgedAt?: Date | null; replicas?: { purgedAt: Date | null }[] | null }): boolean {
  return rec.originPurgedAt != null && (rec.replicas ?? []).every((r) => r.purgedAt != null);
}

/**
 * Who still owes an erasure of this recording, by connector id: the original and
 * the copies that have not confirmed. Empty once all have.
 */
export async function holdersOwing(recordingId: string): Promise<string[]> {
  const rec = await db.sessionRecording.findUnique({
    where: { id: recordingId },
    select: { siteId: true, connectorId: true, originPurgedAt: true, purgeConfirmedBy: true, replicas: { select: { connectorId: true, purgedAt: true } } },
  });
  if (!rec) return [];
  const out: string[] = [];
  let origin = rec.connectorId;
  if (!origin) origin = (await db.site.findUnique({ where: { id: rec.siteId }, select: { connectorId: true } }))?.connectorId ?? null;
  if (origin && !rec.originPurgedAt) out.push(origin);
  if (!origin && !rec.originPurgedAt) {
    for (const c of await workspaceConnectors()) if (!(rec.purgeConfirmedBy ?? []).includes(c)) out.push(c);
  }
  for (const r of rec.replicas) if (!r.purgedAt && !out.includes(r.connectorId)) out.push(r.connectorId);
  return out;
}

/** Every connector of the current workspace, by id. */
async function workspaceConnectors(): Promise<string[]> {
  const rows = await db.connector.findMany({ select: { id: true } });
  return rows.map((c) => c.id);
}

/**
 * Whether a recording with no known holder is erased: at least one connector
 * confirmed, and every connector the workspace has now did. A connector removed
 * since is not waited for; it can no longer be asked.
 */
export function unknownHolderErased(workspace: string[], confirmed: string[]): boolean {
  return confirmed.length > 0 && workspace.every((c) => confirmed.includes(c));
}

/**
 * Apply a retention sweep report: the connector removed N recordings older than the
 * window, so drop index rows whose bytes can no longer exist. Age is measured on the
 * index's own lastEventAt, which is what the connector's directory mtime tracks.
 */
export async function trimIndexAfterRetention(retentionDays: number): Promise<number> {
  if (retentionDays <= 0) return 0;
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const res = await db.sessionRecording.deleteMany({
    where: { tenantId: currentTenantId(), lastEventAt: { lt: cutoff } },
  });
  return res.count;
}

/** What a pending erasure is waiting for, as the recordings list shows it. */
export type ErasureWait = {
  /** Every holder confirmed; the row goes on the next connector check-in. */
  settled?: boolean;
  /** Connectors still to confirm that exist, with when an offline one was last seen. */
  connectors: { name: string; online: boolean; lastSeenAt: string | null }[];
  /** Holders still to confirm that were removed from the workspace (they can never confirm). */
  removed: number;
};

/** ErasureWait for each of these pending recordings, by recording id. */
export async function erasureWaits(recordingIds: string[]): Promise<Map<string, ErasureWait>> {
  const out = new Map<string, ErasureWait>();
  if (recordingIds.length === 0) return out;
  const owing = new Map<string, string[]>();
  const settled = new Set<string>();
  for (const id of recordingIds) {
    owing.set(id, await holdersOwing(id));
    if (await erasureSettled(id)) settled.add(id);
  }
  const ids = [...new Set([...owing.values()].flat())];
  const found = ids.length
    ? await db.connector.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, status: true, lastSeenAt: true } })
    : [];
  const byId = new Map(found.map((c) => [c.id, c]));
  for (const [id, list] of owing) {
    const w: ErasureWait = { connectors: [], removed: 0, ...(settled.has(id) ? { settled: true } : {}) };
    for (const cid of list) {
      const c = byId.get(cid);
      if (!c) { w.removed++; continue; }
      w.connectors.push({ name: c.name, online: c.status === "ONLINE", lastSeenAt: c.lastSeenAt ? c.lastSeenAt.toISOString() : null });
    }
    out.set(id, w);
  }
  return out;
}
