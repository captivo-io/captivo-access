// Where an account's password is saved on a Windows server: the services,
// scheduled tasks and IIS settings that sign in with it, read through the
// resource's administrator account (connector/usage_win.go). They stop working
// when the password changes, so an administrator looks here before turning
// rotation on. Nothing is changed.

/** The first connector release that reads it. */
export const USAGE_MIN_CONNECTOR = "2.116.0";

export type UseKind = "service" | "task" | "iis_pool" | "iis_folder" | "iis_anonymous";

export type AccountUse = {
  kind: UseKind;
  name: string;
  label: string;
  state: "running" | "stopped" | "disabled" | "enabled" | null;
  /** DOMAIN\name, or its SID when the server does not know it. */
  account: string;
  /** It is this resource's own account. */
  mine: boolean;
};

/** Another Windows server, and why it cannot be asked (null: it can). */
export type UsageServer = { siteId: string; name: string; host: string; why: string | null };

export type UsageReport = { uses: AccountUse[]; unread: string[] };

export const USE_KIND_LABEL: Record<UseKind, string> = {
  service: "Service",
  task: "Scheduled task",
  iis_pool: "IIS application pool",
  iis_folder: "IIS folder",
  iis_anonymous: "IIS anonymous access",
};

const STATES = new Set(["running", "stopped", "disabled", "enabled"]);
const text = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");

/** Reads the connector's answer, keeping only what it should have sent. */
export function acceptUsage(v: { uses?: unknown; unread?: unknown }): UsageReport {
  const uses: AccountUse[] = [];
  for (const u of Array.isArray(v.uses) ? v.uses.slice(0, 500) : []) {
    if (!u || typeof u !== "object") continue;
    const o = u as Record<string, unknown>;
    if (typeof o.kind !== "string" || !Object.hasOwn(USE_KIND_LABEL, o.kind)) continue;
    const name = text(o.name, 260), account = text(o.account, 260);
    if (!name || !account) continue;
    uses.push({ kind: o.kind as UseKind, name, label: text(o.label, 260), state: typeof o.state === "string" && STATES.has(o.state) ? (o.state as AccountUse["state"]) : null, account, mine: o.mine === true });
  }
  const unread = (Array.isArray(v.unread) ? v.unread.slice(0, 10) : []).map((x) => text(x, 300)).filter(Boolean);
  return { uses, unread };
}

/** The other accounts' uses, one entry per account, in the order they came. */
export function byAccount(uses: AccountUse[]): { account: string; uses: AccountUse[] }[] {
  const m = new Map<string, { account: string; uses: AccountUse[] }>();
  for (const u of uses) {
    const k = u.account.toLowerCase();
    const e = m.get(k);
    if (e) e.uses.push(u);
    else m.set(k, { account: u.account, uses: [u] });
  }
  return [...m.values()];
}
