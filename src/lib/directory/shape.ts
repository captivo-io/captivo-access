// Pure parsing and validation of a directory's settings (the Directory model).
// No DB: unit-tested, and shared by the API routes and the migration's rules.

export type DirectorySecurity = "PLAIN" | "STARTTLS" | "LDAPS";

/** How a sign-in email is looked up: the mail attribute, the UPN, or either. */
export type UserAttribute = "mail" | "upn" | "mail_or_upn";
export const USER_ATTRIBUTES: readonly UserAttribute[] = ["mail", "upn", "mail_or_upn"];

export function asSecurity(v: unknown): DirectorySecurity {
  return v === "PLAIN" || v === "LDAPS" ? v : "STARTTLS";
}

export function asUserAttribute(v: unknown): UserAttribute {
  return v === "upn" || v === "mail_or_upn" ? v : "mail";
}

// A DNS name: labels of letters, digits and hyphens, at least one dot-free label.
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
// A NetBIOS domain name: at most 15 characters, none of \/:*?"<>| or a dot.
const NETBIOS = /^[A-Za-z0-9][A-Za-z0-9!@#$%^&')(_{}~-]{0,14}$/;

/** Lowercased, trimmed, without a leading "@" or a trailing dot. "" when not a DNS name. */
export function normalizeDomain(v: unknown): string {
  if (typeof v !== "string") return "";
  const d = v.trim().toLowerCase().replace(/^@+/, "").replace(/\.+$/, "");
  return DNS_NAME.test(d) ? d : "";
}

/** "DC=acme,DC=local" -> "acme.local"; "" when the DN has no DC= parts. */
export function domainFromBaseDN(baseDN: string): string {
  const parts = baseDN
    .split(",")
    .map((p) => p.trim())
    .filter((p) => /^dc\s*=/i.test(p))
    .map((p) => p.replace(/^dc\s*=\s*/i, "").trim());
  return normalizeDomain(parts.join("."));
}

/** A list typed as text (commas, spaces or new lines), normalized as domains; junk and duplicates dropped. */
export function parseDomainList(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,;]+/) : [];
  const out: string[] = [];
  for (const item of raw) {
    const d = normalizeDomain(item);
    if (d && !out.includes(d)) out.push(d);
  }
  return out.slice(0, 50);
}

export type DirectoryInput = {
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
  /** Omitted or blank: keep the stored one. */
  bindPassword?: string;
  /** Bound connectors in failover order. */
  connectorIds: string[];
};

export type DirectoryInputError =
  | "name_required"
  | "name_too_long"
  | "domain_invalid"
  | "netbios_invalid"
  | "host_invalid"
  | "connectors_invalid";

/**
 * Reads a create/update body. The domain falls back to the base DN's DC= parts,
 * the name to the domain. Returns the first problem instead when the body
 * cannot make a directory.
 */
export function parseDirectoryInput(b: Record<string, unknown>): { ok: true; value: DirectoryInput } | { ok: false; error: DirectoryInputError } {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const baseDN = str(b.baseDN);
  const domainRaw = str(b.domain);
  const domain = domainRaw ? normalizeDomain(domainRaw) : domainFromBaseDN(baseDN);
  if (!domain) return { ok: false, error: "domain_invalid" };
  const name = str(b.name) || domain;
  if (name.length > 80) return { ok: false, error: "name_too_long" };
  if (!name) return { ok: false, error: "name_required" };
  const netbiosName = str(b.netbiosName).toUpperCase();
  if (netbiosName && !NETBIOS.test(netbiosName)) return { ok: false, error: "netbios_invalid" };
  const host = str(b.host);
  if (host.length > 253 || /[\s/]/.test(host)) return { ok: false, error: "host_invalid" };
  const security = asSecurity(b.security);
  const portN = typeof b.port === "number" ? b.port : Number(b.port);
  const port = Number.isInteger(portN) && portN > 0 && portN < 65536 ? portN : security === "LDAPS" ? 636 : 389;
  const prioN = typeof b.priority === "number" ? b.priority : Number(b.priority);
  const priority = Number.isInteger(prioN) && prioN >= 0 && prioN <= 10_000 ? prioN : 100;
  const ids = Array.isArray(b.connectorIds) ? b.connectorIds : [];
  if (ids.length > 20 || ids.some((x) => typeof x !== "string" || !x.trim())) return { ok: false, error: "connectors_invalid" };
  const connectorIds = [...new Set((ids as string[]).map((x) => x.trim()))];
  return {
    ok: true,
    value: {
      name,
      enabled: b.enabled === true,
      domain,
      netbiosName,
      upnSuffixes: parseDomainList(b.upnSuffixes).filter((d) => d !== domain),
      emailDomains: parseDomainList(b.emailDomains),
      userAttribute: asUserAttribute(b.userAttribute),
      priority,
      host,
      port,
      security,
      insecureSkipVerify: security !== "PLAIN" && b.insecureSkipVerify === true,
      caCertPem: security === "PLAIN" ? "" : str(b.caCertPem),
      baseDN,
      bindDN: str(b.bindDN),
      bindPassword: typeof b.bindPassword === "string" && b.bindPassword.length > 0 ? b.bindPassword : undefined,
      connectorIds,
    },
  };
}

/** The sentence the console shows for a refused body. */
export function directoryInputMessage(e: DirectoryInputError | string): string {
  switch (e) {
    case "name_required": return "Give the directory a name.";
    case "name_too_long": return "The name is too long (80 characters at most).";
    case "domain_invalid": return "Enter the directory's DNS domain (for example acme.local), or a base DN with DC= parts.";
    case "netbios_invalid": return "The NetBIOS name is at most 15 letters or digits (for example ACME).";
    case "host_invalid": return "The host is a DNS name or an IP address.";
    case "connectors_invalid": return "Choose the connectors again.";
    case "connector_not_found": return "A chosen connector no longer exists or was revoked. Pick a current one and save.";
    case "name_taken": return "Another directory already has this name.";
    case "domain_taken": return "Another directory already has this domain.";
    case "limit_reached": return "Your plan's directory allowance is used up. Remove one or upgrade to add another.";
    default: return "Couldn't save. Check the fields.";
  }
}

/**
 * The reset account's seals that may stay: only those for the keys of the
 * directory's bound connectors. Anything else (a connector unbound, revoked or
 * in another network) is dropped. Values that are not objects read as none.
 */
export function keepSealsFor(seals: unknown, keys: Iterable<string>): Record<string, string> {
  const allowed = new Set(keys);
  const out: Record<string, string> = {};
  if (!seals || typeof seals !== "object" || Array.isArray(seals)) return out;
  for (const [k, v] of Object.entries(seals as Record<string, unknown>)) if (allowed.has(k) && typeof v === "string") out[k] = v;
  return out;
}
