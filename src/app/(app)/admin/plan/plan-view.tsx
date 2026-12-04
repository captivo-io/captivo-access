import type { PlanPageData } from "@/lib/platform/plan-summary-data";
import { barPercent, contactMailto, LEVEL_TEXT, PLAN_DOCS_URL, PLAN_NAMES, rowLevel } from "@/lib/platform/plan-summary";
import { PlanPill } from "@/app/(app)/_shell/plan-badge";

/** What every plan includes, as the free tier is described on captivo.io (pricing). */
const BASE_INCLUDED = [
  "Web apps, RDP/SSH/VNC, databases and Kubernetes through your connectors",
  "Passkey sign-in, time-boxed grants, approvals and an audit log",
];

const PRO_UNLOCKS = [
  "More connectors and more resources than the Free plan's 1 and 5",
  "Ceilings set on your workspace to fit what you need",
  "Everything in the Free plan stays as it is",
];

/**
 * "Your plan", rendered from what plan-summary-data.ts loaded. `data.usage` is
 * null for anyone who is not an Admin, and then no number is shown at all.
 */
export function PlanView({ data }: { data: PlanPageData }) {
  const { plan, usage } = data;
  const free = plan === "free";
  const included = [...BASE_INCLUDED, ...data.capabilities];

  return (
    <main className="plan-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">Workspace</div>
          <h1>Your plan</h1>
          <div className="plan-head">
            <PlanPill plan={plan} />
            <p>Your workspace is on the {PLAN_NAMES[plan]} plan.</p>
          </div>
        </div>
      </div>

      {usage ? (
        <section className="card" aria-labelledby="plan-usage-h">
          <div className="card-head"><h2 id="plan-usage-h">Usage</h2></div>
          {usage.rows.length === 0 && usage.retentionDays === null ? (
            <p className="t-muted">No Free limits: nothing in this workspace is capped.</p>
          ) : (
            <ul className="plan-rows">
              {usage.rows.map((r) => {
                const level = rowLevel(r.used, r.max);
                const state = LEVEL_TEXT[level];
                return (
                  <li key={r.key} className={`plan-row ${level}`}>
                    <span className="plan-row-label">
                      {r.label}
                      {state && <span className="plan-row-state">{state}</span>}
                    </span>
                    <span className="plan-row-num" aria-hidden="true">{r.used} / {r.max}</span>
                    <span
                      className="plan-bar"
                      role="meter"
                      aria-valuemin={0}
                      aria-valuemax={r.max}
                      aria-valuenow={Math.min(r.used, r.max)}
                      aria-label={`${r.label}: ${r.used} of ${r.max} used`}
                    >
                      <span style={{ width: `${barPercent(r.used, r.max)}%` }} />
                    </span>
                  </li>
                );
              })}
              {usage.retentionDays !== null && (
                <li className="plan-row">
                  <span className="plan-row-label">Recording retention</span>
                  <span className="plan-row-num">up to {usage.retentionDays} days</span>
                </li>
              )}
            </ul>
          )}
          {!free && usage.rows.length > 0 && (
            <p className="t-muted" style={{ marginTop: 14 }}>No Free limits; these are the ceilings set on your workspace.</p>
          )}
        </section>
      ) : (
        <p className="notice">Your workspace&apos;s admins can see usage.</p>
      )}

      {free ? (
        <section className="card" aria-labelledby="plan-pro-h">
          <div className="card-head"><h2 id="plan-pro-h">What Pro unlocks</h2></div>
          <ul className="plan-list">
            {PRO_UNLOCKS.map((l) => <li key={l}>{l}</li>)}
          </ul>
          <p className="t-muted" style={{ marginTop: 12 }}>Payments are not open yet; write to us and we set it up.</p>
          <div className="plan-acts">
            <a className="btn primary sm" href={contactMailto(data.workspaceName)}>Contact us</a>
            <a className="btn sm" href={PLAN_DOCS_URL} target="_blank" rel="noreferrer">Plans and limits ↗</a>
          </div>
        </section>
      ) : (
        !usage?.rows.length && (
          <section className="card" aria-labelledby="plan-paid-h">
            <div className="card-head"><h2 id="plan-paid-h">No Free limits</h2></div>
            <p>Connectors and resources are not held to the Free plan&apos;s 1 and 5.</p>
            {plan === "enterprise" && <p className="t-muted">Terms are as agreed with Captivo.</p>}
          </section>
        )
      )}

      <section className="card" aria-labelledby="plan-inc-h">
        <div className="card-head"><h2 id="plan-inc-h">Included in your plan</h2></div>
        <ul className="plan-list">
          {included.map((l) => <li key={l}>{l}</li>)}
        </ul>
        {!free && (
          <div className="plan-acts">
            <a className="btn sm" href={PLAN_DOCS_URL} target="_blank" rel="noreferrer">Plans and limits ↗</a>
          </div>
        )}
        {!free && plan === "enterprise" && usage?.rows.length ? <p className="t-muted" style={{ marginTop: 12 }}>Terms are as agreed with Captivo.</p> : null}
      </section>
    </main>
  );
}

