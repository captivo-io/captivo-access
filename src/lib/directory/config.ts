import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { encrypt, decrypt } from "@/lib/crypto";
import { currentTenantId } from "@/lib/tenant/context";
import { asSecurity, asUserAttribute, keepSealsFor, type DirectoryInput, type DirectorySecurity, type UserAttribute } from "@/lib/directory/shape";

export type { DirectorySecurity, UserAttribute } from "@/lib/directory/shape";

// The tenant's directories (Directory + DirectoryConnector). Every read and write
// here runs under the request's tenant scope, so RLS keeps them to the tenant.

export type BoundConnector = {
  id: string;
  name: string;
  status: string;
  online: boolean;
  version: string | null;
  vaultPublicKey: string | null;
  /** Failover order, lower first. */
  priority: number;
};

export type DirectoryView = {
  id: string;
  name: string;
  enabled: boolean;
  domain: string;
  netbiosName: string;
  upnSuffixes: string[];
  emailDomains: string[];
  userAttribute: UserAttribute;
  priority: number;
  host: string;
  port: number;
  security: DirectorySecurity;
  insecureSkipVerify: boolean;
  caCertPem: string;
  baseDN: string;
  bindDN: string;
  hasBindPassword: boolean;
  resetUsername: string;
  /** The vault keys the reset account is sealed to. */
  resetKeys: string[];
  lastTestedAt: Date | null;
  lastTestOk: boolean | null;
  lastTestDetail: string | null;
  /** Bound connectors that are not revoked, in failover order. */
  connectors: BoundConnector[];
};

const viewSelect = {
  id: true, name: true, enabled: true, domain: true, netbiosName: true, upnSuffixes: true, emailDomains: true, userAttribute: true, priority: true,
  host: true, port: true, security: true, insecureSkipVerify: true, caCertPem: true, baseDN: true, bindDN: true, bindPassword: true,
  resetUsername: true, resetSeals: true, lastTestedAt: true, lastTestOk: true, lastTestDetail: true,
  connectors: {
    orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    select: { priority: true, connector: { select: { id: true, name: true, status: true, version: true, vaultPublicKey: true } } },
  },
} satisfies Prisma.DirectorySelect;

type Row = Prisma.DirectoryGetPayload<{ select: typeof viewSelect }>;

function toView(d: Row): DirectoryView {
  return {
    id: d.id,
    name: d.name,
    enabled: d.enabled,
    domain: d.domain,
    netbiosName: d.netbiosName,
    upnSuffixes: d.upnSuffixes,
    emailDomains: d.emailDomains,
    userAttribute: asUserAttribute(d.userAttribute),
    priority: d.priority,
    host: d.host,
    port: d.port,
    security: asSecurity(d.security),
    insecureSkipVerify: d.insecureSkipVerify,
    caCertPem: d.caCertPem ?? "",
    baseDN: d.baseDN,
    bindDN: d.bindDN,
    hasBindPassword: d.bindPassword.length > 0,
    resetUsername: d.resetUsername,
    resetKeys: d.resetSeals && typeof d.resetSeals === "object" && !Array.isArray(d.resetSeals) ? Object.keys(d.resetSeals) : [],
    lastTestedAt: d.lastTestedAt,
    lastTestOk: d.lastTestOk,
    lastTestDetail: d.lastTestDetail,
    connectors: d.connectors
      .filter((b) => b.connector.status !== "REVOKED")
      .map((b) => ({ ...b.connector, online: b.connector.status === "ONLINE", priority: b.priority })),
  };
}

/** Every directory of the tenant, by priority then name. Empty when the table is missing (before db push) or the DB is down. */
export async function listDirectories(): Promise<DirectoryView[]> {
  try {
    const rows = await db.directory.findMany({ orderBy: [{ priority: "asc" }, { name: "asc" }], select: viewSelect });
    return rows.map(toView);
  } catch {
    return [];
  }
}

export async function getDirectory(id: string): Promise<DirectoryView | null> {
  if (!id) return null;
  const d = await db.directory.findFirst({ where: { id }, select: viewSelect }).catch(() => null);
  return d ? toView(d) : null;
}

// The decrypted bind password -- sent to the data plane's /ldap-* over the
// internal, secret-gated channel, with a connector of THIS directory only
// (lib/directory/route.ts). Never returned to the browser.
export async function getDirectoryBindPassword(id: string): Promise<string | null> {
  const d = await db.directory.findFirst({ where: { id }, select: { bindPassword: true } });
  if (!d || !d.bindPassword) return null;
  return decrypt(d.bindPassword);
}

export type SaveError = "connector_not_found" | "name_taken" | "domain_taken" | "not_found";

