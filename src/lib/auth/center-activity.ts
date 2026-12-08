/**
 * Tells Captivo ID that the person behind a Captivo ID sign-in is working in
 * Access (Captivo ID's POST /api/session-activity).
 *
 * WHY. Captivo ID sees only its own pages, so someone working here all day
 * looks idle there. With these reports it knows when each product sign-in was
 * last used. Today Captivo ID only records it (1.111.0); nothing in Access
 * changes either way, and Access's own idle timeout is untouched.
 *
 * AT MOST ONE REPORT PER SIGN-IN EVERY FIVE MINUTES, counted in this process.
 * A restart or a second process sends one more report early: harmless.
 *
 * NEVER IN THE WAY. Fire-and-forget with a short timeout; a centre that is
 * down or slow costs the request nothing, and a failure is retried at the
 * next activity after the interval, not at once.
 *
 * Only sign-ins that came through Captivo ID and name its session (`sid`):
 * not a vendor's passkey, an emergency or a support session.
 */
export const REPORT_EVERY_MS = 5 * 60_000;
const TIMEOUT_MS = 3000;
/** Bound on the throttle map; past it, entries older than the interval are dropped. */
const MAX_TRACKED = 10_000;

const lastSent = new Map<string, number>();

/** Whether a report for `sid` is due at `now`, and if so marks it sent. Exported for tests. */
export function claimReport(sid: string, now: number, sent: Map<string, number> = lastSent): boolean {
  const prev = sent.get(sid);
  if (prev !== undefined && now - prev < REPORT_EVERY_MS) return false;
  if (sent.size >= MAX_TRACKED) {
    for (const [k, t] of sent) if (now - t >= REPORT_EVERY_MS) sent.delete(k);
  }
  sent.set(sid, now);
  return true;
}

export interface ActivitySignIn {
  idp: string | null;
  idpSid: string | null;
}

export function reportCenterActivity(
  signIn: ActivitySignIn,
  deps: { now?: number; fetch?: typeof fetch; env?: Record<string, string | undefined> } = {},
): void {
  if (signIn.idp !== "captivo_id" || !signIn.idpSid) return;
  const env = deps.env ?? process.env;
  const issuer = env.CAPTIVO_ID_ISSUER?.trim().replace(/\/+$/, "");
  const secret = env.CAPTIVO_ID_SERVICE_SECRET?.trim();
  if (!issuer || !secret) return;
  if (!claimReport(signIn.idpSid, deps.now ?? Date.now())) return;
  const f = deps.fetch ?? fetch;
  void f(`${issuer}/api/session-activity`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Captivo-Service": secret },
    body: JSON.stringify({ sids: [signIn.idpSid] }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {
    // Deliberately swallowed: see above.
  });
}
