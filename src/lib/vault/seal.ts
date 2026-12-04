// Sealing a resource secret to a connector's vault key. Runs in the admin's
// browser (so the cloud only ever stores what it cannot open) and on the server
// for secrets that predate it (migration). Only the connector holding the
// private half can open the result: connector/vault.go is the other side of
// this format, and the two must change together. Both are tested against one
// vector (connector/testdata/vault-seal-v2-vector.json).
//
// Two formats; both are read, cv2 is written whenever the recipient announced
// an ML-KEM key (connectors from 2.97.0 do):
//
//   cv1 (X25519 only)
//   "cv1:" + base64(ephemeral X25519 public (32) | nonce (12) | AES-256-GCM ciphertext+tag)
//   key = HKDF-SHA256(X25519(eph, connector), salt = eph pub | connector pub,
//                     info = "captivo-access vault v1")
//
//   cv2 (hybrid: X25519 + ML-KEM-768, FIPS 203)
//   "cv2:" + base64(eph X25519 public (32) | ML-KEM ciphertext (1088) | nonce (12) | ciphertext+tag)
//   ss_x = X25519(eph, connector X25519 key); (ss_m, ct_m) = ML-KEM-768.Encaps(connector ML-KEM key)
//   salt = SHA-256("captivo-access vault v2" | 0x00 | eph pub | ct_m | connector X25519 pub | connector ML-KEM key)
//   key  = HKDF-SHA256(ikm = ss_m | ss_x, salt, info = "captivo-access vault v2")
//
// The key needs BOTH shared secrets, so a cv2 seal stays closed as long as
// either X25519 or ML-KEM-768 holds; the salt binds the whole transcript (both
// ciphertexts and both recipient keys). ML-KEM comes from @noble/post-quantum
// (pinned; self-audited by its author, not independently audited); X25519,
// HKDF, SHA-256 and AES-GCM stay on WebCrypto.
//
// The additional data is the same in both formats: the target, as the
// Guacamole instruction "target,<host>,<port>,<username>;". The connector opens
// a secret only for the values in the connect instruction actually sent to
// guacd, so it cannot be pointed at another machine.
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

export const SEALED_PREFIX = "cv1:";
export const SEALED_PREFIX_V2 = "cv2:";
const INFO = "captivo-access vault v1";
const INFO_V2 = "captivo-access vault v2";

/** ML-KEM-768 sizes (FIPS 203). */
export const KEM_PUBLIC_LEN = 1184;
const KEM_CT_LEN = 1088;
const V1_MIN = 32 + 12 + 16;
const V2_MIN = 32 + KEM_CT_LEN + 12 + 16;

export type VaultTarget = { host: string; port: number; username: string };

export function isSealed(stored: string): boolean {
  return stored.startsWith(SEALED_PREFIX) || stored.startsWith(SEALED_PREFIX_V2);
}

/** True for a hybrid (cv2) seal. */
export function isSealedV2(stored: string): boolean {
  return stored.startsWith(SEALED_PREFIX_V2);
}

// A connector's public key as it reports it: base64 of 32 bytes.
export function isVaultPublicKey(v: unknown): v is string {
  if (typeof v !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(v)) return false;
  return fromB64(v).length === 32;
}

/**
 * A connector's ML-KEM-768 encapsulation key as it reports it: base64 of 1184
 * bytes that pass FIPS 203's modulus check (noble's encapsulate runs it; a key
 * that fails is never sealed to).
 */
export function isVaultKemKey(v: unknown): v is string {
  if (typeof v !== "string" || !/^[A-Za-z0-9+/]{1579}=$/.test(v)) return false;
  const raw = fromB64(v);
  if (raw.length !== KEM_PUBLIC_LEN) return false;
  try {
    ml_kem768.encapsulate(raw);
    return true;
  } catch {
    return false;
  }
}

function guacElement(s: string): string {
  return `${Array.from(s).length}.${s}`;
}

// Must equal the values the data-plane puts in the connect instruction
// (dataplane/guacproto.go buildConnect): trimmed host and username, decimal port.
// A reconcile account (password rotation) is sealed for "reconcile,...": the
// connector opens it only inside a rotation, never for a session.
export type SealPurpose = "target" | "reconcile";

