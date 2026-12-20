import { providerLabel } from "@/lib/vault/providers";
import { workspaceTimeZone } from "@/lib/settings/timezone";
import { formatWorkspaceTime } from "@/lib/time/display";
import { dbEngineOf, MSSQL_MIN_CONNECTOR, parseDbParams } from "@/lib/database/params";
import { db } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { fetchWithTimeout } from "@/lib/net/fetch-timeout";
import { compareSemver } from "@/lib/updates/semver";
import { isSealedValue, kemKeysOf } from "@/lib/vault/seal";
import { sealsOf, splitSeals, storedSecretColumns } from "@/lib/vault/store";
import { historyAfterReplacing } from "@/lib/vault/history";
import { recordAdminAction, type AdminActor } from "@/lib/audit/admin";
import { recordConnectorEvent } from "@/lib/connector/history";
import { pushToCapability } from "@/lib/mobile/push";
import { consoleBaseUrl } from "@/lib/tenant/console-url";

// Password rotation: a connector that serves the resource generates the next
// password, changes it on the target and seals it to every connector key that
// serves the resource (connector/rotate.go). This side decides WHEN, keeps the
// sealed values, and records what happened; it never holds a password it can
// open.
//
// The order is what keeps an account from being locked out: the prepared
// password's seals are stored as "pending" before the target is touched, and
// they become the saved password only once the connector has seen the target
// take them. An answer that never comes leaves both, and the next attempt asks
// the target which one it uses.
//
// Like the group copies (reshare.ts), each pass is plan (DB) → work (network,
// unscoped: a change takes seconds and the tenant scope is a transaction) →
// save (DB), with the save conditional on the saved password not having been
// re-entered meanwhile.

/** The first connector release that rotates passwords. */
export const ROTATION_MIN_CONNECTOR = "2.45.0";
/** Database accounts (PostgreSQL, MySQL) rotate from this release on; SQL Server logins from MSSQL_MIN_CONNECTOR, the release that has it. */
export const DB_ROTATION_MIN_CONNECTOR = "2.54.0";
/** Redis and MongoDB passwords are changed from this release on. */
export const NOSQL_ROTATION_MIN_CONNECTOR = "2.78.0";
/** Local Windows accounts (over SMB) rotate from this release on. */
export const WINDOWS_ROTATION_MIN_CONNECTOR = "2.63.0";

/** After the last session ends, before the password changes (a quick reconnect keeps it). */
export const AFTER_SESSION_DELAY_MS = 60_000;

/** After a password is shown, or moved to another address, it rotates again this much later (time to use it). */
export const AFTER_REVEAL_ROTATES_MS = 2 * 60 * 60_000;

const DAY_MS = 86_400_000;

/** Retry waits after consecutive failures: 5 min, 15 min, 1 h, then every 6 h. */
export function retryDelayMs(failures: number): number {
  const steps = [5 * 60_000, 15 * 60_000, 60 * 60_000];
  return failures <= 0 ? 0 : steps[failures - 1] ?? 6 * 60 * 60_000;
}

export type RotationMethod = "linux" | "windows" | "ad" | "postgres" | "mysql" | "mssql" | "redis" | "mongodb";

export const isDbMethod = (m: RotationMethod | null | undefined) => m === "postgres" || m === "mysql" || m === "mssql" || m === "redis" || m === "mongodb";

/** The connector release a method needs. */
export function rotationMinConnector(m?: RotationMethod | null): string {
  return m === "redis" || m === "mongodb" ? NOSQL_ROTATION_MIN_CONNECTOR : m === "mssql" ? MSSQL_MIN_CONNECTOR : isDbMethod(m) ? DB_ROTATION_MIN_CONNECTOR : m === "windows" ? WINDOWS_ROTATION_MIN_CONNECTOR : ROTATION_MIN_CONNECTOR;
}

export type DirectoryForRotation = {
  enabled: boolean; host: string; port: number; security: string; caCertPem: string; insecureSkipVerify: boolean; baseDN: string;
  resetUsername: string; resetSeals: unknown;
  /** Absent in the single-directory shape some callers and tests still build. */
  id?: string; name?: string; domain?: string; netbiosName?: string; upnSuffixes?: string[];
  /** The directory's bound connectors (not revoked): only they may run its jobs or hold its reset account. */
  connectorIds?: string[];
  /** Their vault keys. */
  connectorKeys?: string[];
};

