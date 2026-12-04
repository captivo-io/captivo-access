import { withRequestTenant } from "@/lib/tenant/request";
import { requirePlatformAdmin } from "@/lib/platform/auth";
import { listPlatformAdmins } from "@/lib/platform/admins";
import { PageHead } from "../../_shell/ui";
import { AdminsView } from "./admins-actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Platform admins" };

export default async function AdminsPage() {
  const { me, users, invites } = await withRequestTenant(async () => {
    const me = await requirePlatformAdmin();
    return { me, ...(await listPlatformAdmins()) };
  });
  return (
    <>
      <PageHead page="admins" title="Platform admins" description="Operators with full control over this platform." />
      <AdminsView
        meId={me.id}
        operators={users.map((u) => ({ id: u.id, name: u.name, email: u.email, status: u.status, passkeys: u.passkeys, sessions: u.sessions, createdAt: u.createdAt.toISOString() }))}
        invites={invites.map((i) => ({ id: i.id, email: i.email, name: i.name, expiresAt: i.expiresAt.toISOString() }))}
      />
    </>
  );
}
