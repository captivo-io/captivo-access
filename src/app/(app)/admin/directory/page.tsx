import Link from "next/link";
import { requireCapability } from "@/lib/current-user";
import { listDirectories } from "@/lib/directory/config";
import { db } from "@/lib/db";
import { workspaceView } from "@/lib/mobile/views";
import { PlanUsageNote } from "@/app/(app)/_shell/plan-usage-note";
import { planAddBlocked, planUsage } from "@/lib/platform/plan-usage";
import { withRequestTenant } from "@/lib/tenant/request";
import { LocalTime } from "@/app/(app)/_shell/local-time";

export const dynamic = "force-dynamic";
export const metadata = { title: "Directories (LDAP/AD)" };

async function AdminDirectoriesPageImpl() {
  await requireCapability("configure");
  const [ws, dirs, users, mappings] = await Promise.all([
    workspaceView().catch(() => ({ name: "", slug: null as string | null })),
    listDirectories(),
    db.user.groupBy({ by: ["directoryId"], where: { directoryId: { not: null } }, _count: { _all: true } }).catch(() => []),
    db.groupMapping.groupBy({ by: ["directoryId"], where: { directoryId: { not: null } }, _count: { _all: true } }).catch(() => []),
  ]);
  const userCount = new Map(users.map((u) => [u.directoryId, u._count._all]));
  const mappingCount = new Map(mappings.map((m) => [m.directoryId, m._count._all]));
  // Counted the way the gate counts (api/admin/directories: every directory row).
  const usage = await planUsage("maxDirectories", dirs.length);
  const blocked = planAddBlocked(usage, "directory");

  return (
    <main>
      <div className="page-head">
        <div>
          <div className="eyebrow">Identity &amp; access{ws.slug ? ` · ${ws.slug}` : ""}</div>
          <h1>Directories (LDAP / Active Directory)</h1>
          <p>
            Reach your internal directories through connectors, then map their groups to console roles or resource access.
            At every sign-in, role and access are reconciled to the person&apos;s groups in the directory they belong to; a
            directory user in no mapped group is deprovisioned automatically.
          </p>
        </div>
        <div className="row-actions">
          {blocked ? (
            <button type="button" className="btn primary" disabled title={blocked}>Add directory</button>
          ) : (
            <Link className="btn primary" href="/admin/directory/new">Add directory</Link>
          )}
        </div>
      </div>
      {usage && <PlanUsageNote usage={usage} noun="directories" one="directory" />}
      {blocked && <p className="notice">{blocked}</p>}

      {dirs.length === 0 ? (
        <section className="dr-card dr-empty">
          <div className="dr-card-head col">
            <b className="dr-card-title">No directory yet</b>
            <span className="dr-card-sub">Add one for each Active Directory forest or LDAP server you want people reconciled against. Each has its own connectors, service account and group mappings.</span>
          </div>
        </section>
      ) : (
        <div className="dr-list">
          {dirs.map((d) => (
            <Link key={d.id} href={`/admin/directory/${d.id}`} className="dr-card dr-item">
              <span className="dr-item-h">
                <b>{d.name}</b>
                <span className={d.enabled ? "dr-state on" : "dr-state"}>{d.enabled ? "On" : "Off"}</span>
              </span>
              <span className="mono t-muted">{d.domain}{d.netbiosName ? ` · ${d.netbiosName}` : ""}{d.host ? ` · ${d.host}:${d.port} ${d.security}` : ""}</span>
              <span className="dr-chips">
                {d.connectors.length === 0
                  ? <span className="chip warn">No connector</span>
                  : d.connectors.map((c, i) => (
                    <span key={c.id} className="chip" title={i === 0 ? "Tried first" : `Tried ${i + 1}.`}>
                      <span className={c.online ? "dr-dot on" : "dr-dot"} aria-hidden="true" /> {c.name}
                    </span>
                  ))}
              </span>
              <span className="dr-item-f cell-sub">
                {d.lastTestedAt ? <>{d.lastTestOk ? "✓ Tested" : "× Test failed"} <LocalTime iso={d.lastTestedAt.toISOString()} mode="date" /></> : "Not tested yet"}
                {" · "}{userCount.get(d.id) ?? 0} {(userCount.get(d.id) ?? 0) === 1 ? "user" : "users"}
                {" · "}{mappingCount.get(d.id) ?? 0} {(mappingCount.get(d.id) ?? 0) === 1 ? "mapping" : "mappings"}
                {d.resetUsername ? " · reset account set" : ""}
              </span>
            </Link>
          ))}
        </div>
      )}
    </main>
  );
}

export default async function AdminDirectoriesPage(...args: Parameters<typeof AdminDirectoriesPageImpl>) {
  return withRequestTenant(() => AdminDirectoriesPageImpl(...args));
}
