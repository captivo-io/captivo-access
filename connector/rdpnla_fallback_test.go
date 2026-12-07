package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"
)

func testRDPCert(t *testing.T) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "ws"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// fakeRDP answers each connection the way a server behaves: it reads the
// X.224 request, picks NLA when offered (else TLS, or refuses when NLA is
// required), completes TLS, and then ends NLA without an answer, as the
// workstation that sent "tls: internal error" did. It records what each
// connection offered and the TLS version agreed.
type fakeRDP struct {
	ln          net.Listener
	requireNLA  bool
	offered     chan uint32
	tlsVersions chan uint16
}

func newFakeRDP(t *testing.T, requireNLA bool) *fakeRDP {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeRDP{ln: ln, requireNLA: requireNLA, offered: make(chan uint32, 8), tlsVersions: make(chan uint16, 8)}
	cert := testRDPCert(t)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(c, cert)
		}
	}()
	t.Cleanup(func() { ln.Close() })
	return f
}

func (f *fakeRDP) serve(c net.Conn, cert tls.Certificate) {
	defer c.Close()
	req, err := readTPKT(c)
	if err != nil || len(req) < 8 {
		return
	}
	protocols := binary.LittleEndian.Uint32(req[len(req)-4:])
	f.offered <- protocols
	neg := []byte{rdpNegRsp, 0, 8, 0}
	selected := uint32(rdpProtoSSL)
	switch {
	case protocols&rdpProtoHybrid != 0:
		selected = rdpProtoHybrid
	case f.requireNLA:
		neg = []byte{rdpNegFailure, 0, 8, 0}
		selected = 5 // HYBRID_REQUIRED_BY_SERVER
	}
	neg = binary.LittleEndian.AppendUint32(neg, selected)
	x := []byte{byte(6 + len(neg)), 0xd0, 0, 0, 0, 0, 0}
	if _, err := c.Write(tpkt(append(x, neg...))); err != nil || neg[0] == rdpNegFailure {
		return
	}
	tc := tls.Server(c, &tls.Config{Certificates: []tls.Certificate{cert}})
	if err := tc.Handshake(); err != nil {
		return
	}
	f.tlsVersions <- tc.ConnectionState().Version
	if selected == rdpProtoHybrid {
		buf := make([]byte, 4096)
		_, _ = tc.Read(buf) // the NTLM negotiate message, then hang up
		return
	}
	// TLS without NLA: hold the connection the way a server waiting for MCS does.
	_ = tc.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 1)
	_, _ = tc.Read(buf)
}

func TestRDPSignInFallsBackWhenNLABreaks(t *testing.T) {
	f := newFakeRDP(t, false)
	in, err := rdpSignIn(f.ln.Addr().String(), "Serdar", "pw")
	if err != nil {
		t.Fatalf("sign-in failed: %v", err)
	}
	defer in.conn.Close()
	if in.selected != rdpProtoSSL {
		t.Fatalf("selected %d, want TLS without NLA", in.selected)
	}
	want := []uint32{rdpProtoSSL | rdpProtoHybrid, rdpProtoSSL | rdpProtoHybrid, rdpProtoSSL}
	for i, w := range want {
		if got := <-f.offered; got != w {
			t.Fatalf("attempt %d offered %d, want %d", i+1, got, w)
		}
	}
	if v := <-f.tlsVersions; v != tls.VersionTLS13 {
		t.Fatalf("first attempt TLS %x, want 1.3", v)
	}
	if v := <-f.tlsVersions; v != tls.VersionTLS12 {
		t.Fatalf("second attempt TLS %x, want 1.2", v)
	}
}

func TestRDPSignInReportsEveryAttemptWhenNLAIsRequired(t *testing.T) {
	f := newFakeRDP(t, true)
	_, err := rdpSignIn(f.ln.Addr().String(), "Serdar", "pw")
	if err == nil {
		t.Fatal("signed in to a server that requires NLA without NLA")
	}
	for _, part := range []string{"NLA: ", "NLA over TLS 1.2: ", "TLS without NLA: ", "code 5"} {
		if !strings.Contains(err.Error(), part) {
			t.Fatalf("error %q lacks %q", err, part)
		}
	}
}

func TestRDPSignInStopsOnAccountAndKeyErrors(t *testing.T) {
	if !isFinalSignIn(nlaError(0xC000006D)) {
		t.Fatal("a wrong password must not be retried another way")
	}
	if isFinalSignIn(errRDPUnreachable) {
		t.Fatal("unreachable is not an account error")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	if _, err := rdpSignIn(addr, "Serdar", "pw"); err != errRDPUnreachable {
		t.Fatalf("got %v, want unreachable after one attempt", err)
	}
}
