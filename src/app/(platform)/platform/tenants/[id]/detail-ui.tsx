import type { ReactNode } from "react";
import type { TenantHealth } from "@/lib/platform/health";
import { planName } from "@/lib/platform/tenant-shape";

// The full tenant page's own pieces (stat cards, pills, section heads). The
// rest of the platform console uses _shell/ui.tsx.

export function StatCard({ k, v, sub, tone, icon }: { k: string; v: ReactNode; sub?: ReactNode; tone?: "ok" | "warn" | "danger"; icon?: ReactNode }) {
  return (
    <div className={`stat-card${tone ? ` ${tone}` : ""}`}>
      {icon ? <span className="stat-icon">{icon}</span> : null}
      <div className="k">{k}</div>
      <div className="v">{v}</div>
      {sub ? <div className="cell-sub">{sub}</div> : null}
    </div>
  );
}

export function StatusPill({ status, deletedAt }: { status: string; deletedAt?: Date | null }) {
  if (deletedAt) return <span className="pill danger">Deleted</span>;
  return <span className={`pill ${status === "ACTIVE" ? "ok" : "warn"}`}>{status === "ACTIVE" ? "Active" : "Suspended"}</span>;
}

export function PlanPill({ plan }: { plan: string }) {
  const cls = plan === "enterprise" ? "ok" : "neutral";
  return <span className={`pill ${cls}`}>{planName(plan)}</span>;
}

export function HealthChips({ h }: { h: TenantHealth | null }) {
  if (!h) return <span className="cell-sub">—</span>;
  const dns = h.dns === "ok" ? "ok" : h.dns === "unknown" ? "neutral" : "danger";
  const cert = h.cert === "ok" ? "ok" : h.cert === "expiring" ? "warn" : h.cert === "unknown" ? "neutral" : "danger";
  return (
    <span className="chips">
      <span className={`pill ${dns}`} title={h.dnsAddresses.join(", ") || "no A record"}>DNS</span>
      <span className={`pill ${cert}`} title={h.certExpiresAt ? `expires ${h.certExpiresAt.toISOString().slice(0, 10)}` : h.cert}>TLS{h.certDaysLeft !== null && h.cert === "expiring" ? ` ${h.certDaysLeft}d` : ""}</span>
    </span>
  );
}

export function SectionHead({ title, sub, action }: { title: string; sub?: ReactNode; action?: ReactNode }) {
  return (
    <div className="card-head">
      <div><h2>{title}</h2>{sub ? <div className="sub">{sub}</div> : null}</div>
      {action}
    </div>
  );
}
