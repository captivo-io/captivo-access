package main

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/hashicorp/yamux"
	"github.com/kurtserdar/captivo-access/tunnel"
)

// connectorOf plays a connected connector of tenant: it answers every LDAP
// dial with "directory unreachable" and counts the streams it was asked for,
// so a test can tell whether a request (and its bind password) reached it.
func connectorOf(t *testing.T, tenant string) (*Session, *int32, func()) {
	t.Helper()
	a, b := net.Pipe()
	srv, _ := yamux.Server(a, tunnel.SessionConfig())
	cli, _ := yamux.Client(b, tunnel.SessionConfig())
	var dials int32
	go func() {
		for {
			st, err := cli.Accept()
			if err != nil {
				return
			}
			atomic.AddInt32(&dials, 1)
			_, _ = tunnel.ReadFrame(st)
			out, _ := json.Marshal(tunnel.LdapDialResponse{Error: "directory unreachable"})
			_ = tunnel.WriteFrame(st, out)
			st.Close()
		}
	}()
	s := &Session{mux: srv}
	s.SetTenant(tenant)
	return s, &dials, func() { srv.Close(); cli.Close() }
}

func ldapCall(t *testing.T, mux *http.ServeMux, path string, body map[string]any) map[string]any {
	t.Helper()
	b, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(b))
	req.Header.Set("x-dataplane-secret", "s3cret")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("%s: status %d", path, rec.Code)
	}
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return out
}

func TestLdapEndpointsRefuseAConnectorOfAnotherTenant(t *testing.T) {
	reg := NewRegistry()
	mine, myDials, done1 := connectorOf(t, "tenant-a")
	defer done1()
	theirs, theirDials, done2 := connectorOf(t, "tenant-b")
	defer done2()
	reg.Set("c-mine", mine)
	reg.Set("c-theirs", theirs)
	mux := http.NewServeMux()
	registerLdapRoutes(mux, reg, "s3cret")

	cfg := map[string]any{"host": "dc.acme.local", "port": 636, "security": "LDAPS", "baseDN": "DC=acme,DC=local", "bindDN": "svc@acme.local", "bindPassword": "hunter2"}
	with := func(extra map[string]any) map[string]any { return merge(cfg, extra) }

	for _, path := range []string{"/ldap-test", "/ldap-resolve", "/ldap-groups"} {
		extra := map[string]any{"email": "jdoe@acme.local", "query": "admins"}
		// Another tenant's connector: refused before anything is sent to it.
		r := ldapCall(t, mux, path, with(merge(extra, map[string]any{"connectorId": "c-theirs", "tenantId": "tenant-a"})))
		if r["error"] != errLdapTenantOther {
			t.Fatalf("%s: another tenant's connector answered %v", path, r)
		}
		// No tenant named: refused too.
		r = ldapCall(t, mux, path, with(merge(extra, map[string]any{"connectorId": "c-mine"})))
		if r["error"] != errLdapTenantMissing {
			t.Fatalf("%s: a request without a tenant answered %v", path, r)
		}
		// The tenant's own connector is used (and here cannot reach the DC).
		r = ldapCall(t, mux, path, with(merge(extra, map[string]any{"connectorId": "c-mine", "tenantId": "tenant-a"})))
		if e, _ := r["error"].(string); !strings.Contains(e, "directory unreachable") {
			t.Fatalf("%s: own connector answered %v", path, r)
		}
		// Offline: passes the check and fails as offline, which the manager fails over on.
		r = ldapCall(t, mux, path, with(merge(extra, map[string]any{"connectorId": "c-gone", "tenantId": "tenant-a"})))
		if e, _ := r["error"].(string); e != "connector offline" {
			t.Fatalf("%s: an offline connector answered %v", path, r)
		}
	}
	if n := atomic.LoadInt32(theirDials); n != 0 {
		t.Fatalf("the other tenant's connector was dialled %d times", n)
	}
	if n := atomic.LoadInt32(myDials); n != 3 {
		t.Fatalf("own connector dialled %d times, want 3", n)
	}
}

func TestLdapTenantUnknownIsRefused(t *testing.T) {
	if got := ldapTenantRefusal(&Session{}, "tenant-a"); got != errLdapTenantUnknown {
		t.Fatalf("got %q", got)
	}
	s := &Session{}
	s.SetTenant("tenant-a")
	if got := ldapTenantRefusal(s, "tenant-a"); got != "" {
		t.Fatalf("got %q", got)
	}
}

func TestUserFilterFollowsTheAttribute(t *testing.T) {
	cases := map[string]string{
		"":            "(&(objectClass=user)(mail=a\\2a@x.local))",
		"mail":        "(&(objectClass=user)(mail=a\\2a@x.local))",
		"upn":         "(&(objectClass=user)(userPrincipalName=a\\2a@x.local))",
		"mail_or_upn": "(&(objectClass=user)(|(mail=a\\2a@x.local)(userPrincipalName=a\\2a@x.local)))",
	}
	for attr, want := range cases {
		if got := userFilter("a*@x.local", attr); got != want {
			t.Fatalf("%q: got %s", attr, got)
		}
	}
}

func merge(a, b map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] = v
	}
	return out
}
