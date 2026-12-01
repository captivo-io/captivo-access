// Which directory a signing-in user belongs to, when a tenant has several.
// Pure apart from the `lookup` callback, so the whole chain is table-tested.
//
// The order:
//   1. The directory the user is bound to (User.directoryId), if any.
//   2. Directories whose email domains, UPN suffixes or domain match the
//      email's domain.
//   3. Every other enabled directory, in parallel.
// A stage that finds the user in exactly one directory, with no directory of
// that stage unanswered, decides. Found in more than one: ambiguous, nothing
// changes. "Absent" needs EVERY enabled directory to have answered "not
// found": a directory that could not be asked is never read as "absent".

export type DirLite = {
  id: string;
  name: string;
  enabled: boolean;
  domain: string;
  upnSuffixes: string[];
  emailDomains: string[];
  priority: number;
};

export type Lookup = { found: boolean; memberOf?: string[]; displayName?: string | null; error?: string };

export type Resolution =
  | { kind: "none" }
  | { kind: "found"; directoryId: string; lookup: Lookup; how: "bound" | "domain" | "probe"; checked: string[] }
  | { kind: "absent"; checked: string[] }
  | { kind: "ambiguous"; directoryIds: string[] }
  | { kind: "unknown"; reason: string; errored: string[]; absent: string[] };

export function emailDomainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).trim().toLowerCase() : "";
}

/** Enabled directories that claim the email's domain, by priority. */
export function domainMatches(email: string, dirs: DirLite[]): DirLite[] {
  const d = emailDomainOf(email);
  if (!d) return [];
  return dirs
    .filter((x) => x.enabled && (x.emailDomains.includes(d) || x.upnSuffixes.includes(d) || x.domain === d))
    .sort((a, b) => a.priority - b.priority);
}

export async function resolveUserDirectory(
  user: { email: string; directoryId: string | null },
  dirs: DirLite[],
  lookup: (d: DirLite) => Promise<Lookup>,
): Promise<Resolution> {
  const enabled = dirs.filter((d) => d.enabled);
  if (enabled.length === 0) return { kind: "none" };

  const bound = user.directoryId ? dirs.find((d) => d.id === user.directoryId) ?? null : null;
  // Bound to a directory that is turned off: its settings are kept but not
  // used, so nothing about this user changes (the same as one directory off).
  if (bound && !bound.enabled) return { kind: "unknown", reason: `the user's directory ${bound.name} is turned off`, errored: [], absent: [] };

  const found = new Map<string, Lookup>();
  const errored: string[] = [];
  const absent: string[] = [];
  const asked = new Set<string>();

  const stage = async (list: DirLite[]) => {
    const todo = list.filter((d) => !asked.has(d.id));
    todo.forEach((d) => asked.add(d.id));
    const answers = await Promise.all(todo.map(async (d) => [d, await lookup(d).catch((e: unknown) => ({ found: false, error: String(e) }))] as const));
    for (const [d, a] of answers) {
      if (a.error) errored.push(d.id);
      else if (a.found) found.set(d.id, a);
      else absent.push(d.id);
    }
  };
  const name = (id: string) => dirs.find((d) => d.id === id)?.name ?? id;
  const decide = (how: "bound" | "domain" | "probe"): Resolution | null => {
    if (found.size > 1) return { kind: "ambiguous", directoryIds: [...found.keys()] };
    if (found.size === 1) {
      const [id, l] = [...found.entries()][0];
      if (errored.length === 0) return { kind: "found", directoryId: id, lookup: l, how, checked: [...asked] };
      return { kind: "unknown", reason: `found in ${name(id)}, but ${errored.map(name).join(", ")} could not be asked`, errored: [...errored], absent: [...absent] };
    }
    return null;
  };

  if (bound) {
    await stage([bound]);
    // The bound directory did not answer: it decides for this user, so wait for it.
    if (errored.length) return { kind: "unknown", reason: `${bound.name} could not be asked`, errored: [...errored], absent: [] };
    const r = decide("bound");
    if (r) return r;
  }

  await stage(domainMatches(user.email, enabled));
  const byDomain = decide("domain");
  if (byDomain) return byDomain;

  await stage([...enabled].sort((a, b) => a.priority - b.priority));
  const byProbe = decide("probe");
  if (byProbe) return byProbe;

  if (errored.length === 0) return { kind: "absent", checked: [...asked] };
  return { kind: "unknown", reason: `${errored.map(name).join(", ")} could not be asked`, errored: [...errored], absent: [...absent] };
}
