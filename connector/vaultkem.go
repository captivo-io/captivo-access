package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/mlkem"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// The connector's ML-KEM-768 key (FIPS 203), the post-quantum half of the
// hybrid cv2 seal (vault.go). It is kept as its 64-byte seed (d || z) next to
// the X25519 vault key, created on the first start of 2.97.0 and, like that
// key, never replaced: a malformed file is an error. Its public half is
// announced next to the X25519 key (X-Vault-Kem-Key), and the control plane
// seals to both from then on.

const kemSeedLen = mlkem.SeedSize // 64

// vaultKems maps an X25519 vault key (its public bytes) to the ML-KEM key that
// belongs with it. main registers the connector's own pair; tests register
// theirs. openSealed and the sealing helpers look the ML-KEM half up here, so
// every caller keeps passing the one *ecdh.PrivateKey it always did.
var vaultKems sync.Map // string(x25519 public) -> *mlkem.DecapsulationKey768

func registerVaultKem(x *ecdh.PrivateKey, kem *mlkem.DecapsulationKey768) {
	if x != nil && kem != nil {
		vaultKems.Store(string(x.PublicKey().Bytes()), kem)
	}
}

func vaultKemOf(x *ecdh.PrivateKey) *mlkem.DecapsulationKey768 {
	if x == nil {
		return nil
	}
	if v, ok := vaultKems.Load(string(x.PublicKey().Bytes())); ok {
		return v.(*mlkem.DecapsulationKey768)
	}
	return nil
}

// vaultKemPublicKeyB64 is what the connector announces: base64 of the 1184-byte
// encapsulation key, or "" without one.
func vaultKemPublicKeyB64(x *ecdh.PrivateKey) string {
	if kem := vaultKemOf(x); kem != nil {
		return base64.StdEncoding.EncodeToString(kem.EncapsulationKey().Bytes())
	}
	return ""
}

