import { LocalTime } from "./local-time";

/**
 * On every page of a sign-in made with an owner's emergency passkey
 * (lib/auth/id-linked.ts): Captivo ID was bypassed, the owners were told,
 * and the session ends within the hour.
 */
export function EmergencyBanner({ expiresAt }: { expiresAt: string }) {
  return (
    <div className="update-banner" role="alert" style={{ background: "rgba(var(--bad-rgb),.12)", color: "var(--bad)" }}>
      <span>
        <b>Emergency sign-in — Captivo ID was bypassed.</b> Every owner has been e-mailed and this is in the audit log.
        This session ends at <LocalTime iso={expiresAt} mode="time" />. Sign in with Captivo again as soon as it is reachable.
      </span>
    </div>
  );
}