/** Why an RDP domain account has no directory, when the tenant has some. */
export const CHOOSE_DIRECTORY = "Choose the directory this account belongs to: it could not be told from the account name or the resource's connectors.";

/** The parts of an account name that say which domain it belongs to: "user@suffix", "NETBIOS\user", or the resource's domain setting. */
export function accountDomainHints(c: { username: string; guacParams?: unknown }): string[] {
  const u = c.username.trim();
  const out: string[] = [];
  const at = u.lastIndexOf("@");
  if (at > 0) out.push(u.slice(at + 1));
  const bs = u.indexOf("\\");
  if (bs > 0) out.push(u.slice(0, bs));
  const g = (c.guacParams ?? {}) as Record<string, unknown>;
  if (typeof g.domain === "string" && g.domain.trim()) out.push(g.domain.trim());
  return [...new Set(out.map((h) => h.toLowerCase()).filter((h) => h && h !== "."))];
}

/**
 * The directory an RDP domain account is rotated in:
 *   1. the one an admin chose for it (VaultCredential.directoryId);
 *   2. the one its name points at (user@suffix, NETBIOS\user, the resource's domain);
 *   3. the one directory whose connectors include one of the resource's;
 *   4. the tenant's only directory.
 * Otherwise null: the admin chooses (CHOOSE_DIRECTORY).
 */
export function directoryForCredential(
  c: { username: string; guacParams?: unknown; directoryId?: string | null },
  holderIds: string[],
  dirs: DirectoryForRotation[],
): DirectoryForRotation | null {
  if (c.directoryId) return dirs.find((d) => d.id === c.directoryId) ?? null;
  const hints = accountDomainHints(c);
  if (hints.length) {
    const byName = dirs.filter((d) => hints.some((h) => h === (d.domain ?? "").toLowerCase() || h === (d.netbiosName ?? "").toLowerCase() || (d.upnSuffixes ?? []).includes(h)));
    if (byName.length === 1) return byName[0];
  }
  const byConnector = dirs.filter((d) => (d.connectorIds ?? []).some((id) => holderIds.includes(id)));
  if (byConnector.length === 1) return byConnector[0];
  return dirs.length === 1 ? dirs[0] : null;
}

export type WindowsAccount = "local" | "domain";

/**
 * Whose account an RDP resource signs in with, when the admin has not said:
 * "name@domain", "DOMAIN\name" or a resource domain mean Active Directory;
 * a bare name or ".\name" is the server's own.
 */
export function windowsAccountOf(c: { username: string; guacParams?: unknown; rotationAccount?: string | null }): { account: WindowsAccount; chosen: boolean } {
  if (c.rotationAccount === "local" || c.rotationAccount === "domain") return { account: c.rotationAccount, chosen: true };
  const u = c.username.trim();
  const g = (c.guacParams ?? {}) as Record<string, unknown>;
  const domain = typeof g.domain === "string" ? g.domain.trim() : "";
  if (u.startsWith(".\\")) return { account: "local", chosen: false };
  if (u.includes("@") || u.includes("\\") || domain) return { account: "domain", chosen: false };
  return { account: "local", chosen: false };
}

/** How this resource's account is rotated, or why it cannot be. */
export function rotationMethod(c: { protocol: string; secretKind: string; username?: string; guacParams?: unknown; rotationAccount?: string | null; secretSource?: string | null }, dir: DirectoryForRotation | null, opts: { directories?: boolean } = {}): { method: RotationMethod } | { unsupported: string } {
  if (c.secretSource === "sshca") return { unsupported: "There is no password to rotate: every session signs in with a certificate the connector signs for two minutes." };
  if (c.secretSource) return { unsupported: `This credential lives in ${providerLabel(c.secretSource) ?? "your own vault"}: rotate it there. Captivo asks the vault each time a session needs it.` };
  if (c.secretKind !== "PASSWORD") return { unsupported: "Only passwords are rotated, not SSH keys." };
  if (c.protocol === "SSH") return { method: "linux" };
  if (c.protocol === "RDP") {
    if (windowsAccountOf({ ...c, username: c.username ?? "" }).account === "local") {
      if ((c.username ?? "").includes("@")) return { unsupported: "A local Windows account is named NAME, .\\NAME or COMPUTER\\NAME." };
      return { method: "windows" };
    }
    if (!dir && opts.directories) return { unsupported: CHOOSE_DIRECTORY };
    if (!dir || !dir.host || !dir.baseDN) return { unsupported: "A domain account is rotated in Active Directory. Set up the directory first (Settings › Directory), or mark it as a local account of the server." };
    if (dir.security !== "LDAPS" && dir.security !== "STARTTLS") return { unsupported: "Active Directory changes passwords only over an encrypted connection. Set the directory to LDAPS or StartTLS." };
    return { method: "ad" };
  }
  if (c.protocol === "POSTGRES") return { method: "postgres" };
  if (c.protocol === "MYSQL") return { method: "mysql" };
  if (c.protocol === "MSSQL") return { method: "mssql" };
  if (c.protocol === "REDIS") return { method: "redis" };
  if (c.protocol === "MONGODB") return { method: "mongodb" };
  return { unsupported: "VNC passwords are not rotated." };
}

