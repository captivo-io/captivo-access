import { compareSemver } from "@/lib/updates/semver";
import { accountDomainHints, directoryForCredential, windowsAccountOf, type DirectoryForRotation } from "@/lib/vault/rotation";
import { USAGE_MIN_CONNECTOR, type UsageServer } from "@/lib/vault/usage";

// Which servers can be asked where an account's password is saved
// (lib/vault/usage.ts). A domain account can run a service on any server of its
// domain, so it is looked for on every Windows server that has a resource with
// an administrator account, each through that server's own. Pure.

type Holder = { id: string; status: string; version: string | null; vaultPublicKey: string | null };
export type UsageSite = {
  id: string;
  name: string;
  connectorId: string;
  connectorGroupId: string | null;
  connector: Holder;
  connectorGroup: { members: { connector: Holder }[] } | null;
  vaultCredential: { targetHost: string; reconcileUsername: string | null; reconcileSeals: unknown } | null;
};

const holder = { select: { id: true, status: true, version: true, vaultPublicKey: true } } as const;
export const USAGE_SITE_SELECT = {
  id: true, name: true, connectorId: true, connectorGroupId: true,
  connector: holder,
  connectorGroup: { select: { members: { orderBy: { createdAt: "asc" }, select: { connector: holder } } } },
} as const;

export const WHY_NO_ACCOUNT = "no administrator account";
export const WHY_NO_CONNECTOR = `no online connector on ${USAGE_MIN_CONNECTOR} or later holds its administrator account`;

/** The connector that can read this server now, with its copy of the administrator account; or why none can. */
export function usageReader(s: UsageSite): { connectorId: string; sealed: string } | { why: string } {
  const c = s.vaultCredential;
  const seals = c?.reconcileSeals && typeof c.reconcileSeals === "object" && !Array.isArray(c.reconcileSeals) ? (c.reconcileSeals as Record<string, string>) : {};
  if (!c?.reconcileUsername || Object.keys(seals).length === 0) return { why: WHY_NO_ACCOUNT };
  const h = (s.connectorGroup ? s.connectorGroup.members.map((m) => m.connector) : [s.connector])
    .find((x) => x.status === "ONLINE" && x.vaultPublicKey && seals[x.vaultPublicKey] && x.version && compareSemver(x.version, USAGE_MIN_CONNECTOR) !== -1);
  return h ? { connectorId: h.id, sealed: seals[h.vaultPublicKey!] } : { why: WHY_NO_CONNECTOR };
}

const hostOf = (s: UsageSite) => s.vaultCredential?.targetHost ?? "";
/** The same address behind another connector can be another machine. */
const serverKey = (s: UsageSite) => `${hostOf(s).trim().toLowerCase()}|${s.connectorGroupId ?? s.connectorId}`;

/** Every Windows server but the resource's own, once each, those that can be read first. */
export function otherServers(own: UsageSite, sites: UsageSite[]): UsageServer[] {
  const mine = serverKey(own);
  const byKey = new Map<string, UsageServer>();
  for (const s of sites) {
    const key = serverKey(s);
    if (s.id === own.id || key === mine) continue;
    const r = usageReader(s);
    const e: UsageServer = { siteId: s.id, name: s.name, host: hostOf(s), why: "why" in r ? r.why : null };
    const had = byKey.get(key);
    // Several resources can lead to one server: the one that can be read, else the nearest to it.
    if (!had || (had.why && !e.why) || (had.why === WHY_NO_ACCOUNT && e.why === WHY_NO_CONNECTOR)) byKey.set(key, e);
  }
  return [...byKey.values()].sort((a, b) => Number(!!a.why) - Number(!!b.why) || a.name.localeCompare(b.name));
}

/**
 * The domain to look an account up in on another server; null for a local
 * account, and for a domain account whose domain is not known: a bare name
 * there would find that server's own user of the same name.
 */
export function accountDomain(c: { username: string; guacParams?: unknown; rotationAccount?: string | null; directoryId?: string | null }, holderIds: string[], dirs: DirectoryForRotation[]): string | null {
  if (windowsAccountOf(c).account !== "domain") return null;
  const g = (c.guacParams as { domain?: unknown } | null)?.domain;
  if (typeof g === "string" && g.trim() && g.trim() !== ".") return g.trim();
  const hint = accountDomainHints(c)[0];
  if (hint) return hint;
  if (/[\\@]/.test(c.username)) return null; // ".\name"
  const d = directoryForCredential(c, holderIds, dirs);
  return d?.netbiosName || d?.domain || null;
}
