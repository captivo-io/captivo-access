import { requireUser } from "@/lib/current-user";
import { captivoAccountUrl } from "@/lib/auth/captivo-id-client";
import { can, isConsoleUser } from "@/lib/auth/roles";
import { getSearchRecords } from "@/lib/search";
import { buildNavModel } from "@/lib/nav/model";
import { getShellData } from "@/lib/nav/shell-data";
import { accountState } from "@/lib/auth/account-state";
import { getProductMenu } from "@/lib/products/switcher-data";
import { resolvedDisplayTimezone, workspaceTimeZone } from "@/lib/settings/timezone";
import { TimezoneProvider } from "@/app/(app)/_shell/timezone-context";
import { Shell } from "@/app/(app)/_shell/shell";
import { withRequestTenant } from "@/lib/tenant/request";
import { currentSignIn } from "@/lib/auth/session";
import { EmergencyBanner } from "@/app/(app)/_shell/emergency-banner";
import { loadPlanBadge } from "@/lib/platform/plan-summary-data";
import { supportUrl } from "@/lib/products/platform-consoles";

export const dynamic = "force-dynamic";

// A person's own access (My access, requests, history, preferences): the same
// shell as the console, with the User menu. Someone who also runs the console
// gets the console / User switch at the foot of the sidebar.
async function PortalLayoutImpl({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const [tz, orgTz] = await Promise.all([resolvedDisplayTimezone(user.id), workspaceTimeZone()]);
  const [{ counts, workspace }, account] = await Promise.all([getShellData(user), accountState(user.id)]);
  const model = buildNavModel(user.role, counts);
  const records = can(user.role, "read_console") ? await getSearchRecords() : [];
  const products = await getProductMenu();
  const signIn = await currentSignIn().catch(() => null);
  const planBadge = await loadPlanBadge(user.role).catch(() => null);
  return (
    <TimezoneProvider tz={tz} orgTz={orgTz}>
      <Shell
        model={model}
        view="user"
        records={records}
        role={user.role}
        products={products}
        workspace={workspace}
        user={{ name: user.name, email: user.email }}
        accountUrl={captivoAccountUrl()}
        // The header's help menu: the same support entry as in the console, for the same people.
        supportUrl={isConsoleUser(user.role) ? supportUrl(process.env, "ACCESS") : null}
        account={account}
        planBadge={planBadge}
        banners={signIn?.emergency ? <EmergencyBanner expiresAt={signIn.expiresAt.toISOString()} /> : undefined}
      >
        {children}
      </Shell>
    </TimezoneProvider>
  );
}

export default async function PortalLayout(...args: Parameters<typeof PortalLayoutImpl>) {
  return withRequestTenant(() => PortalLayoutImpl(...args));
}