export function canRotate(c: { status: string; version: string | null }, method?: RotationMethod | null): boolean {
  return c.status === "ONLINE" && !!c.version && compareSemver(c.version, rotationMinConnector(method)) !== -1;
}

export function rotationOn(c: { rotateAfterSession: boolean; rotateEveryDays: number | null }): boolean {
  return c.rotateAfterSession || c.rotateEveryDays != null;
}

/**
 * A native client the user signs in to themselves needs a password they know,
 * which rotation takes away. A recorded native session (SSH or RDP) is signed
 * in by Captivo with the saved password, so rotation can stay on there.
 */
export function nativeBlocksRotation(s: { nativeRdp: boolean; nativeSsh: boolean; recorded: boolean }): boolean {
  return (s.nativeRdp || s.nativeSsh) && !s.recorded;
}

/** When the schedule next rotates it (null: no schedule). */
export function nextScheduled(c: { rotateEveryDays: number | null; rotatedAt: Date | null }, now: Date): Date | null {
  if (c.rotateEveryDays == null) return null;
  const from = c.rotatedAt ?? now;
  const at = new Date(from.getTime() + c.rotateEveryDays * DAY_MS);
  return at < now ? now : at;
}

function sealMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, s] of Object.entries(v as Record<string, unknown>)) if (isSealedValue(s)) out[k] = s;
  return out;
}

type MemberRef = { id: string; name: string };
type KeyedConnector = MemberRef & { status: string; version: string | null; vaultPublicKey: string | null; vaultKemKey?: string | null };

export type RotationJob = {
  credentialId: string;
  siteId: string;
  siteName: string;
  op: "apply" | "verify";
  method: RotationMethod;
  target: { host: string; port: number; username: string };
  /** The saved columns the plan was made from; every save is conditional on them. */
  secret: string;
  sealedTo: string;
  seals: Record<string, string>;
  /** The credential's earlier passwords, so a rotation can keep the one it replaces. */
  previous: Parameters<typeof historyAfterReplacing>[0];
  pending: Record<string, string> | null;
  connector: MemberRef;
  connectorKey: string;
  /** Every live key that serves the resource: the prepared password is sealed to all. */
  recipients: string[];
  /** Recipient key → its ML-KEM key, for those that announced one: the prepared password is sealed cv2 to them. */
  recipientsKem: Record<string, string>;
  reconcile: { host: string; port: number; username: string; sealed: string; secretKey: boolean } | null;
  directory: { host: string; port: number; security: string; caCertPem: string; insecureSkipVerify: boolean; baseDN: string; domain: string } | null;
  /** A database account: how the connector connects, as the resource's sessions do. */
  db: { database: string; tls: string; caCertPem: string } | null;
  sshHostKey: string | null;
  failures: number;
  rotatedAt: Date | null;
  rotateEveryDays: number | null;
  verifyOnly: boolean;
};

export type RotationSkip = { siteId: string; siteName: string; reason: string };

const credSelect = {
  id: true, secret: true, sealedTo: true, extraSeals: true, protocol: true, secretKind: true, targetHost: true, targetPort: true, username: true, guacParams: true, dbParams: true, secretSource: true,
  rotateAfterSession: true, rotateEveryDays: true, rotateVerifyDaily: true, rotateDueAt: true, rotatedAt: true, verifiedAt: true,
  rotationFailures: true, pendingSeals: true, sshHostKey: true, reconcileUsername: true, reconcileKind: true, reconcileSeals: true, rotationAccount: true, history: true, directoryId: true,
  site: {
    select: {
      id: true, name: true,
      connector: { select: { id: true, name: true, status: true, version: true, vaultPublicKey: true, vaultKemKey: true } },
      connectorGroup: { select: { members: { orderBy: { createdAt: "asc" as const }, select: { connector: { select: { id: true, name: true, status: true, version: true, vaultPublicKey: true, vaultKemKey: true } } } } } },
    },
  },
} as const;

