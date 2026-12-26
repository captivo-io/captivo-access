import { randomBytes, createHash } from "node:crypto";
import { hash as argon2hash, verify as argon2verify } from "@node-rs/argon2";

/** Characters in generateToken's result (32 bytes, base64url). */
export const TOKEN_LENGTH = 43;
/** How many old argon2 link hashes one request may be compared with: each costs real CPU time. */
export const LEGACY_SCAN_MAX = 50;

export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): Promise<string> {
  return argon2hash(token);
}

export function verifyTokenHash(token: string, hash: string): Promise<boolean> {
  return argon2verify(hash, token).catch(() => false);
}

/** For session tokens and one-time links: the token is already 32B random (high entropy) → fast sha256 is enough. */
export function sha256(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