export function targetAAD(t: VaultTarget, purpose: SealPurpose = "target"): Uint8Array<ArrayBuffer> {
  const elems = [purpose, t.host.trim(), String(t.port), t.username.trim()];
  return new TextEncoder().encode(elems.map(guacElement).join(",") + ";");
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toB64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}

function buf(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function subtleOrThrow(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("vault_unsupported_browser");
  return subtle;
}

async function x25519(subtle: SubtleCrypto, priv: CryptoKey, pubRaw: Uint8Array): Promise<Uint8Array> {
  const pub = await subtle.importKey("raw", buf(pubRaw), { name: "X25519" }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: "X25519", public: pub } as unknown as AlgorithmIdentifier, priv, 256));
  // A low-order point gives all zeros: never a key.
  if (shared.every((b) => b === 0)) throw new Error("vault_bad_key");
  return shared;
}

async function aesKey(subtle: SubtleCrypto, ikm: Uint8Array, salt: Uint8Array, info: string, use: KeyUsage): Promise<CryptoKey> {
  const base = await subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(new TextEncoder().encode(info)) }, base, { name: "AES-GCM", length: 256 }, false, [use]);
}

async function v2Salt(subtle: SubtleCrypto, ephPub: Uint8Array, kemCt: Uint8Array, xPub: Uint8Array, kemPub: Uint8Array): Promise<Uint8Array> {
  const label = new TextEncoder().encode(INFO_V2);
  return new Uint8Array(await subtle.digest("SHA-256", buf(concat(label, new Uint8Array([0]), ephPub, kemCt, xPub, kemPub))));
}

const PKCS8_X25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);

/** Fixed randomness, for the shared test vector only: production always draws fresh values. */
export type SealFixed = { ephemeralPrivate: Uint8Array; kemMessage?: Uint8Array; nonce: Uint8Array };

async function ephemeral(subtle: SubtleCrypto, fixed?: SealFixed): Promise<{ priv: CryptoKey; pub: Uint8Array }> {
  if (fixed) {
    const priv = await subtle.importKey("pkcs8", buf(concat(PKCS8_X25519, fixed.ephemeralPrivate)), { name: "X25519" }, true, ["deriveBits"]);
    const jwk = await subtle.exportKey("jwk", priv);
    const x = jwk.x!.replace(/-/g, "+").replace(/_/g, "/");
    return { priv, pub: fromB64(x + "=".repeat((4 - (x.length % 4)) % 4)) };
  }
  const eph = (await subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  return { priv: eph.privateKey, pub: new Uint8Array(await subtle.exportKey("raw", eph.publicKey)) };
}

/**
 * Seals `secret` for `target` to a connector (or a reveal page). With the
 * recipient's ML-KEM key the result is a hybrid cv2 seal; without one (a
 * connector older than 2.97.0) it is cv1, which every connector opens.
 */
export async function sealSecret(connectorPublicKey: string, secret: string, target: VaultTarget, purpose: SealPurpose = "target", kemPublicKey?: string | null, fixed?: SealFixed): Promise<string> {
  const subtle = subtleOrThrow();
  const recipientRaw = fromB64(connectorPublicKey);
  if (recipientRaw.length !== 32) throw new Error("vault_bad_key");
  const eph = await ephemeral(subtle, fixed);
  const ssX = await x25519(subtle, eph.priv, recipientRaw);
  const nonce = fixed?.nonce ?? globalThis.crypto.getRandomValues(new Uint8Array(12));
  const aad = buf(targetAAD(target, purpose));
  const pt = buf(new TextEncoder().encode(secret));
  if (!kemPublicKey) {
    const key = await aesKey(subtle, ssX, concat(eph.pub, recipientRaw), INFO, "encrypt");
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: buf(nonce), additionalData: aad }, key, pt));
    return SEALED_PREFIX + toB64(concat(eph.pub, nonce, ct));
  }
  const kemRaw = fromB64(kemPublicKey);
  if (kemRaw.length !== KEM_PUBLIC_LEN) throw new Error("vault_bad_key");
  // Throws on a key that fails the FIPS 203 modulus check.
  const { cipherText: kemCt, sharedSecret: ssM } = fixed?.kemMessage ? ml_kem768.encapsulate(kemRaw, fixed.kemMessage) : ml_kem768.encapsulate(kemRaw);
  const salt = await v2Salt(subtle, eph.pub, kemCt, recipientRaw, kemRaw);
  const key = await aesKey(subtle, concat(ssM, ssX), salt, INFO_V2, "encrypt");
  ssM.fill(0);
  ssX.fill(0);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: buf(nonce), additionalData: aad }, key, pt));
  return SEALED_PREFIX_V2 + toB64(concat(eph.pub, kemCt, nonce, ct));
}

