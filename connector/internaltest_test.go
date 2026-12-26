package main

import (
	"bytes"
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// The findings of the internal security test (2.111.0), each as it was tried.

func TestRecordingKeyNeverNamesTheDirectoryAbove(t *testing.T) {
	s := newRecStore(t.TempDir(), bytes.Repeat([]byte{1}, 32))
	if _, err := s.Append("t1", "keep", "rrweb", 0, []byte("x")); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{".", "..", "./", ".erased", "", "a/../..", "a..b"} {
		if _, err := s.Append("t1", key, "rrweb", 0, []byte("x")); err == nil {
			t.Errorf("key %q was stored", key)
		}
		if err := s.Delete("t1", key); err == nil {
			t.Errorf("key %q was erased", key)
		}
		if err := s.Delete(key, "keep"); err == nil {
			t.Errorf("tenant %q was accepted", key)
		}
	}
	if _, err := os.Stat(filepath.Join(s.root, "t1", "keep")); err != nil {
		t.Fatal("the other recording is gone")
	}
}

func TestLinkLocalIsRefusedHoweverItIsWritten(t *testing.T) {
	for _, a := range []string{"169.254.169.254:80", "[::ffff:169.254.169.254]:80", "::ffff:a9fe:a9fe", "[fe80::1%eth0]:22", "fe80::1", "[fe80::1]"} {
		if !isBlockedTarget(a) {
			t.Errorf("%s passes", a)
		}
	}
	for _, a := range []string{"10.0.0.5:22", "127.0.0.1:80", "[fd00::1]:443", "db.corp:5432"} {
		if isBlockedTarget(a) {
			t.Errorf("%s is refused", a)
		}
	}
	// A name is judged by the address it leads to, when that is dialled.
	if err := dialControl("tcp4", "169.254.169.254:80", nil); err == nil {
		t.Error("dialled")
	}
	if _, err := dialTarget("169.254.169.254:80", time.Second); err == nil || !strings.Contains(err.Error(), "not allowed") {
		t.Errorf("err = %v", err)
	}
}

func TestReportOnlyDoesNotOpenTheConnectorsOwnLimits(t *testing.T) {
	allow, _ := ParseAllowedTargets("10.0.0.5")
	resolve := func(context.Context, string) ([]net.IP, error) { return []net.IP{net.ParseIP("10.0.0.9")}, nil }
	for _, mode := range []string{"strict", "internet", "open"} {
		r := &egressRule{mode: mode, reportOnly: true, events: map[string]*tunnel.EgressEvent{}}
		if addr, reason := decide(context.Background(), r, allow, resolve, "db.corp", "443"); addr != "" || reason == "" {
			t.Errorf("%s: dialled %q", mode, addr)
		}
		for _, e := range r.events {
			if !e.Blocked {
				t.Errorf("%s: reported as only seen", mode)
			}
		}
	}
	open, _ := ParseAllowedTargets("")
	r := &egressRule{mode: "strict", reportOnly: true, events: map[string]*tunnel.EgressEvent{}}
	if addr, _ := decide(context.Background(), r, open, resolve, "db.corp", "443"); addr == "" {
		t.Error("report-only must still let a trial through where the connector has no limit")
	}
}

func TestSessionSettingsStayInsideTheConnectorsLimits(t *testing.T) {
	allow, _ := ParseAllowedTargets("10.0.0.5:3389,gw.corp:443,10.0.0.6")
	relay := func(names, vals []string) (string, error) {
		sr := newSealedRelay(nil, "", "")
		sr.allow = allow
		var back, out bytes.Buffer
		sr.back = &back
		_ = sr.fromGuacd(&bytes.Buffer{}, bytes.NewReader(encodeGuacInstruction(append([]string{"args"}, names...))))
		in := append(encodeGuacInstruction([]string{"select", "rdp"}), encodeGuacInstruction(append([]string{"connect"}, vals...))...)
		err := sr.toGuacd(&out, bytes.NewReader(in))
		if err != nil && (strings.Contains(out.String(), "7.connect") || !strings.Contains(back.String(), "5.error")) {
			t.Errorf("guacd got %q, the session was told %q", out.String(), back.String())
		}
		return out.String(), err
	}
	names := []string{"hostname", "port", "gateway-hostname", "sftp-hostname", "sftp-port", "enable-sftp"}
	for _, ok := range [][]string{
		{"10.0.0.5", "", "", "", "", ""},
		{"10.0.0.5", "3389", "gw.corp", "", "", ""},
		{"10.0.0.6", "3390", "", "", "2222", "true"},
		{"", "", "", "", "", ""}, // joining a running session names no machine
	} {
		if got, err := relay(names, ok); err != nil || !strings.Contains(got, "7.connect") {
			t.Errorf("%v refused: %v", ok, err)
		}
	}
	for _, bad := range [][]string{
		{"10.0.0.9", "3389", "", "", "", ""},
		{"10.0.0.5", "22", "", "", "", ""},
		{"10.0.0.5", "3389", "10.0.0.9", "", "", ""},
		{"10.0.0.5", "3389", "", "10.0.0.9", "", ""},
		{"10.0.0.5", "3389", "", "", "", "true"}, // file transfer goes to :22 of the same machine
		{"::ffff:169.254.169.254", "3389", "", "", "", ""},
	} {
		if _, err := relay(names, bad); err == nil {
			t.Errorf("%v was let through", bad)
		}
	}
}
