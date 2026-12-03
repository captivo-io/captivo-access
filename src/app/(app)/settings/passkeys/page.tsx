import { requireUser } from "@/lib/current-user";
import { db } from "@/lib/db";
import { workspaceView } from "@/lib/mobile/views";
import { accountState } from "@/lib/auth/account-state";
import { withRequestTenant } from "@/lib/tenant/request";
import { captivoSecurityUrl } from "@/lib/auth/captivo-id-client";
import { currentSignIn } from "@/lib/auth/session";
import { EMERGENCY_PASSKEY_MAX, isWorkspaceOwner, reauthFresh } from "@/lib/auth/id-linked";
import { PasskeysView, type PasskeyRow } from "./passkeys-view";
import { CaptivoManagedView } from "../captivo-managed";

// The passkey list must be read fresh on every request.
export const dynamic = "force-dynamic";
export const metadata = { title: "Passkeys" };

async function PasskeysPageImpl() {
  const user = await requireUser();
  // Only serializable fields: counter (BigInt) and publicKey (Bytes) aren't needed.
  const [passkeys, state, ws] = await Promise.all([
    db.passkey.findMany({
      where: { userId: user.id },
      select: { id: true, label: true, createdAt: true, lastUsedAt: true, backedUp: true, emergency: true },
      orderBy: { createdAt: "asc" },
    }),
    accountState(user.id),
    workspaceView().catch(() => ({ slug: null as string | null })),
  ]);

  // Linked to Captivo ID (lib/auth/id-linked.ts): the forms give way to the card.
  if (state.captivoManaged) {
    const [signIn, totp] = await Promise.all([
      currentSignIn(),
      db.totpSecret.findUnique({ where: { userId: user.id }, select: { confirmedAt: true } }),
    ]);
    return (
      <CaptivoManagedView
        tab="passkeys"
        workspace={ws.slug}
        securityUrl={captivoSecurityUrl()}
        passkeys={passkeys.map((p) => ({ id: p.id, label: p.label, createdAt: p.createdAt.toISOString(), lastUsedAt: p.lastUsedAt?.toISOString() ?? null, emergency: p.emergency }))}
        recoverySetUp={!!totp?.confirmedAt}
        owner={isWorkspaceOwner(user)}
        fresh={!!signIn && reauthFresh(signIn, new Date())}
        emergencyMax={EMERGENCY_PASSKEY_MAX}
        emergencySession={signIn?.emergency === true}
      />
    );
  }

  const rows: PasskeyRow[] = passkeys.map((p) => ({
    id: p.id,
    label: p.label,
    createdAt: p.createdAt.toISOString(),
    lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
    synced: p.backedUp,
  }));
  return <PasskeysView passkeys={rows} recoveryOn={state.recoveryOn} workspace={ws.slug} />;
}

export default async function PasskeysPage(...args: Parameters<typeof PasskeysPageImpl>) {
  return withRequestTenant(() => PasskeysPageImpl(...args));
}
