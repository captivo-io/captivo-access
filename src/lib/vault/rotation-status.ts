import { kemKeysOf } from "@/lib/vault/seal";
import { db } from "@/lib/db";
import { readHistory } from "@/lib/vault/history";
import { sealsOf } from "@/lib/vault/store";
import { effectiveSiteRecording } from "@/lib/recording/effective";
import { activeCheckout } from "@/lib/vault/checkout";
import { canRotate, directoriesForRotation, directoryForCredential, nativeBlocksRotation, rotationMethod, rotationMinConnector, rotationOn, windowsAccountOf, type RotationMethod, type WindowsAccount } from "@/lib/vault/rotation";
import { parseDbParams } from "@/lib/database/params";

// What the resource page shows about rotation, and what the settings API
// checks against. Server-only; nothing here can open a password.

export type RotationStatus = {
  method: RotationMethod | null;
  unsupported: string | null;
  /** A native client on it needs a password the user knows (nativeBlocksRotation). */
  native: boolean;
  /** MySQL or SQL Server with TLS off: the new password crosses the network in the clear when set (SQL Server encrypts only the sign-in). */
  cleartext: boolean;
  afterSession: boolean;
  everyDays: number | null;
  verifyDaily: boolean;
  on: boolean;
  state: string | null;
  detail: string | null;
  /** Consecutive failed attempts; changes with every new attempt, even one that fails the same way. */
  failures: number;
  rotatedAt: string | null;
  verifiedAt: string | null;
  dueAt: string | null;
  pending: boolean;
  /** Someone has the password checked out now (lib/vault/checkout.ts). */
  checkout: { id: string; who: string; until: string; reason: string } | null;
  /** "hashicorp" or "cyberark" when the credential lives in the customer's own vault (connector/vaultprovider.go). */
  vaultSource: string | null;
  /** RDP: a local account of the server or a domain account, and whether an admin said so. */
  windowsAccount: { account: WindowsAccount; chosen: boolean } | null;
  /** Administrator rights while a recorded SSH session is open (lib/vault/elevation.ts). */
  elevate: boolean;
  protocol: string;
  /** Linux, Windows, a database: this server's reconcile account. AD: the directory's reset account. */
  reconcile: { username: string; kind: "PASSWORD" | "KEY"; missingFor: string[] } | null;
  directoryReset: { username: string; host: string; port: number; missingFor: string[] } | null;
  /** RDP domain account: the directory it is rotated in, and whether an admin chose it (else worked out by rule). */
  directory: { id: string; name: string; chosen: boolean } | null;
  /** The tenant's directories, for choosing one (RDP only; empty otherwise). */
  directories: { id: string; name: string }[];
  /** The keys a reconcile account is sealed to (the resource's connectors). */
  /** `kem`: the connector's ML-KEM key when it announced one (2.97.0+): the browser seals cv2 to it. */
  keys: { connectorId: string; name: string; key: string; kem: string | null }[];
  target: { host: string; port: number; username: string };
  /** Why nothing can rotate it right now (no connector new enough, all offline). */
  waiting: string | null;
  /** The connector that last rotated it: it alone keeps a local copy (show-password). */
  rotatedBy: string | null;
  /** Earlier passwords, newest first (index = the `version` a reveal asks for). */
  history: { at: string; why: "rotated" | "replaced"; username: string }[];
};