// loadOrCreateVaultKem returns the ML-KEM-768 key kept at path, generating it
// on first use. O_EXCL: two starts racing must not leave two different keys.
func loadOrCreateVaultKem(path string) (*mlkem.DecapsulationKey768, error) {
	b, err := os.ReadFile(path)
	if err == nil {
		if len(b) != kemSeedLen {
			return nil, fmt.Errorf("vault ML-KEM key %s is malformed (%d bytes): refusing to replace it (sealed secrets would become unreadable)", path, len(b))
		}
		return mlkem.NewDecapsulationKey768(b)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	seed := make([]byte, kemSeedLen)
	if _, err := io.ReadFull(rand.Reader, seed); err != nil {
		return nil, err
	}
	k, err := mlkem.NewDecapsulationKey768(seed)
	if err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	if _, err := f.Write(seed); err != nil {
		f.Close()
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	return k, nil
}

func vaultV2Salt(ephPub, kemCt, xPub, kemPub []byte) []byte {
	h := sha256.New()
	h.Write([]byte(vaultHKDFInfoV2))
	h.Write([]byte{0})
	h.Write(ephPub)
	h.Write(kemCt)
	h.Write(xPub)
	h.Write(kemPub)
	return h.Sum(nil)
}

func openSealedV2(k *ecdh.PrivateKey, sealed string, aad []byte) (string, error) {
	kem := vaultKemOf(k)
	if kem == nil {
		return "", errors.New("a hybrid (cv2) sealed secret but this connector has no ML-KEM key")
	}
	raw, err := base64.StdEncoding.DecodeString(sealed[len(vaultSealPrefixV2):])
	if err != nil || len(raw) < 32+mlkem.CiphertextSize768+12+16 {
		return "", errors.New("malformed sealed secret")
	}
	ephPub, kemCt := raw[:32], raw[32:32+mlkem.CiphertextSize768]
	nonce, ct := raw[32+mlkem.CiphertextSize768:32+mlkem.CiphertextSize768+12], raw[32+mlkem.CiphertextSize768+12:]
	eph, err := ecdh.X25519().NewPublicKey(ephPub)
	if err != nil {
		return "", err
	}
	ssX, err := k.ECDH(eph) // errors on an all-zero result
	if err != nil {
		return "", err
	}
	ssM, err := kem.Decapsulate(kemCt) // implicit rejection: a bad ct_m gives a key GCM refuses
	if err != nil {
		return "", errors.New("malformed sealed secret")
	}
	salt := vaultV2Salt(ephPub, kemCt, k.PublicKey().Bytes(), kem.EncapsulationKey().Bytes())
	key := hkdfSHA256(append(append([]byte{}, ssM...), ssX...), salt, []byte(vaultHKDFInfoV2))
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	pt, err := gcm.Open(nil, nonce, ct, aad)
	if err != nil {
		return "", errors.New("sealed secret does not open with this connector's key for this target")
	}
	return string(pt), nil
}

// recipientKem is the ML-KEM key to seal to `to`: the connector's own when `to`
// is its own X25519 key (never one the control plane names for it), else the
// one the control plane sent in ToKem, else none (cv1).
func recipientKem(own *ecdh.PrivateKey, to string, toKem map[string]string) string {
	if own != nil && to == vaultPublicKeyB64(own) {
		return vaultKemPublicKeyB64(own)
	}
	return toKem[to]
}

// sealToKey is src/lib/vault/seal.ts's sealSecret: cv2 when kemB64 names the
// recipient's ML-KEM key, cv1 when it is empty. rnd supplies the ephemeral
// X25519 key (32 bytes) and then the nonce; the ML-KEM randomness comes from
// crypto/mlkem itself.
func sealToKey(pubB64, kemB64, secret string, aad []byte) (string, error) {
	return sealToKeyRand(pubB64, kemB64, secret, aad, rand.Reader)
}

func sealToKeyRand(pubB64, kemB64, secret string, aad []byte, rnd io.Reader) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(pubB64)
	if err != nil || len(raw) != 32 {
		return "", errors.New("bad recipient key")
	}
	pub, err := ecdh.X25519().NewPublicKey(raw)
	if err != nil {
		return "", err
	}
	var ek *mlkem.EncapsulationKey768
	if kemB64 != "" {
		kraw, err := base64.StdEncoding.DecodeString(kemB64)
		if err != nil || len(kraw) != mlkem.EncapsulationKeySize768 {
			return "", errors.New("bad recipient ML-KEM key")
		}
		// NewEncapsulationKey768 runs FIPS 203's encapsulation key check.
		if ek, err = mlkem.NewEncapsulationKey768(kraw); err != nil {
			return "", errors.New("bad recipient ML-KEM key")
		}
	}
	seed := make([]byte, 32)
	if _, err := io.ReadFull(rnd, seed); err != nil {
		return "", err
	}
	eph, err := ecdh.X25519().NewPrivateKey(seed)
	if err != nil {
		return "", err
	}
	ssX, err := eph.ECDH(pub)
	if err != nil {
		return "", err
	}
	ephPub := eph.PublicKey().Bytes()
	var key, head []byte
	prefix := vaultSealPrefix
	if ek == nil {
		key = hkdfSHA256(ssX, append(append([]byte{}, ephPub...), raw...), []byte(vaultHKDFInfo))
		head = ephPub
	} else {
		ssM, kemCt := ek.Encapsulate()
		key = hkdfSHA256(append(append([]byte{}, ssM...), ssX...), vaultV2Salt(ephPub, kemCt, raw, ek.Bytes()), []byte(vaultHKDFInfoV2))
		head = append(append([]byte{}, ephPub...), kemCt...)
		prefix = vaultSealPrefixV2
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, 12)
	if _, err := io.ReadFull(rnd, nonce); err != nil {
		return "", err
	}
	out := append(append(head, nonce...), gcm.Seal(nil, nonce, []byte(secret), aad)...)
	return prefix + base64.StdEncoding.EncodeToString(out), nil
}

// isCv1 reports a seal in the X25519-only format.
func isCv1(sealed string) bool { return strings.HasPrefix(sealed, vaultSealPrefix) }
