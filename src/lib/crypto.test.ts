import { describe, it, expect, beforeAll } from "vitest";
import { createCipheriv, randomBytes } from "node:crypto";
import { encrypt, decrypt, encryptBytes, decryptBytes } from "./crypto";

beforeAll(() => {
  // 32-byte hex key for AES-256-GCM.
  process.env.ENCRYPTION_KEY = "0".repeat(64);
});

describe("encryptBytes/decryptBytes", () => {
  it("round-trips arbitrary binary data", () => {
    const raw = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0, 128]);
    const enc = encryptBytes(raw);
    expect(enc.equals(raw)).toBe(false); // actually encrypted
    expect(decryptBytes(enc).equals(raw)).toBe(true);
  });

  it("produces a fresh IV each call (ciphertext differs)", () => {
    const raw = Buffer.from("same input");
    expect(encryptBytes(raw).equals(encryptBytes(raw))).toBe(false);
  });

  it("throws on a tampered payload", () => {
    const enc = encryptBytes(Buffer.from("secret"));
    enc[enc.length - 1] ^= 0xff; // flip a ciphertext byte
    expect(() => decryptBytes(enc)).toThrow();
  });

  it("throws on a too-short payload", () => {
    expect(() => decryptBytes(Buffer.alloc(10))).toThrow();
  });
});

describe("GCM tag length", () => {
  const KEY = () => Buffer.from(process.env.ENCRYPTION_KEY!, "hex");

  it("round-trips text", () => {
    expect(decrypt(encrypt("pässwörd"))).toBe("pässwörd");
  });

  it("rejects a payload whose tag is truncated (iv + 8-byte tag, nothing after)", () => {
    const enc = encryptBytes(Buffer.from(""));
    const truncated = enc.subarray(0, 12 + 8);
    expect(() => decryptBytes(truncated)).toThrow(/corrupted/);
    expect(() => decrypt(truncated.toString("base64"))).toThrow(/corrupted/);
  });

  it("rejects a ciphertext sealed with a short (4-byte) tag, even padded to full length", () => {
    // What an attacker would forge: GCM with a 4-byte tag. Laid out as iv | tag4 | ct,
    // the reader takes 16 bytes as the tag and authentication fails.
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", KEY(), iv, { authTagLength: 4 });
    const ct = Buffer.concat([c.update(Buffer.from("a forged secret value")), c.final()]);
    const forged = Buffer.concat([iv, c.getAuthTag(), ct]);
    expect(() => decryptBytes(forged)).toThrow();
  });

  it("rejects a tag cut to 15 bytes", () => {
    const enc = encryptBytes(Buffer.from("x".repeat(32)));
    const cut = Buffer.concat([enc.subarray(0, 12 + 15), enc.subarray(12 + 16)]);
    expect(() => decryptBytes(cut)).toThrow();
  });
});

