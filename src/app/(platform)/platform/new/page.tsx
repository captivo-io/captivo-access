import { redirect } from "next/navigation";
import { withRequestTenant } from "@/lib/tenant/request";
import { requirePlatformAdmin } from "@/lib/platform/auth";

export const dynamic = "force-dynamic";

// New tenant is a dialog now (README §5.4), opened over Tenants by ?new=1. The
// old address keeps working for bookmarks and links.
export default async function NewTenantPage() {
  await withRequestTenant(async () => requirePlatformAdmin());
  redirect("/platform/tenants?new=1");
}
