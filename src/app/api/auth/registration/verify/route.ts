import { NextRequest, NextResponse } from "next/server";
import { passkeySynced } from "@/lib/auth/passkey-kind";
import { clientIp } from "@/lib/request-ip";
import { cookies } from "next/headers";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { verifyRegistration } from "@/lib/auth/webauthn";
import { readChallenge, readChallengeUid, clearChallenge } from "@/lib/auth/challenge";
import { db } from "@/lib/db";
import { createSession, sessionCookieMaxAgeSeconds, sessionCookieSetOptions, SESSION_COOKIE } from "@/lib/auth/session";
import { passkeyAmr, secondFactorGate } from "@/lib/auth/amr";
import { getSessionPolicy } from "@/lib/policy/session-policy";
import { syncUserAtLogin } from "@/lib/directory/sync";
import { sendMail } from "@/lib/email/mailer";
import { passkeyAddedEmail } from "@/lib/email/templates";
import { workspaceView } from "@/lib/mobile/views";
import { hasAnyUser } from "@/lib/auth/bootstrap";
import { verifyInvite } from "@/lib/auth/invite";
import { normalizeDisplayName } from "@/lib/auth/display-name";
import { readRecoverClaims, clearRecoverToken } from "@/lib/auth/recover-token";
import { getCurrentUser } from "@/lib/current-user";
import { checkRateLimit } from "@/lib/rate-limit";
import { getRpId, originMatchesRp } from "@/lib/auth/rp";
import { consoleOrigin } from "@/lib/http/console-origin";
import { normalizeEmail } from "@/lib/auth/email";
import { resolveSetupRole } from "@/lib/auth/setup-role";
import { setupCodeMatches } from "@/lib/auth/setup-code";
import { afterCommit, currentTenantId } from "@/lib/tenant/context";
import { withTenantRoute } from "@/lib/tenant/request";
import { emergencyEnableRefusal, mailOwnersAboutEmergency, userLinkedNow } from "@/lib/auth/local-sign-in";
import { recordAdminAction } from "@/lib/audit/admin";

function requestMeta(req: NextRequest) {
  return {
    userAgent: req.headers.get("user-agent") ?? undefined,
    ip: clientIp(req.headers) ?? undefined,
  };
}

/** The workspace's two-step rule, for a passkey that was just made (there is no provider to ask again). */
async function secondFactorOk(amr: string[]): Promise<boolean> {
  return secondFactorGate({ required: (await getSessionPolicy()).requireSecondFactor, amr, steppedUp: true }) === "allow";
}