type CredRow = Prisma.VaultCredentialGetPayload<{ select: typeof credSelect }>;

/** The tenant's directories, as rotation needs them: each with its bound connectors and their keys. */
export async function directoriesForRotation(): Promise<DirectoryForRotation[]> {
  const rows = await db.directory.findMany({
    orderBy: [{ priority: "asc" }, { name: "asc" }],
    select: {
      id: true, name: true, domain: true, netbiosName: true, upnSuffixes: true,
      enabled: true, host: true, port: true, security: true, caCertPem: true, insecureSkipVerify: true, baseDN: true, resetUsername: true, resetSeals: true,
      connectors: { orderBy: { priority: "asc" }, select: { connector: { select: { id: true, status: true, vaultPublicKey: true } } } },
    },
  });
  return rows.map(({ connectors, ...d }) => {
    const bound = connectors.map((b) => b.connector).filter((c) => c.status !== "REVOKED");
    return { ...d, connectorIds: bound.map((c) => c.id), connectorKeys: bound.filter((c) => c.vaultPublicKey).map((c) => c.vaultPublicKey!) };
  });
}

/** The members (or the one connector) that serve the resource. */
export function holders(r: { site: { connector: KeyedConnector; connectorGroup: { members: { connector: KeyedConnector }[] } | null } }): KeyedConnector[] {
  const list = r.site.connectorGroup ? r.site.connectorGroup.members.map((m) => m.connector) : [r.site.connector];
  return list.filter((c) => c.status !== "REVOKED");
}

/**
 * One job for one credential: which connector does it, with what. A reason
 * instead when nothing can (it is planned again on the next pass).
 */
