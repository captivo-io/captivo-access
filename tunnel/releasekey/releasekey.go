// Package releasekey holds the public key releases are signed with
// (docs/RELEASE-SIGNING.md), for the programs that install one: the updater
// beside a connector and the connector's own update command.
package releasekey

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/x509"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
)

// PEM is a copy of docs/release-keys/cosign.pub (a test compares them). It may
// hold several keys, one after another: a new key goes here a release before it
// is used.
//
//go:embed cosign.pub
var PEM []byte

var (
	ErrNoSignature = errors.New("it has no release signature")
	ErrWrongKey    = errors.New("its signature is not from the release key")
)

// Parse reads the keys of a PEM file.
func Parse(b []byte) ([]*ecdsa.PublicKey, error) {
	var keys []*ecdsa.PublicKey
	for {
		block, rest := pem.Decode(b)
		if block == nil {
			break
		}
		b = rest
		k, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			return nil, err
		}
		ec, ok := k.(*ecdsa.PublicKey)
		if !ok {
			return nil, errors.New("not an ECDSA key")
		}
		keys = append(keys, ec)
	}
	if len(keys) == 0 {
		return nil, errors.New("no release key")
	}
	return keys, nil
}

// VerifyFile checks a file against the bundle `cosign sign-blob` wrote for it.
// The bundle also names a key and a digest; neither is relied on: the keys are
// the caller's and the digest is the file's own.
func VerifyFile(keys []*ecdsa.PublicKey, file, bundle []byte) error {
	var b struct {
		MessageSignature struct {
			Signature string `json:"signature"`
		} `json:"messageSignature"`
	}
	if json.Unmarshal(bundle, &b) != nil || b.MessageSignature.Signature == "" {
		return ErrNoSignature
	}
	sig, err := base64.StdEncoding.DecodeString(b.MessageSignature.Signature)
	if err != nil {
		return ErrNoSignature
	}
	sum := sha256.Sum256(file)
	for _, k := range keys {
		if ecdsa.VerifyASN1(k, sum[:], sig) {
			return nil
		}
	}
	return ErrWrongKey
}
