import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { cookieSecure } from "./cookies";

// Short-lived, jose-signed cookie for the TOTP recovery flow — mirrors the
// pattern in challenge.ts. `/api/auth/recover` sets this cookie after
// verifying email+TOTP; registration mode:"recover" requires it (to add
// a new Passkey to an existing user).
const COOKIE = "ca_recover";

function secret(): Uint8Array {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET is required");
  return new TextEncoder().encode(s);
}

/**
 * What the cookie stands for: an admin-issued reset link, or the recovery code
 * accepted at `codeAt` (TotpSecret.lastUsedAt). Either is consumed when the new
 * passkey is saved, so the cookie works once, and not at all after a reset.
 */
export type RecoverProof = { resetId: string } | { codeAt: Date };

export async function setRecoverToken(userId: string, proof: RecoverProof): Promise<void> {
  const jwt = await new SignJWT({ userId, purpose: "recover", ...("resetId" in proof ? { resetId: proof.resetId } : { codeAt: proof.codeAt.getTime() }) })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("10m")
    .sign(secret());
  (await cookies()).set(COOKIE, jwt, { httpOnly: true, secure: await cookieSecure(), sameSite: "lax", maxAge: 600, path: "/" });
}

export async function readRecoverToken(): Promise<string | null> {
  return (await readRecoverClaims())?.userId ?? null;
}

export async function readRecoverClaims(): Promise<{ userId: string; proof: RecoverProof } | null> {
  const c = (await cookies()).get(COOKIE)?.value;
  if (!c) return null;
  try {
    const { payload } = await jwtVerify(c, secret());
    if (payload.purpose !== "recover" || typeof payload.userId !== "string") return null;
    if (typeof payload.resetId === "string") return { userId: payload.userId, proof: { resetId: payload.resetId } };
    if (typeof payload.codeAt === "number") return { userId: payload.userId, proof: { codeAt: new Date(payload.codeAt) } };
    return null;
  } catch {
    return null;
  }
}

export async function clearRecoverToken(): Promise<void> {
  (await cookies()).delete({ name: COOKIE, path: "/" });
}