export function planJob(r: CredRow, dirs: DirectoryForRotation[] | DirectoryForRotation | null, now: Date, opts: { force?: boolean } = {}): RotationJob | RotationSkip | null {
  if (!r.sealedTo) return { siteId: r.site.id, siteName: r.site.name, reason: "The saved password is not sealed to a connector yet." };
  const due = opts.force || (r.rotateDueAt != null && r.rotateDueAt <= now);
  const verifyDue = !due && r.rotateVerifyDaily && (!r.verifiedAt || now.getTime() - r.verifiedAt.getTime() >= DAY_MS);
  if (!due && !verifyDue) return null;
  const list = Array.isArray(dirs) ? dirs : dirs ? [dirs] : [];
  const dir = r.protocol === "RDP" ? directoryForCredential(r, holders(r).map((c) => c.id), list) : null;
  const m = rotationMethod(r, dir, { directories: list.length > 0 });
  if ("unsupported" in m) return { siteId: r.site.id, siteName: r.site.name, reason: m.unsupported };

  const seals = sealsOf(r);
  const pending = r.pendingSeals ? sealMap(r.pendingSeals) : null;
  // A directory account is changed by a connector the directory is bound to:
  // only those may reach its domain controller with its reset account. A
  // directory without the binding list (the single-directory shape) limits nothing.
  const bound = m.method === "ad" && dir?.connectorIds ? new Set(dir.connectorIds) : null;
  const live = holders(r).filter((c) => c.vaultPublicKey && (!bound || bound.has(c.id)));
  if (bound && live.length === 0) {
    return { siteId: r.site.id, siteName: r.site.name, reason: `None of this resource's connectors is bound to the directory${dir?.name ? ` ${dir.name}` : ""}. Add one to the directory's connectors.` };
  }
  const recipients = [...new Set(live.map((c) => c.vaultPublicKey!))];

  const target = { host: r.targetHost, port: r.targetPort, username: r.username };
  // The reconcile account: this server's (Linux, Windows, a database), or the directory's (AD).
  let reconcileHost: { host: string; port: number; username: string; seals: Record<string, string>; secretKey: boolean } | null = null;
  if (m.method !== "ad" && r.reconcileUsername && r.reconcileSeals) {
    reconcileHost = { host: r.targetHost, port: r.targetPort, username: r.reconcileUsername, seals: sealMap(r.reconcileSeals), secretKey: r.reconcileKind === "KEY" };
  } else if (m.method === "ad" && dir?.resetUsername && dir.resetSeals) {
    const sealed = sealMap(dir.resetSeals);
    // Never hand the reset account to a connector outside the binding, even if a stray copy exists.
    const allowed = dir.connectorKeys ? Object.fromEntries(Object.entries(sealed).filter(([k]) => dir.connectorKeys!.includes(k))) : sealed;
    reconcileHost = { host: dir.host, port: dir.port, username: dir.resetUsername, seals: allowed, secretKey: false };
  }

  const able = live
    .filter((c) => canRotate(c, m.method) && seals[c.vaultPublicKey!] && (!pending || pending[c.vaultPublicKey!]))
    .sort((a, b) => Number(!!reconcileHost?.seals[b.vaultPublicKey!]) - Number(!!reconcileHost?.seals[a.vaultPublicKey!]) || a.id.localeCompare(b.id));
  const pick = able[0];
  if (!pick) {
    const why = live.some((c) => seals[c.vaultPublicKey!] && c.status === "ONLINE")
      ? `Waiting for a connector on ${rotationMinConnector(m.method)} or later that has the saved password.`
      : "Waiting for a connector that has the saved password to come online.";
    return { siteId: r.site.id, siteName: r.site.name, reason: why };
  }
  const key = pick.vaultPublicKey!;
  const guac = (r.guacParams ?? {}) as Record<string, unknown>;
  const dbp = isDbMethod(m.method) ? parseDbParams(r.dbParams, dbEngineOf(r.protocol)) : null;
  return {
    credentialId: r.id,
    siteId: r.site.id,
    siteName: r.site.name,
    op: due ? "apply" : "verify",
    method: m.method,
    target,
    secret: r.secret,
    sealedTo: r.sealedTo,
    seals,
    previous: r,
    pending,
    connector: { id: pick.id, name: pick.name },
    connectorKey: key,
    recipients,
    recipientsKem: kemKeysOf(live),
    reconcile: reconcileHost?.seals[key] ? { host: reconcileHost.host, port: reconcileHost.port, username: reconcileHost.username, sealed: reconcileHost.seals[key], secretKey: reconcileHost.secretKey } : null,
    db: dbp ? { database: dbp.database, tls: dbp.tls, caCertPem: dbp.caCertPem ?? "" } : null,
    directory: m.method === "ad" && dir ? { host: dir.host, port: dir.port, security: dir.security, caCertPem: dir.caCertPem, insecureSkipVerify: dir.insecureSkipVerify, baseDN: dir.baseDN, domain: typeof guac.domain === "string" && guac.domain.trim() ? guac.domain : dir.netbiosName ?? "" } : null,
    sshHostKey: r.sshHostKey,
    failures: r.rotationFailures,
    rotatedAt: r.rotatedAt,
    rotateEveryDays: r.rotateEveryDays,
    verifyOnly: !due,
  };
}

/** Phase 1 (scoped). `siteId` + force: "Rotate now" for one resource. */
export async function planRotations(now: Date, opts: { siteId?: string; force?: boolean } = {}): Promise<{ jobs: RotationJob[]; skipped: RotationSkip[] }> {
  const rows = await db.vaultCredential.findMany({
    where: opts.siteId
      ? { siteId: opts.siteId }
      : { sealedTo: { not: null }, OR: [{ rotateDueAt: { lte: now } }, { rotateVerifyDaily: true, OR: [{ verifiedAt: null }, { verifiedAt: { lte: new Date(now.getTime() - DAY_MS) } }] }] },
    select: credSelect,
  });
  if (rows.length === 0) return { jobs: [], skipped: [] };
  const dirs = rows.some((r) => r.protocol === "RDP") ? await directoriesForRotation() : [];
  const jobs: RotationJob[] = [];
  const skipped: RotationSkip[] = [];
  // A password somebody has checked out stands until they are done with it.
  const out = new Map((await db.credentialCheckout.findMany({ where: { siteId: { in: rows.map((r) => r.site.id) }, endedBy: null, endsAt: { gt: now } }, select: { siteId: true, endsAt: true } })).map((c) => [c.siteId, c.endsAt]));
  // The check-out's end in the workspace's zone, with the date: a check-out can run past midnight.
  const zone = out.size ? ((await workspaceTimeZone().catch(() => null)) ?? "UTC") : "UTC";
  for (const r of rows) {
    if (out.has(r.site.id)) {
      skipped.push({ siteId: r.site.id, siteName: r.site.name, reason: `The password is checked out until ${formatWorkspaceTime(out.get(r.site.id)!, "datetime", zone)}; it is changed when that ends.` });
      continue;
    }
    const j = planJob(r, dirs, now, { force: opts.force });
    if (!j) continue;
    if ("reason" in j) skipped.push(j);
    else jobs.push(j);
  }
  return { jobs, skipped };
}