/**
 * Creates (id null) or updates a directory and replaces its connector binding.
 * Each connector is checked under the tenant scope and must not be revoked.
 * A moved host or port drops the reset account (it is sealed for host and
 * port); a changed binding drops the reset account's copies for connectors
 * that are no longer bound.
 */
export async function saveDirectory(id: string | null, input: DirectoryInput): Promise<{ ok: true; id: string } | { ok: false; error: SaveError }> {
  for (const cid of input.connectorIds) {
    const c = await db.connector.findFirst({ where: { id: cid, status: { not: "REVOKED" } }, select: { id: true } });
    if (!c) return { ok: false, error: "connector_not_found" };
  }
  const clash = await db.directory.findFirst({
    where: { ...(id ? { id: { not: id } } : {}), OR: [{ name: input.name }, { domain: input.domain }] },
    select: { name: true, domain: true },
  });
  if (clash) return { ok: false, error: clash.domain === input.domain ? "domain_taken" : "name_taken" };

  const fields = {
    name: input.name, enabled: input.enabled, domain: input.domain, netbiosName: input.netbiosName,
    upnSuffixes: input.upnSuffixes, emailDomains: input.emailDomains, userAttribute: input.userAttribute, priority: input.priority,
    host: input.host, port: input.port, security: input.security, insecureSkipVerify: input.insecureSkipVerify,
    caCertPem: input.caCertPem, baseDN: input.baseDN, bindDN: input.bindDN,
  };
  const secret = input.bindPassword ? encrypt(input.bindPassword.trim()) : undefined;
  const bindings = (dirId: string) => input.connectorIds.map((connectorId, priority) => ({ directoryId: dirId, connectorId, priority }));

  try {
    if (!id) {
      const created = await db.directory.create({ data: { ...fields, bindPassword: secret ?? "" }, select: { id: true } });
      if (input.connectorIds.length) await db.directoryConnector.createMany({ data: bindings(created.id) });
      return { ok: true, id: created.id };
    }

    const prev = await db.directory.findFirst({ where: { id }, select: { host: true, port: true, resetSeals: true } });
    if (!prev) return { ok: false, error: "not_found" };
    const moved = prev.host !== input.host || prev.port !== input.port;
    let reset: Record<string, unknown> = {};
    if (moved) {
      reset = { resetUsername: "", resetSeals: Prisma.DbNull };
    } else if (prev.resetSeals) {
      const keys = (await db.connector.findMany({ where: { id: { in: input.connectorIds }, status: { not: "REVOKED" }, vaultPublicKey: { not: null } }, select: { vaultPublicKey: true } })).map((c) => c.vaultPublicKey!);
      const kept = keepSealsFor(prev.resetSeals, keys);
      reset = Object.keys(kept).length ? { resetSeals: kept as Prisma.InputJsonValue } : { resetUsername: "", resetSeals: Prisma.DbNull };
    }
    await db.$transaction([
      db.directory.update({ where: { id }, data: { ...fields, ...(secret !== undefined ? { bindPassword: secret } : {}), ...reset } }),
      db.directoryConnector.deleteMany({ where: { directoryId: id } }),
      ...(input.connectorIds.length ? [db.directoryConnector.createMany({ data: bindings(id) })] : []),
    ]);
    return { ok: true, id };
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return { ok: false, error: String(e.meta?.target ?? "").includes("domain") ? "domain_taken" : "name_taken" };
    }
    throw e;
  }
}

/**
 * Deletes a directory with its binding and mappings (cascade). The people it
 * managed become local accounts and keep the access they have: left
 * directory-managed and unbound, the next sign-in would ask the remaining
 * directories and could deprovision them for not being there. When it was the
 * tenant's last directory, the legacy DirectoryConfig row goes too, so
 * prisma/rls/directories.sql does not copy it back on the next migrate.
 */
export async function deleteDirectory(id: string): Promise<{ name: string; users: number } | null> {
  const d = await db.directory.findFirst({ where: { id }, select: { name: true } });
  if (!d) return null;
  const [released] = await db.$transaction([
    db.user.updateMany({ where: { directoryId: id, directoryManaged: true }, data: { directoryManaged: false } }),
    db.directory.delete({ where: { id } }),
  ]);
  const tenantId = currentTenantId();
  if ((await db.directory.count({ where: { tenantId } })) === 0) await db.directoryConfig.deleteMany({ where: { tenantId } }).catch(() => undefined);
  return { name: d.name, users: released.count };
}

export async function recordDirectoryTest(id: string, ok: boolean, detail: string): Promise<void> {
  await db.directory
    .update({ where: { id }, data: { lastTestedAt: new Date(), lastTestOk: ok, lastTestDetail: detail.slice(0, 500) } })
    .catch(() => {});
}
