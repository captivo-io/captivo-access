import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** AES-256-GCM. ENCRYPTION_KEY = 32-byte hex (64 characters). Format: base64(iv|tag|ct). */
const IV_BYTES = 12;
const TAG_BYTES = 16;

function key(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    // Enforce hex-ness, not just length: Buffer.from(x,"hex") silently drops
    // non-hex chars, so a 64-char non-hex value would yield a short/weak key.
    throw new Error("ENCRYPTION_KEY must be 32-byte hex (64 hex characters) — openssl rand -hex 32");
  }
  return Buffer.from(hex, "hex");
}

export function encrypt(plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key(), iv, { authTagLength: TAG_BYTES });
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString("base64");
}

export function decrypt(payload: string): string {
  return open(Buffer.from(payload, "base64")).toString("utf8");
}

/**
 * iv(12) | tag(16) | ciphertext, authenticated. The decipher is told the tag
 * length (authTagLength) and the tag is checked to be exactly 16 bytes: GCM
 * would otherwise accept a shorter tag, which is far easier to forge.
 */
function open(buf: Buffer): Buffer {
  if (buf.length < IV_BYTES + TAG_BYTES) throw new Error("Encrypted data is corrupted");
  const iv = buf.subarray(0, IV_BYTES);
  const tag = buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ct = buf.subarray(IV_BYTES + TAG_BYTES);
  if (tag.length !== TAG_BYTES) throw new Error("Encrypted data is corrupted");
  const decipher = createDecipheriv("aes-256-gcm", key(), iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/** AES-256-GCM for binary data. Layout: iv(12) | tag(16) | ciphertext (raw, no base64). */
export function encryptBytes(plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key(), iv, { authTagLength: TAG_BYTES });
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]);
}

export function decryptBytes(payload: Buffer): Buffer {
  return open(payload);
}