// --- the network phase ---

export type ConnectorAnswer = {
  seals?: Record<string, string>;
  outcome?: string;
  reconciled?: boolean;
  outOfSync?: boolean;
  sshHostKey?: string;
  detail?: string;
  error?: string;
};

// Above the dataplane's 27 s stream deadline (and the connector's 24 s), below
// the slow route budget: "Reveal" waits on it inside a request. A change that
// takes longer comes back "unknown" -- both passwords are kept and the next
// attempt asks the target which one it took.
const ROTATE_TIMEOUT_MS = 29_000;

export type RotateCall = (connectorId: string, request: Record<string, unknown>) => Promise<ConnectorAnswer>;

/** The dataplane relays one request to the connector (dataplane/main.go /vault-rotate). */
export const callConnector: RotateCall = async (connectorId, request) => {
  const base = (process.env.DATAPLANE_URL || "http://access-dataplane:3102").replace(/\/+$/, "");
  const res = await fetchWithTimeout(`${base}/vault-rotate`, {
    timeoutMs: ROTATE_TIMEOUT_MS,
    method: "POST",
    headers: { "content-type": "application/json", "x-dataplane-secret": process.env.DATAPLANE_SECRET ?? "" },
    body: JSON.stringify({ connectorId, request }),
  }).catch(() => null);
  if (!res) return { error: "The data plane did not answer." };
  const data = (await res.json().catch(() => null)) as ConnectorAnswer | null;
  if (!res.ok) return { error: data?.error === "connector offline" ? "The connector is offline." : `The connector did not answer (${data?.error ?? res.status}).` };
  return data ?? { error: "The connector's answer was unreadable." };
};

function baseRequest(j: RotationJob, op: string): Record<string, unknown> {
  return {
    op, method: j.method, host: j.target.host, port: String(j.target.port), username: j.target.username,
    current: j.seals[j.connectorKey], label: j.siteName,
    ...(j.sshHostKey ? { sshHostKey: j.sshHostKey } : {}),
    ...(j.reconcile ? { reconcile: { host: j.reconcile.host, port: String(j.reconcile.port), username: j.reconcile.username, sealed: j.reconcile.sealed, secretKey: j.reconcile.secretKey } } : {}),
    ...(j.db ? { db: { database: j.db.database, tls: j.db.tls, caCertPem: j.db.caCertPem } } : {}),
    ...(j.directory ? { directory: { host: j.directory.host, port: String(j.directory.port), security: j.directory.security, caCertPem: j.directory.caCertPem, insecureSkipVerify: j.directory.insecureSkipVerify, baseDn: j.directory.baseDN, domain: j.directory.domain } } : {}),
  };
}

/** Keeps only seals for the keys asked for, in the sealed format, for all of them. */
export function acceptPrepared(j: RotationJob, seals: Record<string, string> | undefined): Record<string, string> | null {
  if (!seals) return null;
  const out: Record<string, string> = {};
  for (const k of j.recipients) {
    if (!isSealedValue(seals[k])) return null;
    out[k] = seals[k];
  }
  return out;
}

export type RotationResult =
  | { kind: "rotated"; seals: Record<string, string>; reconciled: boolean; outOfSync: boolean; sshHostKey?: string; detail?: string }
  | { kind: "failed"; detail: string; outOfSync: boolean; keepPending: boolean; sshHostKey?: string }
  | { kind: "unknown"; detail: string; sshHostKey?: string }
  | { kind: "verified"; sshHostKey?: string }
  | { kind: "mismatch"; sshHostKey?: string }
  | { kind: "busy" }
  | { kind: "stale" };

export type Scoped = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * Phase 2 (unscoped, but saves the prepared seals through `scoped` before the
 * target is touched). `busy` = a session on the resource is open.
 */
