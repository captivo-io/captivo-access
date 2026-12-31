package main

import (
	"bufio"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// The connector's vault key. Resource passwords and private keys are sealed in
// the admin's browser to this key's public half; the control plane stores and
// forwards only the sealed form and cannot open it. The private half never
// leaves this host. Losing it (the /data volume) means re-entering those
// secrets -- by design there is no copy anywhere else.
//
// Sealed formats (src/lib/vault/seal.ts writes them; both are opened here):
//
//	"cv1:" + base64(ephemeral X25519 public (32) | nonce (12) | AES-256-GCM ciphertext+tag)
//	key = HKDF-SHA256(X25519(eph, recipient), salt = eph pub | recipient pub,
//	                  info = "captivo-access vault v1")
//
//	"cv2:" + base64(eph X25519 public (32) | ML-KEM-768 ciphertext (1088) | nonce (12) | ciphertext+tag)
//	ss_x = X25519(eph, recipient X25519); (ss_m, ct_m) = ML-KEM-768.Encaps(recipient ML-KEM key)
//	salt = SHA-256("captivo-access vault v2" | 0x00 | eph pub | ct_m | recipient X25519 pub | recipient ML-KEM key)
//	key  = HKDF-SHA256(ikm = ss_m | ss_x, salt, info = "captivo-access vault v2")
//
// cv2 is a hybrid: it opens only with both private keys, so it stays closed
// while either X25519 or ML-KEM-768 (FIPS 203, crypto/mlkem) holds. The
// additional data is the target the secret was entered for, the same in both
// formats, as the Guacamole instruction "target,<hostname>,<port>,<username>;"
// -- and the connector takes those values from the connect instruction
// actually going to guacd. So a secret only ever opens for the host, port and
// user it was entered for. Re-entering it for another target (retarget) and
// showing it for a check-out (reveal) are the console's own requests, which the
// connector carries out (rotate.go). The shared vector is testdata/vault-seal-v2-vector.json.
const (
	vaultSealPrefix   = "cv1:"
	vaultSealPrefixV2 = "cv2:"
	vaultHKDFInfo     = "captivo-access vault v1"
	vaultHKDFInfoV2   = "captivo-access vault v2"
)

var vaultKey *ecdh.PrivateKey // set in main; nil = sealed secrets are refused

// loadOrCreateVaultKey returns the connector's X25519 vault key, generating it
// on first use. Like the recording key, a malformed file is an error rather than
// something to replace: replacing it would silently orphan every sealed secret.
func loadOrCreateVaultKey(path string) (*ecdh.PrivateKey, error) {
	b, err := os.ReadFile(path)
	if err == nil {
		k, kerr := ecdh.X25519().NewPrivateKey(b)
		if kerr != nil {
			return nil, fmt.Errorf("vault key %s is malformed (%v): refusing to replace it (sealed secrets would become unreadable)", path, kerr)
		}
		return k, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, k.Bytes(), 0o600); err != nil {
		return nil, err
	}
	return k, nil
}

func vaultPublicKeyB64(k *ecdh.PrivateKey) string {
	if k == nil {
		return ""
	}
	return base64.StdEncoding.EncodeToString(k.PublicKey().Bytes())
}

// hkdfSHA256 is RFC 5869 for one 32-byte output block (Go 1.23 has no crypto/hkdf).
func hkdfSHA256(secret, salt, info []byte) []byte {
	ext := hmac.New(sha256.New, salt)
	ext.Write(secret)
	prk := ext.Sum(nil)
	exp := hmac.New(sha256.New, prk)
	exp.Write(info)
	exp.Write([]byte{1})
	return exp.Sum(nil)
}

func vaultTargetAAD(host, port, username string) []byte {
	return encodeGuacInstruction([]string{"target", host, port, username})
}

// vaultReconcileAAD binds a reconcile account's secret: a different first
// element than vaultTargetAAD, so the gateway (which opens only "target")
// can never sign a session in with it.
func vaultReconcileAAD(host, port, username string) []byte {
	return encodeGuacInstruction([]string{"reconcile", host, port, username})
}

// openSealed opens a sealed secret (cv1 or cv2) addressed to k for the given
// target. A cv2 seal needs k's ML-KEM key as well (vaultkem.go).
func openSealed(k *ecdh.PrivateKey, sealed string, aad []byte) (string, error) {
	if k == nil {
		return "", errors.New("no vault key")
	}
	if strings.HasPrefix(sealed, vaultSealPrefixV2) {
		return openSealedV2(k, sealed, aad)
	}
	if !strings.HasPrefix(sealed, vaultSealPrefix) {
		return "", errors.New("not a sealed secret")
	}
	raw, err := base64.StdEncoding.DecodeString(sealed[len(vaultSealPrefix):])
	if err != nil || len(raw) < 32+12+16 {
		return "", errors.New("malformed sealed secret")
	}
	ephPub, nonce, ct := raw[:32], raw[32:44], raw[44:]
	eph, err := ecdh.X25519().NewPublicKey(ephPub)
	if err != nil {
		return "", err
	}
	shared, err := k.ECDH(eph)
	if err != nil {
		return "", err
	}
	salt := append(append([]byte{}, ephPub...), k.PublicKey().Bytes()...)
	block, err := aes.NewCipher(hkdfSHA256(shared, salt, []byte(vaultHKDFInfo)))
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

// Guacamole instruction elements are "<length>.<value>" with the length in
// Unicode code points, separated by ',' and ended by ';'.
const maxGuacElement = 1 << 20

func readGuacInstruction(r *bufio.Reader) ([]string, error) {
	var elems []string
	for {
		var num strings.Builder
		for {
			c, err := r.ReadByte()
			if err != nil {
				return nil, err
			}
			if c == '.' {
				break
			}
			if c < '0' || c > '9' || num.Len() > 7 {
				return nil, errors.New("bad guacamole length")
			}
			num.WriteByte(c)
		}
		n, err := strconv.Atoi(num.String())
		if err != nil || n > maxGuacElement {
			return nil, errors.New("bad guacamole length")
		}
		var v strings.Builder
		for i := 0; i < n; i++ {
			ch, _, err := r.ReadRune()
			if err != nil {
				return nil, err
			}
			v.WriteRune(ch)
		}
		elems = append(elems, v.String())
		end, err := r.ReadByte()
		if err != nil {
			return nil, err
		}
		if end == ';' {
			return elems, nil
		}
		if end != ',' {
			return nil, errors.New("bad guacamole separator")
		}
	}
}

func encodeGuacInstruction(elems []string) []byte {
	var b strings.Builder
	for i, e := range elems {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.Itoa(utf8.RuneCountInString(e)))
		b.WriteByte('.')
		b.WriteString(e)
	}
	b.WriteByte(';')
	return []byte(b.String())
}

// sealedRelay carries one guacd handshake whose secret is sealed. guacd's
// first instruction ("args") names the connect values in order; the connect
// instruction from the data-plane is checked against it: the secret opens only
// for the hostname, port and username in that instruction, and replaces the
// placeholder only in the password / private-key value.
type sealedRelay struct {
	key         *ecdh.PrivateKey
	sealed      string
	placeholder string // sealed == "": nothing to open, only the targets are checked
	allow       *TargetMatcher
	protocol    string // what "select" asked for
	args        chan []string
	// back is the data plane's side: a vault that did not answer is reported
	// there as a Guacamole error instead of a silent close.
	back io.Writer
}

// guacCredentialUnavailable is the Guacamole status a failed vault fetch is
// reported with; the browser maps it (src/lib/gateway/connect-error.ts).
const guacCredentialUnavailable = 0x0F01

func newSealedRelay(key *ecdh.PrivateKey, sealed, placeholder string) *sealedRelay {
	return &sealedRelay{key: key, sealed: sealed, placeholder: placeholder, args: make(chan []string, 1)}
}

// fromGuacd relays guacd -> data-plane, noting the args list on the way.
func (s *sealedRelay) fromGuacd(dst io.Writer, src io.Reader) error {
	br := bufio.NewReader(src)
	elems, err := readGuacInstruction(br)
	if err != nil {
		close(s.args)
		return err
	}
	if len(elems) > 0 && elems[0] == "args" {
		s.args <- elems[1:]
	}
	close(s.args)
	if _, err := dst.Write(encodeGuacInstruction(elems)); err != nil {
		return err
	}
	_, err = io.Copy(dst, br)
	return err
}

// toGuacd relays data-plane -> guacd, opening the secret into "connect".
func (s *sealedRelay) toGuacd(dst io.Writer, src io.Reader) error {
	br := bufio.NewReader(src)
	for {
		elems, err := readGuacInstruction(br)
		if err != nil {
			return err
		}
		if len(elems) > 1 && elems[0] == "select" {
			s.protocol = elems[1]
		}
		if len(elems) > 0 && elems[0] == "connect" {
			out, err := s.fillConnect(elems)
			if err != nil {
				var refused *targetRefusedError
				if s.back != nil && errors.As(err, &refused) {
					_, _ = s.back.Write(encodeGuacInstruction([]string{"error", refused.Error(), strconv.Itoa(guacForbidden)}))
				}
				var v *vaultFetchError
				if s.back != nil && errors.As(err, &v) {
					_, _ = s.back.Write(encodeGuacInstruction([]string{"error", v.Error(), strconv.Itoa(guacCredentialUnavailable)}))
				}
				return err // nothing reaches guacd; the handshake fails closed
			}
			if _, err := dst.Write(encodeGuacInstruction(out)); err != nil {
				return err
			}
			break
		}
		if _, err := dst.Write(encodeGuacInstruction(elems)); err != nil {
			return err
		}
	}
	_, err := io.Copy(dst, br) // includes whatever the reader already buffered
	return err
}

func (s *sealedRelay) fillConnect(elems []string) ([]string, error) {
	var names []string
	select {
	case names = <-s.args:
	case <-time.After(30 * time.Second):
	}
	vals := elems[1:]
	if names == nil || len(names) != len(vals) {
		return nil, errors.New("vault: connect does not match guacd's args")
	}
	byName := map[string]int{}
	for i, n := range names {
		byName[n] = i
	}
	get := func(n string) string {
		if i, ok := byName[n]; ok {
			return vals[i]
		}
		return ""
	}
	if t := refusedGuacTarget(s.allow, s.protocol, get); t != "" {
		return nil, &targetRefusedError{target: t}
	}
	if s.sealed == "" {
		return elems, nil
	}
	logInfo("vault: opened the saved password for %s@%s", get("username"), net.JoinHostPort(get("hostname"), get("port")))
	secret, err := openSecret(s.key, s.sealed, vaultTargetAAD(get("hostname"), get("port"), get("username")))
	if err != nil {
		return nil, err
	}
	out := append([]string{}, elems...)
	placed := false
	for _, n := range []string{"password", "private-key"} {
		if i, ok := byName[n]; ok && vals[i] == s.placeholder {
			out[1+i] = secret
			placed = true
		}
	}
	if !placed {
		return nil, errors.New("vault: no placeholder in password or private-key")
	}
	return out, nil
}

// guacForbidden is the Guacamole status for something the client may not do.
const guacForbidden = 0x0303

// targetRefusedError: the session names a machine this connector may not reach.
type targetRefusedError struct{ target string }

func (e *targetRefusedError) Error() string { return "target not allowed" }

var guacDefaultPort = map[string]string{"rdp": "3389", "ssh": "22", "vnc": "5900", "telnet": "23", "kubernetes": "8080"}

// refusedGuacTarget returns the first machine the session's settings name that
// is outside the connector's limits, or "". guacd makes these connections, so
// they are checked here, where the settings pass: the target itself, a remote
// desktop gateway, the file-transfer (SFTP) host and a VNC repeater's far end.
// Joining a session that is already running names none.
func refusedGuacTarget(allow *TargetMatcher, protocol string, get func(string) string) string {
	or := func(v, d string) string {
		if v == "" {
			return d
		}
		return v
	}
	host := get("hostname")
	sftpHost := get("sftp-hostname")
	if sftpHost == "" && get("enable-sftp") == "true" && protocol != "ssh" {
		sftpHost = host
	}
	for _, t := range [][2]string{
		{host, or(get("port"), or(guacDefaultPort[protocol], "0"))},
		{get("gateway-hostname"), or(get("gateway-port"), "443")},
		{sftpHost, or(get("sftp-port"), "22")},
		{get("dest-host"), or(get("dest-port"), "5900")},
	} {
		if t[0] == "" {
			continue
		}
		dest := net.JoinHostPort(strings.Trim(t[0], "[]"), t[1])
		if !egressAllowed(allow, dest) || resolvesBlocked(t[0]) {
			return dest
		}
	}
	return ""
}

// resolvesBlocked: guacd resolves the name itself, so it is looked at here first.
func resolvesBlocked(host string) bool {
	if net.ParseIP(strings.Trim(host, "[]")) != nil {
		return false // isBlockedTarget has seen it
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ips, err := systemResolve(ctx, host)
	if err != nil {
		return false
	}
	for _, ip := range ips {
		if blockedIP(ip) {
			return true
		}
	}
	return false
}

// lockedWriter serialises writes from two goroutines onto one stream.
type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}
