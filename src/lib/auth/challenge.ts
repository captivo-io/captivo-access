import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { cookieSecure } from "./cookies";

const COOKIE = "ca_challenge";

function secret(): Uint8Array {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET is required");
  return new TextEncoder().encode(s);
}

// The challenge travels in the signed cookie, so clearing the cookie does not
// stop a copy of the whole request from being sent again. Remember what was
// answered until it would have expired anyway. In memory, like the rate limits
// (lib/rate-limit.ts): one manager process.
const g = globalThis as unknown as { usedChallenges?: Map<string, number> };
const used = (g.usedChallenges ??= new Map<string, number>());
const CHALLENGE_TTL_MS = 5 * 60_000;

/** True the first time a challenge is spent, false for every later try. Call it once the answer is verified. */
export function spendChallenge(challenge: string, now = Date.now()): boolean {
  for (const [k, until] of used) {
    if (until > now) break; // insertion order is expiry order
    used.delete(k);
  }
  if (used.has(challenge)) return false;
  used.set(challenge, now + CHALLENGE_TTL_MS + 5_000);
  return true;
}

export async function setChallenge(challenge: string, purpose: "reg" | "auth", uid?: string): Promise<void> {
  const payload: Record<string, string> = { challenge, purpose };
  if (uid !== undefined) payload.uid = uid;
  const jwt = await new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("5m")
    .sign(secret());
  (await cookies()).set(COOKIE, jwt, { httpOnly: true, secure: await cookieSecure(), sameSite: "lax", maxAge: 300, path: "/" });
}

export async function readChallenge(purpose: "reg" | "auth"): Promise<string | null> {
  const c = (await cookies()).get(COOKIE)?.value;
  if (!c) return null;
  try {
    const { payload } = await jwtVerify(c, secret());
    if (payload.purpose !== purpose) return null;
    return String(payload.challenge);
  } catch {
    return null;
  }
}

/** Reads the uid if it was passed to setChallenge for "reg" (setup/invite — to
 *  align the persistent User.id with the WebAuthn userHandle). auth/add/recover
 *  don't set a uid → returns null. */
export async function readChallengeUid(purpose: "reg" | "auth"): Promise<string | null> {
  const c = (await cookies()).get(COOKIE)?.value;
  if (!c) return null;
  try {
    const { payload } = await jwtVerify(c, secret());
    if (payload.purpose !== purpose) return null;
    return typeof payload.uid === "string" ? payload.uid : null;
  } catch {
    return null;
  }
}

export async function clearChallenge(): Promise<void> {
  (await cookies()).delete({ name: COOKIE, path: "/" });
}