export async function runJob(j: RotationJob, scoped: Scoped, deps: { call?: RotateCall; liveSites?: () => Promise<Set<string> | null> } = {}): Promise<RotationResult> {
  const call = deps.call ?? callConnector;
  if (j.verifyOnly) {
    const a = await call(j.connector.id, { ...baseRequest(j, "verify"), ...(j.pending?.[j.connectorKey] ? { pending: j.pending[j.connectorKey] } : {}) });
    if (a.error) return { kind: "failed", detail: a.error, outOfSync: false, keepPending: true };
    if (a.outcome === "ok") return { kind: "verified", sshHostKey: a.sshHostKey };
    if (a.outcome === "pending" && j.pending) return { kind: "rotated", seals: j.pending, reconciled: false, outOfSync: false, sshHostKey: a.sshHostKey };
    return { kind: "mismatch", sshHostKey: a.sshHostKey };
  }

  // Never under a session: the session signed in with the current password.
  const live = await (deps.liveSites ?? liveGatewaySiteIds)();
  if (!live || live.has(j.siteId)) return { kind: "busy" };

  let pending = j.pending;
  if (!pending) {
    const a = await call(j.connector.id, { ...baseRequest(j, "prepare"), to: j.recipients, toKem: j.recipientsKem ?? {} });
    if (a.error) return { kind: "failed", detail: a.error, outOfSync: false, keepPending: false };
    const accepted = acceptPrepared(j, a.seals);
    if (!accepted) return { kind: "failed", detail: "The connector's prepared password was incomplete.", outOfSync: false, keepPending: false };
    const saved = await scoped(() => db.vaultCredential.updateMany({
      where: { id: j.credentialId, secret: j.secret, sealedTo: j.sealedTo, pendingSeals: { equals: Prisma.AnyNull } },
      data: { pendingSeals: accepted as Prisma.InputJsonValue, pendingAt: new Date() },
    })).catch(() => ({ count: 0 }));
    if (saved.count === 0) return { kind: "stale" };
    pending = accepted;
  }

  const a = await call(j.connector.id, { ...baseRequest(j, "apply"), pending: pending[j.connectorKey] });
  // No answer: the target may have taken it. Both stay until the next attempt asks.
  if (a.error) return { kind: "unknown", detail: a.error };
  switch (a.outcome) {
    case "rotated":
    case "already":
      return { kind: "rotated", seals: pending, reconciled: !!a.reconciled, outOfSync: !!a.outOfSync, sshHostKey: a.sshHostKey, detail: a.detail };
    case "failed":
      return { kind: "failed", detail: a.detail || "The target refused the change.", outOfSync: !!a.outOfSync, keepPending: false, sshHostKey: a.sshHostKey };
    default:
      return { kind: "unknown", detail: a.detail || "The connector could not tell whether the target took the new password.", sshHostKey: a.sshHostKey };
  }
}

