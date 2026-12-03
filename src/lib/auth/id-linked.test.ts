import { describe, it, expect } from "vitest";
import {
  accountKind,
  EMERGENCY_SESSION_MS,
  freshAuthTime,
  localPasskeyVerdict,
  reauthFresh,
  REAUTH_WINDOW_MS,
  sessionLifetimeMs,
  userHasCaptivoIdentity,
  userLinked,
  workspaceLinked,
} from "./id-linked";

const linkedWs = { tenantId: "t-acme", captivoOrgId: "org-1", providerIsCaptivoId: true };
const member = { role: "STAFF", centerRole: "MEMBER", captivoSub: null };
const vendor = { role: "VENDOR", centerRole: null, captivoSub: null };

describe("which workspace is linked to Captivo ID", () => {
  it("a Cloud workspace of an organisation that signs in with Captivo ID", () => {
    expect(workspaceLinked(linkedWs)).toBe(true);
  });
  it("not self-hosted Access: no organisation (and usually no Captivo ID)", () => {
    expect(workspaceLinked({ tenantId: "default", captivoOrgId: null, providerIsCaptivoId: false })).toBe(false);
    expect(workspaceLinked({ tenantId: "default", captivoOrgId: null, providerIsCaptivoId: true })).toBe(false);
  });
  it("not a workspace that configured its own provider: there is no Sign in with Captivo to send people to", () => {
    expect(workspaceLinked({ ...linkedWs, providerIsCaptivoId: false })).toBe(false);
  });
  it("not the platform console: its operators keep their passkeys", () => {
    expect(workspaceLinked({ tenantId: "platform", captivoOrgId: "org-1", providerIsCaptivoId: true })).toBe(false);
  });
});

describe("which user is linked", () => {
  it("an organisation member the centre reported a role for", () => {
    expect(userLinked(true, member)).toBe(true);
  });
  it("anyone who signed in through Captivo ID (captivoSub), a vendor included", () => {
    expect(userLinked(true, { ...vendor, captivoSub: "acct-9" })).toBe(true);
  });
  it("not a vendor invited here without a Captivo account", () => {
    expect(userLinked(true, vendor)).toBe(false);
  });
  it("never on a workspace that is not linked", () => {
    expect(userLinked(false, member)).toBe(false);
    expect(userLinked(false, { ...vendor, captivoSub: "acct-9" })).toBe(false);
  });
  it("never a platform operator", () => {
    expect(userHasCaptivoIdentity({ role: "PLATFORM", centerRole: null, captivoSub: "acct-1" })).toBe(false);
  });
  it("the Users page badge follows the same rule", () => {
    expect(accountKind(true, member)).toBe("captivo");
    expect(accountKind(true, vendor)).toBe("local");
    expect(accountKind(false, member)).toBe("local");
  });
});

describe("a verified local passkey", () => {
  it("signs in anyone who is not linked, unchanged", () => {
    expect(localPasskeyVerdict(false, { centerRole: null }, { emergency: false })).toBe("allow");
    expect(localPasskeyVerdict(false, { centerRole: "MEMBER" }, { emergency: false })).toBe("allow");
  });
  it("is refused for a linked user", () => {
    expect(localPasskeyVerdict(true, { centerRole: "MEMBER" }, { emergency: false })).toBe("refuse");
    expect(localPasskeyVerdict(true, { centerRole: "OWNER" }, { emergency: false })).toBe("refuse");
  });
  it("is an emergency sign-in only for an owner's emergency passkey", () => {
    expect(localPasskeyVerdict(true, { centerRole: "OWNER" }, { emergency: true })).toBe("emergency");
    // Demoted at the centre after turning it on: the flag no longer opens anything.
    expect(localPasskeyVerdict(true, { centerRole: "ADMIN" }, { emergency: true })).toBe("refuse");
  });
});

describe("a fresh Captivo ID sign-in", () => {
  const now = new Date("2026-12-03T12:00:00Z");
  it("counts for ten minutes on a Captivo ID session that asked for it", () => {
    expect(reauthFresh({ idp: "captivo_id", reauthAt: new Date(now.getTime() - 60_000) }, now)).toBe(true);
    expect(reauthFresh({ idp: "captivo_id", reauthAt: new Date(now.getTime() - REAUTH_WINDOW_MS - 1) }, now)).toBe(false);
  });
  it("never for a passkey or a workspace provider's session, nor without the mark", () => {
    expect(reauthFresh({ idp: null, reauthAt: now }, now)).toBe(false);
    expect(reauthFresh({ idp: "oidc", reauthAt: now }, now)).toBe(false);
    expect(reauthFresh({ idp: "captivo_id", reauthAt: null }, now)).toBe(false);
  });
  it("takes the provider's auth_time only when it is recent", () => {
    const s = now.getTime() / 1000;
    expect(freshAuthTime(s - 30, now)?.getTime()).toBe((s - 30) * 1000);
    expect(freshAuthTime(s - 6 * 60, now)).toBeNull();
    expect(freshAuthTime(s + 5 * 60, now)).toBeNull();
    expect(freshAuthTime(undefined, now)).toBeNull();
    expect(freshAuthTime("123", now)).toBeNull();
  });
});

describe("session lifetime", () => {
  it("an emergency sign-in lives at most an hour; others follow the policy", () => {
    expect(sessionLifetimeMs(12 * 3600_000, true)).toBe(EMERGENCY_SESSION_MS);
    expect(sessionLifetimeMs(30 * 60_000, true)).toBe(30 * 60_000);
    expect(sessionLifetimeMs(12 * 3600_000, false)).toBe(12 * 3600_000);
  });
});
