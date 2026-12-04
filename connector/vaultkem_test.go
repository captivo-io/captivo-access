package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/mlkem"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/kurtserdar/captivo-access/tunnel"
)

type v2Target struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
}

type v2Vector struct {
	XPriv     string   `json:"recipientX25519PrivateHex"`
	XPub      string   `json:"recipientX25519PublicHex"`
	KemSeed   string   `json:"recipientKemSeedHex"`
	KemPubSHA string   `json:"recipientKemPublicSha256Hex"`
	Target    v2Target `json:"target"`
	Plaintext string   `json:"plaintext"`
	Sealed    string   `json:"sealed"`
	Reconcile struct {
		Target    v2Target `json:"target"`
		Plaintext string   `json:"plaintext"`
		Sealed    string   `json:"sealed"`
	} `json:"reconcile"`
	GoSealed *struct {
		Target    v2Target `json:"target"`
		Plaintext string   `json:"plaintext"`
		Sealed    string   `json:"sealed"`
	} `json:"goSealed"`
}

const v2VectorPath = "testdata/vault-seal-v2-vector.json"

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// vectorKeys builds the vector's recipient and registers its ML-KEM half.
func vectorKeys(t *testing.T, v v2Vector) (*ecdh.PrivateKey, *mlkem.DecapsulationKey768) {
	t.Helper()
	x, err := ecdh.X25519().NewPrivateKey(mustHex(t, v.XPriv))
	if err != nil {
		t.Fatal(err)
	}
	kem, err := mlkem.NewDecapsulationKey768(mustHex(t, v.KemSeed))
	if err != nil {
		t.Fatal(err)
	}
	registerVaultKem(x, kem)
	return x, kem
}

func aadOf(tg v2Target, purpose string) []byte {
	return encodeGuacInstruction([]string{purpose, tg.Host, strconv.Itoa(tg.Port), tg.Username})
}