/** Gateway sessions open now, by resource; null when the data plane does not answer (then nothing rotates). */
export async function liveGatewaySiteIds(): Promise<Set<string> | null> {
  const base = (process.env.DATAPLANE_URL || "http://access-dataplane:3102").replace(/\/+$/, "");
  try {
    const res = await fetchWithTimeout(`${base}/sessions`, { timeoutMs: 5_000, headers: { "x-dataplane-secret": process.env.DATAPLANE_SECRET ?? "" }, cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json()) as { siteId?: string }[] | null;
    return new Set((Array.isArray(data) ? data : []).map((s) => s.siteId ?? "").filter(Boolean));
  } catch {
    return null;
  }
}

// --- the save phase ---

const SYSTEM: AdminActor = { id: "system", email: null };

/** Phase 3 (scoped): store the outcome, record it, raise what needs a person. */
export async function saveResult(j: RotationJob, r: RotationResult, actor: AdminActor | null, now = new Date()): Promise<void> {
  const who = actor ?? SYSTEM;
  const same = { id: j.credentialId, secret: j.secret, sealedTo: j.sealedTo };
  const hostKey = !j.sshHostKey && "sshHostKey" in r && r.sshHostKey ? { sshHostKey: r.sshHostKey } : {};
  const account = `${j.target.username}@${j.target.host}`;
  switch (r.kind) {
    case "busy":
      return; // still due: the session's close plans it again
    case "stale":
      return; // re-entered meanwhile: the new password stands
    case "verified":
      await db.vaultCredential.updateMany({ where: same, data: { verifiedAt: now, ...hostKey } });
      return;
    case "mismatch": {
      const res = await db.vaultCredential.updateMany({
        where: same,
        // With a reconcile account a rotation resets it now; without one a person has to.
        data: { verifiedAt: now, rotationState: "out_of_sync", rotationDetail: "The saved password no longer signs in.", ...(j.reconcile ? { rotateDueAt: now } : {}), ...hostKey },
      });
      // With a reconcile account the reset that follows says it (rotation-pass.ts), once.
      if (res.count && !j.reconcile) await raise(j, who, "out_of_sync", `The saved password of ${account} no longer signs in on ${j.siteName}: it was changed outside Captivo. Enter it again or add a reconcile account.`);
      return;
    }
    case "rotated": {
      const stored = splitSeals(r.seals, [j.connectorKey, ...j.recipients]);
      // The password this one replaces stays reachable (src/lib/vault/history.ts).
      const history = historyAfterReplacing(j.previous, "rotated", now);
      const res = await db.vaultCredential.updateMany({
        where: same,
        data: {
          ...storedSecretColumns(stored),
          ...(history !== undefined ? { history } : {}),
          pendingSeals: Prisma.DbNull, pendingAt: null, rotatedAt: now, verifiedAt: now,
          rotationState: "ok", rotationDetail: r.reconciled ? (j.method === "ad" ? "Set by the directory's password reset account." : "Set by the reconcile account.") : null, rotationFailures: 0,
          rotateDueAt: nextScheduled({ rotateEveryDays: j.rotateEveryDays, rotatedAt: now }, now),
          ...hostKey,
        },
      });
      if (!res.count) return;
      await recordAdminAction({
        actor: who, action: "resource.password_rotate", targetType: "resource", targetId: j.siteId,
        summary: `Rotated the password of ${account} on "${j.siteName}"${r.reconciled ? ` (reset by ${j.reconcile?.username ?? "the reconcile account"})` : ""}`,
        metadata: { connectorId: j.connector.id, method: j.method, reconciled: r.reconciled, outOfSync: r.outOfSync },
      });
      await recordConnectorEvent(j.connector.id, "info", `Rotated the password of ${account} (${j.siteName})`);
      await raise(j, who, "rotation_ok", `The password of ${account} on ${j.siteName} was rotated.`);
      if (r.outOfSync) await raise(j, who, "out_of_sync", `The saved password of ${account} on ${j.siteName} had been changed outside Captivo. The reconcile account reset it.`);
      return;
    }
    case "failed":
    case "unknown": {
      const failures = j.failures + 1;
      const state = r.kind === "unknown" ? "unknown" : r.outOfSync ? "out_of_sync" : "failed";
      const res = await db.vaultCredential.updateMany({
        where: same,
        data: {
          rotationState: state, rotationDetail: r.detail.slice(0, 500), rotationFailures: failures,
          rotateDueAt: new Date(now.getTime() + retryDelayMs(failures)),
          ...(r.kind === "failed" && !r.keepPending ? { pendingSeals: Prisma.DbNull, pendingAt: null } : {}),
          ...hostKey,
        },
      });
      if (!res.count) return;
      await recordAdminAction({
        actor: who, action: "resource.password_rotate_failed", targetType: "resource", targetId: j.siteId,
        summary: `Could not rotate the password of ${account} on "${j.siteName}": ${r.detail}`.slice(0, 500),
        metadata: { connectorId: j.connector.id, method: j.method, state, failures },
      });
      await recordConnectorEvent(j.connector.id, "warn", `Password rotation for ${account} (${j.siteName}): ${r.detail}`);
      // Once per run of failures, not every retry.
      if (failures === 1) await raise(j, who, state === "out_of_sync" ? "out_of_sync" : "rotation_failed", `Password rotation failed on ${j.siteName}: ${r.detail}`);
      return;
    }
  }
}

async function raise(j: RotationJob, _who: AdminActor, type: "rotation_failed" | "out_of_sync" | "rotation_ok", detail: string): Promise<void> {
  try {
    await db.notification.create({ data: { type, siteId: j.siteId, siteName: j.siteName, detail: detail.slice(0, 500) } });
  } catch (e) {
    // Best-effort, like the health notifications, but not silent: a bell that
    // never rings is otherwise indistinguishable from nothing having happened.
    console.error("rotation notification failed:", type, e);
  }
  // A success is told in the bell only; the phone is for what needs someone.
  if (type === "rotation_ok") return;
  try {
    await pushToCapability("read_console", { title: type === "out_of_sync" ? "Password changed outside Captivo" : "Password rotation failed", body: detail.slice(0, 180), data: { type, siteId: j.siteId, origin: await consoleBaseUrl() } });
  } catch {
    // A push never decides anything.
  }
}