export async function rotationStatus(siteId: string): Promise<RotationStatus | null> {
  const c = await db.vaultCredential.findUnique({
    where: { siteId },
    select: {
      protocol: true, secretKind: true, secret: true, dbParams: true, sealedTo: true, extraSeals: true, targetHost: true, targetPort: true, username: true,
      rotateAfterSession: true, rotateEveryDays: true, rotateVerifyDaily: true, rotateDueAt: true, rotatedAt: true, verifiedAt: true,
      rotationState: true, rotationDetail: true, rotationFailures: true, pendingSeals: true, reconcileUsername: true, reconcileKind: true, reconcileSeals: true,
      guacParams: true, rotationAccount: true, secretSource: true, elevate: true, history: true, directoryId: true,
      site: {
        select: {
          nativeRdp: true, nativeSsh: true, recordSessions: true,
          connector: { select: { id: true, name: true, status: true, version: true, vaultPublicKey: true, vaultKemKey: true } },
          connectorGroup: { select: { members: { orderBy: { createdAt: "asc" }, select: { connector: { select: { id: true, name: true, status: true, version: true, vaultPublicKey: true, vaultKemKey: true } } } } } },
        },
      },
    },
  });
  if (!c) return null;
  const last = c.rotatedAt
    ? await db.adminAuditEvent.findFirst({ where: { action: "resource.password_rotate", targetId: siteId }, orderBy: { timestamp: "desc" }, select: { metadata: true } })
    : null;
  const byId = (last?.metadata as { connectorId?: string } | null)?.connectorId;
  const holders = (c.site.connectorGroup ? c.site.connectorGroup.members.map((x) => x.connector) : [c.site.connector]).filter((x) => x.status !== "REVOKED");
  const dirs = c.protocol === "RDP" ? await directoriesForRotation() : [];
  const dir = c.protocol === "RDP" ? directoryForCredential(c, holders.map((h) => h.id), dirs) : null;
  const m = rotationMethod(c, dir, { directories: dirs.length > 0 });
  const keyed = holders.filter((h) => h.vaultPublicKey);
  // The directory's reset account is only ever copied to its own connectors.
  const dirKeyed = dir?.connectorIds ? keyed.filter((h) => dir.connectorIds!.includes(h.id)) : keyed;
  const seals = sealsOf(c);
  const missingAmong = (list: typeof keyed, v: unknown) => {
    const have = v && typeof v === "object" ? Object.keys(v as object) : [];
    return list.filter((h) => !have.includes(h.vaultPublicKey!)).map((h) => h.name);
  };
  const missing = (v: unknown) => missingAmong(keyed, v);
  const holdsCopy = keyed.filter((h) => seals[h.vaultPublicKey!]);
  const adUnbound = "method" in m && m.method === "ad" && !!dir?.connectorIds && !holders.some((h) => dir.connectorIds!.includes(h.id));
  const waiting = !c.sealedTo ? "The saved password is not sealed to a connector yet."
    : adUnbound ? `None of this resource's connectors is bound to the directory ${dir?.name ?? ""}. Add one to the directory's connectors.`
    : holdsCopy.some((h) => canRotate(h, "method" in m ? m.method : null)) ? null
    : holdsCopy.some((h) => h.status === "ONLINE") ? `The connectors that have this password run a version older than ${rotationMinConnector("method" in m ? m.method : null)}. Update one to rotate it.`
    : "No connector that has this password is online.";
  return {
    method: "method" in m ? m.method : null,
    unsupported: "unsupported" in m ? m.unsupported : null,
    windowsAccount: c.protocol === "RDP" && !c.secretSource ? windowsAccountOf(c) : null,
    vaultSource: c.secretSource,
    elevate: c.elevate,
    protocol: c.protocol,
    checkout: await activeCheckout(siteId).then((a) => (a ? { id: a.id, who: a.userName, until: a.endsAt.toISOString(), reason: a.reason } : null)),
    cleartext: (c.protocol === "MYSQL" || c.protocol === "MSSQL") && parseDbParams(c.dbParams, c.protocol).tls === "disable",
    native: nativeBlocksRotation({ ...c.site, recorded: await effectiveSiteRecording(c.site.recordSessions) }),
    afterSession: c.rotateAfterSession,
    everyDays: c.rotateEveryDays,
    verifyDaily: c.rotateVerifyDaily,
    on: rotationOn(c),
    state: c.rotationState,
    detail: c.rotationDetail,
    failures: c.rotationFailures,
    rotatedAt: c.rotatedAt?.toISOString() ?? null,
    verifiedAt: c.verifiedAt?.toISOString() ?? null,
    dueAt: c.rotateDueAt?.toISOString() ?? null,
    pending: c.pendingSeals != null,
    reconcile: c.reconcileUsername ? { username: c.reconcileUsername, kind: c.reconcileKind === "KEY" ? "KEY" : "PASSWORD", missingFor: missing(c.reconcileSeals) } : null,
    directoryReset: dir?.resetUsername ? { username: dir.resetUsername, host: dir.host, port: dir.port, missingFor: missingAmong(dirKeyed, dir.resetSeals) } : null,
    directory: dir?.id ? { id: dir.id, name: dir.name ?? dir.domain ?? "", chosen: !!c.directoryId } : null,
    directories: dirs.filter((d) => d.id).map((d) => ({ id: d.id!, name: d.name ?? d.domain ?? "" })),
    keys: keyed.map((h) => ({ connectorId: h.id, name: h.name, key: h.vaultPublicKey!, kem: kemKeysOf(keyed)[h.vaultPublicKey!] ?? null })),
    target: { host: c.targetHost, port: c.targetPort, username: c.username },
    waiting,
    rotatedBy: byId ? holders.find((h) => h.id === byId)?.name ?? null : null,
    history: c.secretSource ? [] : readHistory(c.history).map((h) => ({ at: h.at, why: h.why, username: h.target.username })),
  };
}
