// Canonical notification event keys, with UI metadata so the Policy form and the
// send sites agree on one list. Toggles govern EMAIL only — the in-console bell
// and the webhook are unaffected. This module is PURE (no DB import) so the
// client-side Policy form can import the registry; the server-only gate lives in
// ./gate.
export type NotifKey = "site_health" | "access_requests" | "access_decisions" | "access_ending";

export const NOTIF_EVENTS: { key: NotifKey; label: string; hint: string }[] = [
  { key: "site_health", label: "Resource up / down", hint: "Email admins when a resource becomes unreachable or recovers." },
  { key: "access_requests", label: "New access requests", hint: "Email admins when a vendor requests access to a resource." },
  { key: "access_decisions", label: "Access decisions", hint: "Email the vendor when their access request is approved or denied." },
  { key: "access_ending", label: "Access about to end", hint: "Email people a day before access of two days or longer ends, so that they can ask for more time. Off until you turn it on." },
];

// Default-on rule for the first three (access_ending is off until turned on, ./gate): email is enabled unless the stored value is explicitly false.
export function emailEnabledFromValue(v: boolean | null | undefined): boolean {
  return v !== false;
}
