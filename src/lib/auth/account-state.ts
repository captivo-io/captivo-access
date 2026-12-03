import { db } from "@/lib/db";
import { userLinkedNow } from "./local-sign-in";

/**
 * What the account menu needs about the signed-in person: whether recovery is
 * taken care of (the menu and the tab carry a warn dot until it is), whether
 * Captivo ID manages the account (then "Captivo account ↗" is offered), and
 * whether the person is linked to Captivo ID (lib/auth/id-linked.ts), so
 * sign-in, two-step and passkeys are managed in their Captivo account.
 *
 * `recoveryOn` is true for a linked person whatever this console stores:
 * their recovery is Captivo ID's, and a dot asking them to set up a recovery
 * app here would ask for something that cannot sign them in.
 */
export interface AccountState { recoveryOn: boolean; idLinked: boolean; captivoManaged: boolean }

export async function accountState(userId: string): Promise<AccountState> {
  const [u, totp] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { centerRole: true, captivoSub: true, role: true } }),
    db.totpSecret.findUnique({ where: { userId }, select: { confirmedAt: true } }),
  ]);
  const captivoManaged = u ? await userLinkedNow(u) : false;
  return { recoveryOn: captivoManaged || !!totp?.confirmedAt, idLinked: !!u?.centerRole || captivoManaged, captivoManaged };
}
