import Link from "next/link";
import type { ReactNode } from "react";

// Server-renderable pieces of the platform console (design hand-off 2026-12-04,
// README §4). Client-only pieces live in client.tsx.

const ICONS: Record<string, ReactNode> = {
  home: (<><path d="M3 11l9-7 9 7" /><path d="M5 10v10h14V10" /></>),
  building: (<><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M9 7h1M14 7h1M9 11h1M14 11h1M9 15h1M14 15h1M10 21v-3h4v3" /></>),
  activity: (<path d="M3 12h4l3 7 4-14 3 7h4" />),
  shield: (<><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" /><path d="M9 12l2 2 4-4" /></>),
  server: (<><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01M7 16.5h.01" /></>),
  sliders: (<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4" />),
  search: (<><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></>),
  bell: (<><path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8" /><path d="M10 20a2 2 0 0 0 4 0" /></>),
  plus: (<path d="M12 5v14M5 12h14" />),
  x: (<path d="M6 6l12 12M18 6L6 18" />),
  key: (<><circle cx="8" cy="15" r="4" /><path d="M11 12l9-9M17 6l3 3" /></>),
  video: (<><rect x="3" y="6" width="13" height="12" rx="2" /><path d="M16 10l5-3v10l-5-3" /></>),
  gear: (<><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" /></>),
  refresh: (<><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /></>),
  download: (<path d="M12 3v12M7 10l5 5 5-5M4 21h16" />),
  copy: (<><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></>),
  ext: (<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />),
  users: (<><circle cx="9" cy="8" r="4" /><path d="M2 21a7 7 0 0 1 14 0M16 4a4 4 0 0 1 0 8M22 21a7 7 0 0 0-4-6.3" /></>),
  wifi: (<path d="M2 9a15 15 0 0 1 20 0M5.5 12.5a10 10 0 0 1 13 0M9 16a5 5 0 0 1 6 0M12 19.5h.01" />),
  chart: (<path d="M4 20V11M10 20V5M16 20v-6M21 20H3" />),
  mail: (<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" /></>),
  chev: (<path d="M6 9l6 6 6-6" />),
  logout: (<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3" />),
  user: (<><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>),
  arrow: (<path d="M5 12h14M13 6l6 6-6 6" />),
};
export type PfIconName = keyof typeof ICONS;

export function PfIcon({ name, size = 17 }: { name: PfIconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICONS[name]}
    </svg>
  );
}

/** The eyebrow dot per page (tokens.css --page-*). */
export const PAGE_DOT = { overview: "#16C7F0", tenants: "#2E84F5", activity: "#7A5AF5", admins: "#f2a33a", jobs: "#12a86b", settings: "#f2a33a" } as const;

export function PageHead({ page, title, description, actions }: { page: keyof typeof PAGE_DOT; title: string; description: ReactNode; actions?: ReactNode }) {
  return (
    <header className="pc-head">
      <div>
        <div className="pc-eyebrow">
          <span className="pc-edot" style={{ background: PAGE_DOT[page] }} aria-hidden="true" />
          Platform · Captivo Cloud
          <span className="pc-optag2">Operator</span>
        </div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {actions ? <div className="pc-head-actions">{actions}</div> : null}
    </header>
  );
}

export type TileTone = "blue" | "violet" | "cyan" | "green" | "amber";
export function CardHead({ icon, tone = "blue", title, description, right, id }: { icon: PfIconName; tone?: TileTone; title: ReactNode; description?: ReactNode; right?: ReactNode; id?: string }) {
  return (
    <div className="pc-card-head">
      <span className={`pc-tile ${tone}`} aria-hidden="true"><PfIcon name={icon} /></span>
      <div style={{ minWidth: 0 }}>
        <h2 id={id}>{title}</h2>
        {description ? <p>{description}</p> : null}
      </div>
      {right ? <div className="pc-card-right">{right}</div> : null}
    </div>
  );
}

export type TagTone = "ok" | "warn" | "bad" | "muted" | "blue" | "violet";
export function Tag({ tone = "muted", children, live, title, className }: { tone?: TagTone; children: ReactNode; live?: boolean; title?: string; className?: string }) {
  return <span className={`pc-tag ${tone}${live ? " live" : ""}${className ? ` ${className}` : ""}`} title={title}>{children}</span>;
}

export function Empty({ title, text }: { title: string; text?: ReactNode }) {
  return (
    <div className="pc-empty">
      <b>{title}</b>
      {text ? <span>{text}</span> : null}
    </div>
  );
}

/** A tenant's monogram colour: one of seven, by a stable hash of its name. Pure. */
export function monogramColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return `var(--mono-${(h % 7) + 1})`;
}
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const s = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2);
  return s.toUpperCase();
}
export function Monogram({ name, large }: { name: string; large?: boolean }) {
  return <span className={`pc-monogram${large ? " lg" : ""}`} style={{ background: monogramColor(name) }} aria-hidden="true">{initials(name)}</span>;
}

export const PLAN_TONE: Record<string, TagTone> = { free: "muted", pro: "blue", enterprise: "violet" };

export function StatusTag({ status, deleted }: { status: string; deleted?: boolean }) {
  if (deleted) return <Tag tone="muted">Deleted</Tag>;
  return status === "ACTIVE" ? <Tag tone="ok">Active</Tag> : <Tag tone="warn">Suspended</Tag>;
}

/** The DNS / TLS pair. `probing` greys them while a probe runs; unknown is muted. */
export function HealthPair({ dns, cert, probing }: { dns: string | null; cert: string | null; probing?: boolean }) {
  const dnsTone: TagTone = dns === "ok" ? "ok" : !dns || dns === "unknown" ? "muted" : "bad";
  const certTone: TagTone = cert === "ok" ? "ok" : cert === "expiring" ? "warn" : !cert || cert === "unknown" ? "muted" : "bad";
  return (
    <span className="pc-health">
      <Tag tone={probing ? "muted" : dnsTone} className={probing ? "probing" : undefined} title={`DNS: ${dns ?? "not probed"}`}>DNS</Tag>
      <Tag tone={probing ? "muted" : certTone} className={probing ? "probing" : undefined} title={`TLS: ${cert ?? "not probed"}`}>TLS</Tag>
    </span>
  );
}

/** One cell of a summary strip: a link to the page that explains it. */
export function StripCell({ label, dot, value, unit, note, href, tone, i = 0 }: { label: string; dot: string; value: ReactNode; unit?: string; note?: ReactNode; href: string; tone?: "attn" | "bad"; i?: number }) {
  return (
    <Link href={href} className={`pc-cell${tone ? ` ${tone}` : ""}`} style={{ animationDelay: `${Math.min(i, 12) * 40}ms` }}>
      <span className="pc-cell-k"><i style={{ background: dot }} aria-hidden="true" />{label}</span>
      <span className="pc-cell-v">{value}{unit ? <small>{unit}</small> : null}</span>
      {note ? <span className="pc-cell-n">{note}</span> : null}
    </Link>
  );
}

/** A table cell with the column name shown inside the row below 900px (README §8). */
export function Td({ label, children, style, className }: { label?: string; children: ReactNode; style?: React.CSSProperties; className?: string }) {
  return (
    <div className={`pc-td${className ? ` ${className}` : ""}`} role="cell" style={style}>
      {label ? <span className="pc-td-label" aria-hidden="true">{label}</span> : null}
      {children}
    </div>
  );
}

export function formatBytesShort(n: number): { value: string; unit: string } {
  if (!Number.isFinite(n) || n <= 0) return { value: "0", unit: "B" };
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return { value: v < 10 && i > 0 ? v.toFixed(1) : String(Math.round(v)), unit: units[i] };
}
