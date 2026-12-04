import Link from "next/link";
import type { Plan } from "@/lib/platform/tenant-shape";
import { badgeLabel, PLAN_NAMES, PLAN_PAGE, type BadgeDot } from "@/lib/platform/plan-summary";

/**
 * The plan pill. In the sidebar (beside the product header, never inside its
 * button) it is a link to "Your plan" and may carry the usage dot; on the page
 * itself it is the same pill without either. The look is shared with Captivo
 * Portal and Captivo ID.
 */
export function PlanPill({ plan }: { plan: Plan }) {
  return <span className={`plan-pill ${plan}`}>{PLAN_NAMES[plan]}</span>;
}

export function PlanBadge({ plan, dot }: { plan: Plan; dot: BadgeDot }) {
  const label = badgeLabel(plan, dot);
  return (
    <Link href={PLAN_PAGE} className={`plan-pill plan-badge ${plan}`} aria-label={label} title={label} data-dot={dot ?? undefined}>
      {PLAN_NAMES[plan]}
      {dot && <span className={`plan-dot ${dot}`} aria-hidden="true" />}
    </Link>
  );
}
