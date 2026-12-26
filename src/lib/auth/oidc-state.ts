import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { cookieSecure } from "./cookies";

const BASE = "ca_oidc";
/**
 * Over https the browser takes it from this host only (`__Host-`): published
 * applications live on sibling hosts, and a page there must not be able to
 * plant its own sign-in here.
 */
const cookieName = async () => ((await cookieSecure()) ? `__Host-${BASE}` : BASE);
const TTL_SECONDS = 600; // 10 minutes to complete the round trip

function secret(): Uint8Array {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET is required");
  return new TextEncoder().encode(s);
}

type OidcState = {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  /**
   * This round trip was started with `prompt=login` because the previous one
   * came back without a second factor. The callback reads it to tell "ask the
   * provider again" from "the provider was asked and the account has none".
   */
  stepUp?: boolean;
  /**
   * A fresh sign-in asked for on purpose (prompt=login, max_age=0): turning on
   * an emergency passkey needs one (lib/auth/id-linked.ts). The callback reads
   * the provider's auth_time and records it on the new session.
   */
  reauth?: boolean;
  /**
   * A guest signing in to join one live session: the invite link's token.
   * The callback hands such a round trip to lib/live/guest-signin.ts; it never
   * starts a console session.
   */
  guest?: string;
};

export async function setOidcState(data: OidcState): Promise<void> {
  const jwt = await new SignJWT({ ...data })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(`${TTL_SECONDS}s`)
    .sign(secret());
  (await cookies()).set(await cookieName(), jwt, {
    httpOnly: true,
    secure: await cookieSecure(),
    sameSite: "lax",
    maxAge: TTL_SECONDS,
    path: "/",
  });
}

export async function readOidcState(): Promise<OidcState | null> {
  const c = (await cookies()).get(await cookieName())?.value;
  if (!c) return null;
  try {
    const { payload } = await jwtVerify(c, secret());
    const { state, nonce, codeVerifier, returnTo, stepUp, reauth, guest } = payload as Record<string, unknown>;
    if (typeof state !== "string" || typeof nonce !== "string" || typeof codeVerifier !== "string" || typeof returnTo !== "string") {
      return null;
    }
    return { state, nonce, codeVerifier, returnTo, stepUp: stepUp === true, reauth: reauth === true, ...(typeof guest === "string" ? { guest } : {}) };
  } catch {
    return null;
  }
}

export async function clearOidcState(): Promise<void> {
  // Set rather than deleted: a __Host- cookie is only taken away by an answer
  // that is Secure itself.
  (await cookies()).set(await cookieName(), "", { httpOnly: true, secure: await cookieSecure(), sameSite: "lax", maxAge: 0, path: "/" });
}
