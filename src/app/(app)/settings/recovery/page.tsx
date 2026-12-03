import { requireUser } from "@/lib/current-user";
import { db } from "@/lib/db";
import { workspaceView } from "@/lib/mobile/views";
import { withRequestTenant } from "@/lib/tenant/request";
import { accountState } from "@/lib/auth/account-state";
import { captivoSecurityUrl } from "@/lib/auth/captivo-id-client";
import { EMERGENCY_PASSKEY_MAX } from "@/lib/auth/id-linked";
import { RecoveryView } from "./recovery-view";
import { CaptivoManagedView } from "../captivo-managed";

export const dynamic = "force-dynamic";
export const metadata = { title: "Recovery" };

async function RecoveryPageImpl() {
  const user = await requireUser();
  const [totp, ws, state] = await Promise.all([
    db.totpSecret.findUnique({ where: { userId: user.id }, select: { confirmedAt: true } }),
    workspaceView().catch(() => ({ slug: null as string | null })),
    accountState(user.id),
  ]);
  // Linked to Captivo ID (lib/auth/id-linked.ts): recovery is Captivo ID's.
  if (state.captivoManaged) {
    return (
      <CaptivoManagedView tab="recovery" workspace={ws.slug} securityUrl={captivoSecurityUrl()} passkeys={[]}
        recoverySetUp={!!totp?.confirmedAt} owner={false} fresh={false} emergencyMax={EMERGENCY_PASSKEY_MAX} emergencySession={false} />
    );
  }
  return <RecoveryView workspace={ws.slug} setUpAt={totp?.confirmedAt?.toISOString() ?? null} />;
}

export default async function RecoveryPage(...args: Parameters<typeof RecoveryPageImpl>) {
  return withRequestTenant(() => RecoveryPageImpl(...args));
}
