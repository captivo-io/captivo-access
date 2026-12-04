package main

import (
	"crypto/mlkem"
	"encoding/base64"
	"strings"
	"testing"
)

func TestVaultPublicKeyFromHeaderAcceptsOnlyA32ByteKey(t *testing.T) {
	ok := base64.StdEncoding.EncodeToString(make([]byte, 32))
	if vaultPublicKeyFromHeader(ok) != ok {
		t.Fatal("a 32-byte key is kept")
	}
	for _, bad := range []string{"", "x", base64.StdEncoding.EncodeToString(make([]byte, 31)), ok + "\r\nX: y"} {
		if vaultPublicKeyFromHeader(bad) != "" {
			t.Fatalf("accepted %q", bad)
		}
	}
}

func TestVaultKemKeyFromHeaderAcceptsOnlyAValidMLKEM768Key(t *testing.T) {
	dk, err := mlkem.GenerateKey768()
	if err != nil {
		t.Fatal(err)
	}
	ok := base64.StdEncoding.EncodeToString(dk.EncapsulationKey().Bytes())
	if vaultKemKeyFromHeader(ok) != ok {
		t.Fatal("a valid ML-KEM-768 key is kept")
	}
	outOfRange := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("\xff", mlkem.EncapsulationKeySize768)))
	for _, bad := range []string{"", "x", base64.StdEncoding.EncodeToString(make([]byte, 1183)), outOfRange, ok + "\r\nX: y"} {
		if vaultKemKeyFromHeader(bad) != "" {
			t.Fatalf("accepted %.40q", bad)
		}
	}
}

func TestVaultPlaceholderIsUniqueAndUnmistakable(t *testing.T) {
	a, b := vaultPlaceholder(), vaultPlaceholder()
	if a == b || !strings.HasPrefix(a, "\x00captivo-vault:") || len(a) != len("\x00captivo-vault:")+32 {
		t.Fatalf("%q %q", a, b)
	}
}

// With a sealed secret the connect instruction carries the placeholder, never
// a secret the data-plane could hold.
func TestBuildConnectUsesThePlaceholderForASealedSecret(t *testing.T) {
	ph := vaultPlaceholder()
	got := string(buildConnect([]string{"hostname", "password"}, GuacConn{Hostname: "h", Secret: ph, SealedSecret: "cv1:x", SecretKind: "PASSWORD"}))
	if !strings.Contains(got, ph) {
		t.Fatalf("%q", got)
	}
}
