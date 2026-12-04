import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { isSealedValue, isVaultKemKey, isVaultPublicKey, openSealedSecret, revealKeyPair, sealSecret, targetAAD, SEALED_PREFIX } from "./seal";

const subtle = globalThis.crypto.subtle;
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

// The connector's side (connector/vault.go), in WebCrypto, to check the format.
async function open(priv: CryptoKey, pubRaw: Uint8Array, sealed: string, aad: Uint8Array<ArrayBuffer>): Promise<string> {
  const raw = Uint8Array.from(Buffer.from(sealed.slice(SEALED_PREFIX.length), "base64"));
  const eph = await subtle.importKey("raw", raw.slice(0, 32), { name: "X25519" }, false, []);
  const shared = await subtle.deriveBits({ name: "X25519", public: eph } as unknown as AlgorithmIdentifier, priv, 256);
  const salt = new Uint8Array([...raw.slice(0, 32), ...pubRaw]);
  const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode("captivo-access vault v1") }, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: raw.slice(32, 44), additionalData: aad }, key, raw.slice(44));
  return new TextDecoder().decode(pt);
}

async function connectorKey() {
  const kp = (await subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pubRaw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  return { priv: kp.privateKey, pubRaw, pub: b64(pubRaw) };
}

describe("vault sealing", () => {
  it("seals a secret that only the connector's key opens, for its target", async () => {
    const k = await connectorKey();
    const target = { host: " 10.0.0.5 ", port: 3389, username: "Administratör " };
    const sealed = await sealSecret(k.pub, "Pässwörd,;.", target);
    expect(isSealedValue(sealed)).toBe(true);
    expect(sealed).not.toContain("Pässwörd");
    expect(await open(k.priv, k.pubRaw, sealed, targetAAD(target))).toBe("Pässwörd,;.");
    // Another host, port or user: does not open.
    for (const other of [{ ...target, host: "10.0.0.6" }, { ...target, port: 3390 }, { ...target, username: "guest" }]) {
      await expect(open(k.priv, k.pubRaw, sealed, targetAAD(other))).rejects.toThrow();
    }
    // Another connector: does not open.
    const k2 = await connectorKey();
    await expect(open(k2.priv, k2.pubRaw, sealed, targetAAD(target))).rejects.toThrow();
  });

  it("seals a reconcile account for rotations only, never as a session secret", async () => {
    const k = await connectorKey();
    const target = { host: "10.0.0.5", port: 22, username: "root" };
    const sealed = await sealSecret(k.pub, "r00t", target, "reconcile");
    expect(new TextDecoder().decode(targetAAD(target, "reconcile"))).toBe("9.reconcile,8.10.0.0.5,2.22,4.root;");
    expect(await open(k.priv, k.pubRaw, sealed, targetAAD(target, "reconcile"))).toBe("r00t");
    await expect(open(k.priv, k.pubRaw, sealed, targetAAD(target))).rejects.toThrow();
  });

  it("opens what was sealed to a one-off browser key (reveal)", async () => {
    const own = await revealKeyPair();
    const target = { host: "db1", port: 22, username: "alice" };
    const sealed = await sealSecret(own.publicKey, "Shown-once", target);
    expect(await openSealedSecret(own, sealed, target)).toBe("Shown-once");
    await expect(openSealedSecret(own, sealed, { ...target, host: "db2" })).rejects.toThrow();
  });

  it("binds the target exactly as the data-plane sends it (trimmed, code-point lengths)", () => {
    expect(new TextDecoder().decode(targetAAD({ host: " h ", port: 22, username: "ü" }))).toBe("6.target,1.h,2.22,1.ü;");
  });

  it("each seal is fresh", async () => {
    const k = await connectorKey();
    const t = { host: "h", port: 22, username: "u" };
    expect(await sealSecret(k.pub, "x", t)).not.toBe(await sealSecret(k.pub, "x", t));
  });

  it("accepts only well-formed keys and sealed values", async () => {
    const k = await connectorKey();
    expect(isVaultPublicKey(k.pub)).toBe(true);
    expect(isVaultPublicKey("")).toBe(false);
    expect(isVaultPublicKey(b64(new Uint8Array(31)))).toBe(false);
    expect(isVaultPublicKey(k.pub + "\nx")).toBe(false);
    expect(isSealedValue("plain")).toBe(false);
    expect(isSealedValue(SEALED_PREFIX + "AAAA")).toBe(false);
    expect(isSealedValue(SEALED_PREFIX + "%%%")).toBe(false);
  });
});

// The hybrid cv2 format against the vector connector/vaultkem_test.go checks
// too: seal.ts reproduces it byte for byte, Go opens it, and the Go-made seal
// in it opens here (noble's ML-KEM against Go's crypto/mlkem).
type Tgt = { host: string; port: number; username: string };
const V = JSON.parse(readFileSync(new URL("../../../connector/testdata/vault-seal-v2-vector.json", import.meta.url), "utf8")) as {
  recipientX25519PrivateHex: string; recipientX25519PublicHex: string; recipientKemSeedHex: string; recipientKemPublicSha256Hex: string;
  ephemeralPrivateHex: string; kemMessageHex: string; nonceHex: string; target: Tgt; plaintext: string; sealed: string;
  reconcile: { target: Tgt; plaintext: string; sealed: string }; goSealed: { target: Tgt; plaintext: string; sealed: string };
};
const hx = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));

