import { NextRequest, NextResponse } from "next/server";
import { clientIp } from "@/lib/request-ip";
import { db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { verifyTotp } from "@/lib/auth/totp";
import { setRecoverToken } from "@/lib/auth/recover-token";
import { normalizeEmail } from "@/lib/auth/email";
import { currentTenantId } from "@/lib/tenant/context";
import { withTenantRoute } from "@/lib/tenant/request";
import { checkRateLimit } from "@/lib/rate-limit";
import { recordAdminAction } from "@/lib/audit/admin";
import { retireLocalSignIn, userLinkedNow } from "@/lib/auth/local-sign-in";

// A 30-second code is accepted once: a second use inside this window is a replay.
const TOTP_REPLAY_WINDOW_MS = 60_000;
// Codes one account may try, from any address: six digits must not be guessable
// by spreading the attempts out.
const ACCOUNT_ATTEMPTS = 5;
const ACCOUNT_WINDOW_MS = 15 * 60_000;

async function recordFailure(userId: string, email: string, ip: string | undefined, why: string) {
  await recordAdminAction({
    actor: { id: userId, email },
    action: "auth.sign_in_failed",
    targetType: "user",
    targetId: userId,
    summary: `Recovery code rejected for ${email} (${why})`,
    metadata: { method: "recovery", reason: why },
    clientIp: ip ?? null,
  });
}

// To avoid leaking user enumeration: user doesn't exist / TOTP not set up /
// wrong code — all return the SAME 401 + "recover_failed". Only a fully
// valid email+TOTP combination earns a recovery cookie.
function failed(): NextResponse {
  return NextResponse.json({ error: "recover_failed" }, { status: 401 });
}

async function handler(req: NextRequest) {
  const ip = clientIp(req.headers) ?? "unknown";
  const key = `${ip}:${new URL(req.url).pathname}`;
  if (!checkRateLimit(key, 10, 60_000)) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const email = typeof body.email === "string" ? normalizeEmail(body.email).slice(0, 320) : "";
  const totp = typeof body.totp === "string" ? body.totp.trim() : "";
  if (!email || !totp) {
    return failed();
  }

  // Counted by the address as normalised, before looking it up: the answer is
  // the same for an address nobody has, however it is written.
  if (!checkRateLimit(`recover:${currentTenantId()}:${email}`, ACCOUNT_ATTEMPTS, ACCOUNT_WINDOW_MS)) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }
  const user = await db.user.findFirst({ where: { email }, include: { totp: true } });
  if (!user || user.status !== "ACTIVE" || !user.totp || !user.totp.confirmedAt) {
    return failed();
  }

  let secret: string;
  try {
    secret = decrypt(user.totp.secret);
  } catch {
    return failed();
  }

  const clientAddress = clientIp(req.headers) ?? undefined;
  if (!verifyTotp(totp, secret)) {
    await recordFailure(user.id, user.email, clientAddress, "wrong_code");
    return failed();
  }
  // Single use: claim the code atomically so two requests with the same code
  // cannot both win.
  const codeAt = new Date();
  const claimed = await db.totpSecret.updateMany({
    where: { userId: user.id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(Date.now() - TOTP_REPLAY_WINDOW_MS) } }] },
    data: { lastUsedAt: codeAt },
  });
  if (claimed.count === 0) {
    await recordFailure(user.id, user.email, clientAddress, "code_already_used");
    return failed();
  }

  // A user linked to Captivo ID recovers there (lib/auth/id-linked.ts). Told
  // only after a correct code, so the answer reveals nothing to a guesser.
  if (await userLinkedNow(user)) {
    await recordFailure(user.id, user.email, clientAddress, "use_captivo");
    await retireLocalSignIn(user, { ip: clientAddress ?? null, via: "recovery" });
    return NextResponse.json({ error: "use_captivo" }, { status: 403 });
  }

  await setRecoverToken(user.id, { codeAt });
  return NextResponse.json({ ok: true });
}

export const POST = withTenantRoute(handler);
