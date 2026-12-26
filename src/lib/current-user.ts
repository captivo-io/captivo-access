import { cookies, headers } from "next/headers";
import { ACTIVITY_HEADER } from "./auth/activity-request";
import { redirect } from "next/navigation";
import { currentSessionToken, getSessionUser } from "./auth/session";
import { can, type Capability } from "./auth/roles";
import { SUPPORT_COOKIE } from "./support/session";

export async function getCurrentUser() {
  const c = await cookies();
  // Marked by the middleware: this request is the person doing something.
  const activity = (await headers()).get(ACTIVITY_HEADER) === "1";
  // A live support session (host-only cookie set by the tenant-host handoff)
  // takes precedence over the shared-domain ca_session, which on a tenant host
  // would be the platform admin's own — invisible under this tenant's RLS anyway.
  // Only a support session counts: an ordinary sign-in in this cookie (planted
  // by a page on a sibling host) must not replace the person's own.
  const support = c.get(SUPPORT_COOKIE)?.value;
  if (support) {
    const u = await getSessionUser(support, { activity, supportOnly: true });
    if (u) return u;
  }
  // Every ca_session value is considered, not just the last (see currentSessionToken).
  const token = await currentSessionToken();
  if (!token) return null;
  return getSessionUser(token, { activity });
}
export async function requireUser() {
  const u = await getCurrentUser();
  if (!u) redirect("/login");
  return u;
}
export async function requireCapability(cap: Capability) {
  const u = await requireUser();
  if (!can(u.role, cap)) redirect("/");
  return u;
}
export async function requireAdmin() {
  return requireCapability("configure");
}