func loadV2Vector(t *testing.T) v2Vector {
	t.Helper()
	raw, err := os.ReadFile(v2VectorPath)
	if err != nil {
		t.Fatal(err)
	}
	var v v2Vector
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// The vector src/lib/vault/seal.ts produced: same keys from the same private
// values, and its seals open here (Go's crypto/mlkem against noble's ML-KEM).
func TestVaultSealV2SharedVector(t *testing.T) {
	v := loadV2Vector(t)
	x, kem := vectorKeys(t, v)
	if hex.EncodeToString(x.PublicKey().Bytes()) != v.XPub {
		t.Fatal("X25519 public key differs from the vector")
	}
	sum := sha256.Sum256(kem.EncapsulationKey().Bytes())
	if hex.EncodeToString(sum[:]) != v.KemPubSHA {
		t.Fatal("ML-KEM-768 encapsulation key differs from the vector (seed expansion)")
	}
	if !strings.HasPrefix(v.Sealed, "cv2:") {
		t.Fatal("vector is not cv2")
	}
	got, err := openSealed(x, v.Sealed, aadOf(v.Target, "target"))
	if err != nil || got != v.Plaintext {
		t.Fatalf("vector does not open: %q %v", got, err)
	}
	got, err = openSealed(x, v.Reconcile.Sealed, aadOf(v.Reconcile.Target, "reconcile"))
	if err != nil || got != v.Reconcile.Plaintext {
		t.Fatalf("reconcile vector does not open: %q %v", got, err)
	}
	// The reconcile seal is bound to "reconcile": never opens as a session secret.
	if _, err := openSealed(x, v.Reconcile.Sealed, aadOf(v.Reconcile.Target, "target")); err == nil {
		t.Fatal("reconcile seal opened as a target secret")
	}
	if v.GoSealed == nil {
		t.Fatal("vector lacks goSealed (run with GEN_GO_SEALED=1)")
	}
	if got, err := openSealed(x, v.GoSealed.Sealed, aadOf(v.GoSealed.Target, "target")); err != nil || got != v.GoSealed.Plaintext {
		t.Fatalf("goSealed does not open: %v", err)
	}
}

// GEN_GO_SEALED=1 go test -run TestGenGoSealed writes a fresh Go-made seal
// into the vector for seal.test.ts to open.
func TestGenGoSealed(t *testing.T) {
	if os.Getenv("GEN_GO_SEALED") == "" {
		t.Skip("generator")
	}
	raw, _ := os.ReadFile(v2VectorPath)
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	v := loadV2Vector(t)
	x, kem := vectorKeys(t, v)
	tg := v2Target{Host: "db.example.internal", Port: 5432, Username: "svc_ÜÖ"}
	pt := "Go-sealed: ML-KEM-768 + X25519 ✓"
	s, err := sealToKey(vaultPublicKeyB64(x), base64.StdEncoding.EncodeToString(kem.EncapsulationKey().Bytes()), pt, aadOf(tg, "target"))
	if err != nil {
		t.Fatal(err)
	}
	m["goSealed"] = map[string]any{"target": tg, "plaintext": pt, "sealed": s}
	out, _ := json.MarshalIndent(m, "", "  ")
	if err := os.WriteFile(v2VectorPath, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestVaultSealV2RefusesTamperingAndOtherKeys(t *testing.T) {
	v := loadV2Vector(t)
	x, _ := vectorKeys(t, v)
	aad := aadOf(v.Target, "target")
	raw, _ := base64.StdEncoding.DecodeString(v.Sealed[4:])
	flip := func(i int) string {
		b := append([]byte{}, raw...)
		b[i] ^= 1
		return "cv2:" + base64.StdEncoding.EncodeToString(b)
	}
	for name, s := range map[string]string{
		"ephemeral": flip(3), "ML-KEM ciphertext": flip(32 + 500), "nonce": flip(32 + 1088 + 1),
		"ciphertext": flip(32 + 1088 + 12), "tag": flip(len(raw) - 1),
		"truncated": "cv2:" + base64.StdEncoding.EncodeToString(raw[:32+1088+12+15]),
		"as cv1":    "cv1:" + base64.StdEncoding.EncodeToString(raw),
	} {
		if _, err := openSealed(x, s, aad); err == nil {
			t.Fatalf("%s: tampered seal opened", name)
		}
	}
	if _, err := openSealed(x, v.Sealed, aadOf(v2Target{Host: "10.0.0.6", Port: 3389, Username: v.Target.Username}, "target")); err == nil {
		t.Fatal("opened for another host")
	}
	// Another connector (its own X25519 and ML-KEM keys): does not open.
	other := newTestVaultPair(t)
	if _, err := openSealed(other, v.Sealed, aad); err == nil {
		t.Fatal("opened with another key")
	}
	// The right X25519 key without its ML-KEM half: refused, not guessed.
	bare, _ := ecdh.X25519().NewPrivateKey(mustHex(t, v.XPriv))
	vaultKems.Delete(string(bare.PublicKey().Bytes()))
	if _, err := openSealed(bare, v.Sealed, aad); err == nil {
		t.Fatal("cv2 opened without the ML-KEM key")
	}
}

// newTestVaultPair makes a connector key pair with both halves registered.
func newTestVaultPair(t *testing.T) *ecdh.PrivateKey {
	t.Helper()
	x, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	kem, err := mlkem.GenerateKey768()
	if err != nil {
		t.Fatal(err)
	}
	registerVaultKem(x, kem)
	return x
}

func TestSealToKeyPicksTheFormatAndOldSealsStillOpen(t *testing.T) {
	k := newTestVaultPair(t)
	aad := vaultTargetAAD("10.0.0.5", "22", "root")
	v1, err := sealToKey(vaultPublicKeyB64(k), "", "pw-1", aad)
	if err != nil || !strings.HasPrefix(v1, "cv1:") {
		t.Fatalf("no kem key must give cv1: %q %v", v1, err)
	}
	v2, err := sealToKey(vaultPublicKeyB64(k), vaultKemPublicKeyB64(k), "pw-2", aad)
	if err != nil || !strings.HasPrefix(v2, "cv2:") {
		t.Fatalf("kem key must give cv2: %v", err)
	}
	for s, want := range map[string]string{v1: "pw-1", v2: "pw-2"} {
		if got, err := openSealed(k, s, aad); err != nil || got != want {
			t.Fatalf("does not open: %v", err)
		}
	}
	// A malformed or out-of-range ML-KEM key is refused, never sealed to.
	if _, err := sealToKey(vaultPublicKeyB64(k), base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0xff}, mlkem.EncapsulationKeySize768)), "x", aad); err == nil {
		t.Fatal("sealed to an ML-KEM key that fails the modulus check")
	}
	if _, err := sealToKey(vaultPublicKeyB64(k), "AAAA", "x", aad); err == nil {
		t.Fatal("sealed to a short ML-KEM key")
	}
}