async function vectorRecipient() {
  const priv = await subtle.importKey("pkcs8", Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), hx(V.recipientX25519PrivateHex)]), { name: "X25519" }, false, ["deriveBits"]);
  const kem = ml_kem768.keygen(hx(V.recipientKemSeedHex));
  return { privateKey: priv, publicKey: b64(hx(V.recipientX25519PublicHex)), kemSecretKey: kem.secretKey, kemPublicKey: b64(kem.publicKey) };
}

describe("hybrid vault sealing (cv2, shared vector with Go)", () => {
  it("derives the vector's ML-KEM key from its seed and reproduces the sealed value exactly", async () => {
    const r = await vectorRecipient();
    expect(createHash("sha256").update(Buffer.from(r.kemPublicKey, "base64")).digest("hex")).toBe(V.recipientKemPublicSha256Hex);
    const fixed = { ephemeralPrivate: hx(V.ephemeralPrivateHex), kemMessage: hx(V.kemMessageHex), nonce: hx(V.nonceHex) };
    expect(await sealSecret(r.publicKey, V.plaintext, V.target, "target", r.kemPublicKey, fixed)).toBe(V.sealed);
    expect(await sealSecret(r.publicKey, V.reconcile.plaintext, V.reconcile.target, "reconcile", r.kemPublicKey, fixed)).toBe(V.reconcile.sealed);
    expect(V.sealed.length).toBe(4 + Math.ceil((32 + 1088 + 12 + Buffer.byteLength(V.plaintext) + 16) / 3) * 4);
  });

  it("opens the vector and the seal Go made; the reconcile seal only as reconcile", async () => {
    const r = await vectorRecipient();
    expect(await openSealedSecret(r, V.sealed, V.target)).toBe(V.plaintext);
    expect(await openSealedSecret(r, V.goSealed.sealed, V.goSealed.target)).toBe(V.goSealed.plaintext);
    expect(await openSealedSecret(r, V.reconcile.sealed, V.reconcile.target, "reconcile")).toBe(V.reconcile.plaintext);
    await expect(openSealedSecret(r, V.reconcile.sealed, V.reconcile.target)).rejects.toThrow();
  });

  it("refuses tampering, another target, another key and a missing ML-KEM half", async () => {
    const r = await vectorRecipient();
    const raw = Buffer.from(V.sealed.slice(4), "base64");
    const flip = (i: number) => { const b = Buffer.from(raw); b[i]! ^= 1; return "cv2:" + b.toString("base64"); };
    for (const i of [3, 32 + 500, 32 + 1088 + 1, 32 + 1088 + 12, raw.length - 1]) await expect(openSealedSecret(r, flip(i), V.target)).rejects.toThrow();
    await expect(openSealedSecret(r, "cv1:" + raw.toString("base64"), V.target)).rejects.toThrow();
    await expect(openSealedSecret(r, V.sealed, { ...V.target, host: "10.0.0.6" })).rejects.toThrow();
    const other = await revealKeyPair();
    await expect(openSealedSecret({ ...other }, V.sealed, V.target)).rejects.toThrow();
    // The right X25519 key with another ML-KEM key: closed (both secrets are needed).
    await expect(openSealedSecret({ ...r, kemSecretKey: other.kemSecretKey, kemPublicKey: other.kemPublicKey }, V.sealed, V.target)).rejects.toThrow();
    await expect(openSealedSecret({ privateKey: r.privateKey, publicKey: r.publicKey }, V.sealed, V.target)).rejects.toThrow();
  });

  it("writes cv2 only with an ML-KEM key; cv1 seals still open; reveal keys take both", async () => {
    const own = await revealKeyPair();
    const t = { host: "db1", port: 22, username: "alice" };
    const v1 = await sealSecret(own.publicKey, "one", t);
    const v2 = await sealSecret(own.publicKey, "two", t, "target", own.kemPublicKey);
    expect(v1.startsWith("cv1:")).toBe(true);
    expect(v2.startsWith("cv2:")).toBe(true);
    expect(isSealedValue(v1) && isSealedValue(v2)).toBe(true);
    expect(await openSealedSecret(own, v1, t)).toBe("one");
    expect(await openSealedSecret(own, v2, t)).toBe("two");
    // Shorter than an ML-KEM ciphertext: not a cv2 value.
    expect(isSealedValue("cv2:" + b64(new Uint8Array(32 + 12 + 16)))).toBe(false);
  });

  it("accepts only ML-KEM-768 keys that pass the FIPS 203 modulus check", async () => {
    const own = await revealKeyPair();
    expect(isVaultKemKey(own.kemPublicKey)).toBe(true);
    expect(isVaultKemKey(b64(new Uint8Array(1184).fill(0xff)))).toBe(false);
    expect(isVaultKemKey(b64(new Uint8Array(1183)))).toBe(false);
    expect(isVaultKemKey(own.kemPublicKey + "\n")).toBe(false);
    expect(isVaultKemKey(42)).toBe(false);
    await expect(sealSecret(own.publicKey, "x", { host: "h", port: 1, username: "u" }, "target", b64(new Uint8Array(1184).fill(0xff)))).rejects.toThrow();
  });
});