// Shape check for a sealed value arriving from a browser (it cannot be opened
// here, by design).
export function isSealedValue(v: unknown): v is string {
  if (typeof v !== "string" || !isSealed(v) || v.length > 64 * 1024) return false;
  const body = v.slice(SEALED_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return false;
  return fromB64(body).length >= (isSealedV2(v) ? V2_MIN : V1_MIN);
}

/** A reveal page's own keys: X25519 in WebCrypto (not extractable) and an ML-KEM-768 pair for this one look. */
export type RevealKeys = { privateKey: CryptoKey; publicKey: string; kemSecretKey: Uint8Array; kemPublicKey: string };

// Showing a saved password to an admin (password rotation's "Reveal", a
// checkout): the browser makes key pairs for this one look, the connector seals
// the password to their public halves (cv2 from 2.97.0, else cv1), and only
// this page can open the result.
export async function revealKeyPair(): Promise<RevealKeys> {
  const subtle = subtleOrThrow();
  const pair = (await subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  const kem = ml_kem768.keygen();
  return { privateKey: pair.privateKey, publicKey: toB64(new Uint8Array(await subtle.exportKey("raw", pair.publicKey))), kemSecretKey: kem.secretKey, kemPublicKey: toB64(kem.publicKey) };
}

/** Opens a cv1 or cv2 seal made to `own` for `target`. Throws when it does not open. */
export async function openSealedSecret(own: { privateKey: CryptoKey; publicKey: string; kemSecretKey?: Uint8Array; kemPublicKey?: string }, sealed: string, target: VaultTarget, purpose: SealPurpose = "target"): Promise<string> {
  const subtle = subtleOrThrow();
  if (!isSealedValue(sealed)) throw new Error("not_sealed");
  const raw = fromB64(sealed.slice(SEALED_PREFIX.length));
  const ownPub = fromB64(own.publicKey);
  const aad = buf(targetAAD(target, purpose));
  const ephRaw = raw.slice(0, 32);
  const ssX = await x25519(subtle, own.privateKey, ephRaw);
  let key: CryptoKey;
  let rest: Uint8Array;
  if (isSealedV2(sealed)) {
    if (!own.kemSecretKey || !own.kemPublicKey) throw new Error("not_sealed");
    const kemCt = raw.slice(32, 32 + KEM_CT_LEN);
    const ssM = ml_kem768.decapsulate(kemCt, own.kemSecretKey);
    key = await aesKey(subtle, concat(ssM, ssX), await v2Salt(subtle, ephRaw, kemCt, ownPub, fromB64(own.kemPublicKey)), INFO_V2, "decrypt");
    ssM.fill(0);
    rest = raw.slice(32 + KEM_CT_LEN);
  } else {
    key = await aesKey(subtle, ssX, concat(ephRaw, ownPub), INFO, "decrypt");
    rest = raw.slice(32);
  }
  ssX.fill(0);
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: buf(rest.slice(0, 12)), additionalData: aad }, key, buf(rest.slice(12)));
  return new TextDecoder().decode(pt);
}

/**
 * X25519 key → ML-KEM key, for the connectors that announced one: what
 * sealSecret's `kemPublicKey` and a connector request's `toKem` take. A key
 * two connectors report with different ML-KEM keys is left out (cv1).
 */
export function kemKeysOf(conns: { vaultPublicKey?: string | null; vaultKemKey?: string | null }[]): Record<string, string> {
  const out: Record<string, string> = {};
  const bad = new Set<string>();
  for (const c of conns) {
    if (!c.vaultPublicKey) continue;
    const k = c.vaultKemKey ?? "";
    if (c.vaultPublicKey in out && out[c.vaultPublicKey] !== k) bad.add(c.vaultPublicKey);
    out[c.vaultPublicKey] = k;
  }
  for (const k of Object.keys(out)) if (!out[k] || bad.has(k)) delete out[k];
  return out;
}