func TestVaultKemKeyIsKeptAndNeverReplaced(t *testing.T) {
	p := filepath.Join(t.TempDir(), "vault-mlkem.key")
	a, err := loadOrCreateVaultKem(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(p); fi.Mode().Perm() != 0o600 || fi.Size() != 64 {
		t.Fatalf("mode %v size %d", fi.Mode().Perm(), fi.Size())
	}
	b, err := loadOrCreateVaultKem(p)
	if err != nil || !bytes.Equal(a.EncapsulationKey().Bytes(), b.EncapsulationKey().Bytes()) {
		t.Fatal("a restart must reuse the key")
	}
	if err := os.WriteFile(p, []byte("short"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadOrCreateVaultKem(p); err == nil {
		t.Fatal("a malformed key must be an error, not replaced")
	}
	if got, _ := os.ReadFile(p); string(got) != "short" {
		t.Fatal("the malformed file was overwritten")
	}
}

func TestResealUpgradesItsOwnCopyToCv2(t *testing.T) {
	k := newTestVaultPair(t)
	dst := newTestVaultPair(t)
	old := newTestVaultPair(t) // a connector the control plane names without an ML-KEM key
	aad := vaultTargetAAD("10.0.0.5", "3389", "admin")
	cv1, _ := sealToKey(vaultPublicKeyB64(k), "", "pw-Ü", aad)
	own := vaultPublicKeyB64(k)
	out := reseal(k, tunnel.ResealRequest{Items: []tunnel.ResealItem{{
		ID: "a", Sealed: cv1, Host: "10.0.0.5", Port: "3389", Username: "admin",
		To: []string{own, vaultPublicKeyB64(dst), vaultPublicKeyB64(old)},
		// A key for its own X25519 key is ignored: it always uses its own.
		ToKem: map[string]string{own: vaultKemPublicKeyB64(dst), vaultPublicKeyB64(dst): vaultKemPublicKeyB64(dst)},
	}}})
	s := out.Items[0].Seals
	if out.Items[0].Error != "" || !strings.HasPrefix(s[own], "cv2:") || !strings.HasPrefix(s[vaultPublicKeyB64(dst)], "cv2:") || !strings.HasPrefix(s[vaultPublicKeyB64(old)], "cv1:") {
		t.Fatalf("formats: %+v", out.Items[0])
	}
	for key, seal := range map[*ecdh.PrivateKey]string{k: s[own], dst: s[vaultPublicKeyB64(dst)], old: s[vaultPublicKeyB64(old)]} {
		if got, err := openSealed(key, seal, aad); err != nil || got != "pw-Ü" {
			t.Fatalf("copy does not open: %v", err)
		}
	}
	// Its own copy already cv2: nothing to do for its own key.
	out = reseal(k, tunnel.ResealRequest{Items: []tunnel.ResealItem{{ID: "b", Sealed: s[own], Host: "10.0.0.5", Port: "3389", Username: "admin", To: []string{own}}}})
	if len(out.Items[0].Seals) != 0 || out.Items[0].Error != "" {
		t.Fatalf("a cv2 copy was resealed again: %+v", out.Items[0])
	}
}