/** A new way into an account is written down and told to its owner, so one added with a stolen session does not stay unseen. */
async function passkeyAdded(req: NextRequest, user: { id: string; email: string; name: string }, label: string, how: "account page" | "recovery code" | "reset link"): Promise<void> {
  const meta = requestMeta(req);
  await recordAdminAction({
    actor: { id: user.id, email: user.email },
    action: "auth.passkey_added",
    targetType: "user",
    targetId: user.id,
    summary: `${user.email} added the passkey "${label}" (${how})`,
    metadata: { how },
    clientIp: meta.ip ?? null,
  });
  try {
    const ws = await workspaceView();
    await afterCommit(() => sendMail({ to: user.email, ...passkeyAddedEmail({ name: user.name, workspace: ws.slug ?? ws.name, passkey: label, how, ip: meta.ip ?? null, userAgent: meta.userAgent ?? null, consoleUrl: ws.origin }) }));
  } catch (e) {
    console.warn(`[auth] new passkey notice not sent for ${user.id}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function handler(req: NextRequest) {
  const ip = clientIp(req.headers) ?? "unknown";
  const key = `${ip}:${new URL(req.url).pathname}`;
  if (!checkRateLimit(key, 10, 60_000)) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const mode = body.mode;

  if (mode === "add") {
    const user = await getCurrentUser();
    const response = body.response as RegistrationResponseJSON | undefined;
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!user) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    if (!response || !label) {
      return NextResponse.json({ error: "invalid_body" }, { status: 400 });
    }
    // Checked again here, not only at the options call: the fresh sign-in may
    // have aged out, or a second emergency passkey been added, in between.
    const emergency = await userLinkedNow(user);
    if (emergency) {
      if (body.emergency !== true) return NextResponse.json({ error: "managed_by_captivo" }, { status: 403 });
      const refusal = await emergencyEnableRefusal(user);
      if (refusal) return NextResponse.json({ error: refusal }, { status: 403 });
    }

    const expectedChallenge = await readChallenge("reg");
    if (!expectedChallenge) {
      return NextResponse.json({ error: "challenge_expired" }, { status: 401 });
    }

    const origin = consoleOrigin(req.headers);
    if (!origin || !originMatchesRp(origin, getRpId())) {
      return NextResponse.json({ error: "origin_mismatch" }, { status: 400 });
    }

    const result = await verifyRegistration(response, expectedChallenge, origin);
    if (!result.verified || !result.registrationInfo) {
      return NextResponse.json({ error: "verification_failed" }, { status: 401 });
    }
    const { credential } = result.registrationInfo;

    // Already logged in — no new Session is CREATED, only the Passkey is added.
    const created = await db.passkey.create({
      data: {
        emergency,
        userId: user.id,
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey),
        counter: BigInt(credential.counter ?? 0),
        transports: credential.transports ?? [],
        backedUp: passkeySynced(result.registrationInfo),
        label,
      },
    });
    await clearChallenge();
    if (!emergency) await passkeyAdded(req, user, label, "account page");
    if (emergency) {
      const ip = requestMeta(req).ip ?? null;
      await recordAdminAction({
        actor: { id: user.id, email: user.email },
        action: "auth.emergency_passkey_on",
        targetType: "user",
        targetId: user.id,
        summary: `${user.email} added the emergency passkey "${label}"`,
        metadata: { passkeyId: created.id, added: true },
        clientIp: ip,
      });
      await mailOwnersAboutEmergency("enabled", user, label, ip);
    }

    return NextResponse.json({ ok: true });
  }
  if (mode === "recover") {
    const claims = await readRecoverClaims();
    const userId = claims?.userId ?? null;
    const response = body.response as RegistrationResponseJSON | undefined;
    if (!userId || !response) {
      return NextResponse.json({ error: "recover_invalid" }, { status: 401 });
    }

    const user = await db.user.findUnique({ where: { id: userId } });
    if (!user || user.status !== "ACTIVE" || (await userLinkedNow(user))) {
      return NextResponse.json({ error: "recover_invalid" }, { status: 401 });
    }

    const expectedChallenge = await readChallenge("reg");
    if (!expectedChallenge) {
      return NextResponse.json({ error: "challenge_expired" }, { status: 401 });
    }

    const origin = consoleOrigin(req.headers);
    if (!origin || !originMatchesRp(origin, getRpId())) {
      return NextResponse.json({ error: "origin_mismatch" }, { status: 400 });
    }

    const result = await verifyRegistration(response, expectedChallenge, origin);
    if (!result.verified || !result.registrationInfo) {
      return NextResponse.json({ error: "verification_failed" }, { status: 401 });
    }
    const { credential } = result.registrationInfo;

    // The same two questions every sign-in answers (authentication/verify): the
    // workspace's two-step rule, and whether the directory still knows them.
    const amr = passkeyAmr(result.registrationInfo.userVerified);
    if (!(await secondFactorOk(amr))) return NextResponse.json({ error: "mfa_required" }, { status: 403 });
    const sync = await syncUserAtLogin({ id: user.id, email: user.email, role: user.role, directoryManaged: user.directoryManaged });
    if (sync.deprovisioned) {
      await clearRecoverToken();
      return NextResponse.json({ error: "revoked" }, { status: 403 });
    }

    // A NEW passkey is added to the existing user — no new User is CREATED.
    // The reset link or the recovery code behind this is consumed in the same
    // transaction: one used (or replaced) meanwhile saves nothing.
    const proof = claims!.proof;
    const resetId = "resetId" in proof ? proof.resetId : null;
    const saved = await db.$transaction(async (tx) => {
      if (resetId) {
        const used = await tx.passkeyReset.updateMany({
          where: { id: resetId, userId: user.id, usedAt: null, expiresAt: { gt: new Date() } },
          data: { usedAt: new Date() },
        });
        if (used.count === 0) return false;
      } else if ("codeAt" in proof) {
        const used = await tx.totpSecret.updateMany({
          where: { userId: user.id, lastUsedAt: proof.codeAt, disabledAt: null },
          data: { lastUsedAt: new Date() },
        });
        if (used.count === 0) return false;
      }
      await tx.passkey.create({
        data: {
          userId: user.id,
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey),
          counter: BigInt(credential.counter ?? 0),
          transports: credential.transports ?? [],
          backedUp: passkeySynced(result.registrationInfo),
          label: resetId ? "Passkey" : "Recovery passkey",
        },
      });
      return true;
    });
    if (!saved) {
      await clearRecoverToken();
      return NextResponse.json({ error: "recover_invalid" }, { status: 401 });
    }

    await passkeyAdded(req, user, resetId ? "Passkey" : "Recovery passkey", resetId ? "reset link" : "recovery code");
    const token = await createSession(user.id, { ...requestMeta(req), amr });
    (await cookies()).set(SESSION_COOKIE, token, await sessionCookieSetOptions(await sessionCookieMaxAgeSeconds()));
    await clearChallenge();
    await clearRecoverToken();

    return NextResponse.json({ ok: true });
  }
  if (mode === "invite") {
    const inviteToken = typeof body.inviteToken === "string" ? body.inviteToken : "";
    const response = body.response as RegistrationResponseJSON | undefined;
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : "Primary passkey";
    if (!inviteToken || !response) {
      return NextResponse.json({ error: "invalid_body" }, { status: 400 });
    }

    // Re-verify at registration time: the invite may have been used or
    // expired since the options call.
    const invite = await verifyInvite(inviteToken);
    if (!invite) {
      return NextResponse.json({ error: "invite_invalid" }, { status: 410 });
    }
    // Display name confirmed on the enrollment form; the invite's when omitted.
    if (body.name !== undefined && normalizeDisplayName(body.name) === null) {
      return NextResponse.json({ error: "invalid_name" }, { status: 400 });
    }
    const displayName = normalizeDisplayName(body.name) ?? invite.name;

    const expectedChallenge = await readChallenge("reg");
    if (!expectedChallenge) {
      return NextResponse.json({ error: "challenge_expired" }, { status: 401 });
    }

    const origin = consoleOrigin(req.headers);
    if (!origin || !originMatchesRp(origin, getRpId())) {
      return NextResponse.json({ error: "origin_mismatch" }, { status: 400 });
    }

    const result = await verifyRegistration(response, expectedChallenge, origin);
    if (!result.verified || !result.registrationInfo) {
      return NextResponse.json({ error: "verification_failed" }, { status: 401 });
    }
    const { credential } = result.registrationInfo;

    const amr = passkeyAmr(result.registrationInfo.userVerified);
    if (!(await secondFactorOk(amr))) return NextResponse.json({ error: "mfa_required" }, { status: 403 });

    // The uid generated during the options step was embedded in the resident
    // credential as the WebAuthn userHandle — User.id must take the same
    // value here, otherwise userHandle != User.id (see the note in
    // registration/options/route.ts).
    const uid = await readChallengeUid("reg");

    let userId: string;
    try {
      // User + Passkey + invite-consumption in a single transaction: if one
      // fails, none of it is committed (this also prevents a double-enroll
      // race — the conditional update in invite.updateMany({ id, usedAt: null })
      // ensures only one of two concurrent verifies gets count:1; the other
      // sees count:0, throws INVITE_ALREADY_USED, and the transaction rolls
      // back, so neither User gets committed).
      const user = await db.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            ...(uid ? { id: uid } : {}),
            email: invite.email,
            name: displayName,
            role: invite.role,
            phone: invite.phone,
            company: invite.company,
            status: "ACTIVE",
          },
        });
        await tx.passkey.create({
          data: {
            userId: created.id,
            credentialId: credential.id,
            publicKey: Buffer.from(credential.publicKey),
            counter: BigInt(credential.counter ?? 0),
            transports: credential.transports ?? [],
            backedUp: passkeySynced(result.registrationInfo),
            label,
          },
        });
        const consumed = await tx.invite.updateMany({
          where: { id: invite.id, usedAt: null },
          data: { usedAt: new Date() },
        });
        if (consumed.count === 0) {
          throw new Error("INVITE_ALREADY_USED");
        }
        return created;
      });
      userId = user.id;
    } catch (err) {
      if (err instanceof Error && err.message === "INVITE_ALREADY_USED") {
        return NextResponse.json({ error: "invite_invalid" }, { status: 410 });
      }
      return NextResponse.json({ error: "email_taken" }, { status: 409 });
    }

    const token = await createSession(userId, { ...requestMeta(req), amr });
    (await cookies()).set(SESSION_COOKIE, token, await sessionCookieSetOptions(await sessionCookieMaxAgeSeconds()));
    await clearChallenge();

    return NextResponse.json({ ok: true });
  }
  if (mode !== "setup") {
    return NextResponse.json({ error: "invalid_mode" }, { status: 400 });
  }

  const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const response = body.response as RegistrationResponseJSON | undefined;
  const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : "Primary passkey";
  if (!email || !name || !response) {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }
  if (!setupCodeMatches(body.code)) {
    return NextResponse.json({ error: "setup_code_wrong" }, { status: 403 });
  }

  const expectedChallenge = await readChallenge("reg");
  if (!expectedChallenge) {
    return NextResponse.json({ error: "challenge_expired" }, { status: 401 });
  }

  const origin = consoleOrigin(req.headers);
  if (!origin || !originMatchesRp(origin, getRpId())) {
    return NextResponse.json({ error: "origin_mismatch" }, { status: 400 });
  }

  const result = await verifyRegistration(response, expectedChallenge, origin);
  if (!result.verified || !result.registrationInfo) {
    return NextResponse.json({ error: "verification_failed" }, { status: 401 });
  }
  const { credential } = result.registrationInfo;

  // Someone else may have completed setup between the options call and verify.
  // Checked again under a lock where the account is created.
  const setup = resolveSetupRole();
  if (!setup.allowed) {
    return NextResponse.json({ error: "setup_disabled" }, { status: 404 });
  }
  if (await hasAnyUser()) {
    return NextResponse.json({ error: "already_setup" }, { status: 409 });
  }

  // The uid generated during the options step was embedded in the resident
  // credential as the WebAuthn userHandle — User.id must take the same
  // value here, otherwise userHandle != User.id (see the note in
  // registration/options/route.ts).
  const uid = await readChallengeUid("reg");

  let userId: string;
  try {
    // Creating the User + Passkey in a single DB transaction: if one fails,
    // the other is rolled back too (no "locked" ADMIN without a passkey).
    const user = await db.$transaction(async (tx) => {
      // One set-up at a time, and only the first: two at once made two admins.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`setup:${currentTenantId()}`}, 0))`;
      if ((await tx.user.count()) > 0) return null;
      const created = await tx.user.create({
        data: { ...(uid ? { id: uid } : {}), email, name, role: setup.role, status: "ACTIVE" },
      });
      await tx.passkey.create({
        data: {
          userId: created.id,
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey),
          counter: BigInt(credential.counter ?? 0),
          transports: credential.transports ?? [],
          backedUp: passkeySynced(result.registrationInfo),
          label,
        },
      });
      return created;
    });
    if (!user) return NextResponse.json({ error: "already_setup" }, { status: 409 });
    userId = user.id;
  } catch {
    return NextResponse.json({ error: "email_taken" }, { status: 409 });
  }

  const token = await createSession(userId, { ...requestMeta(req), amr: passkeyAmr(result.registrationInfo.userVerified) });
  (await cookies()).set(SESSION_COOKIE, token, await sessionCookieSetOptions(await sessionCookieMaxAgeSeconds()));
  await clearChallenge();

  return NextResponse.json({ ok: true });
}

export const POST = withTenantRoute(handler);
