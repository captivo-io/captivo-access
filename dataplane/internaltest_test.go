package main

import (
	"errors"
	"net/url"
	"testing"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// Findings of the internal security test of 2026-12-26, data plane part.

func TestAuditBatchSurvivesAnOutage(t *testing.T) {
	q := NewAuditQueue(10)
	for _, p := range []string{"/a", "/b", "/c"} {
		q.Enqueue(AuditEvent{Path: p})
	}
	flushAudit(q, func([]AuditEvent) ([]int, error) { return nil, errors.New("down") }, 2)
	q.Enqueue(AuditEvent{Path: "/d"})
	got := q.drain(10)
	if len(got) != 4 || got[0].Path != "/a" || got[3].Path != "/d" {
		t.Fatalf("events lost or reordered: %+v", got)
	}
}

func TestAuditRefusedEventIsOnItsOwn(t *testing.T) {
	q := NewAuditQueue(10)
	q.Enqueue(AuditEvent{Path: "/bad"})
	q.Enqueue(AuditEvent{Path: "/good"})
	stored := 0
	send := func(evs []AuditEvent) (out []int, err error) {
		for i, e := range evs {
			if e.Path == "/bad" {
				out = append(out, i)
			} else {
				stored++
			}
		}
		return out, nil
	}
	for range auditMaxTries + 5 {
		flushAudit(q, send, 200)
	}
	if stored != 1 || len(q.drain(10)) != 0 || q.Dropped() != 1 {
		t.Fatalf("stored=%d dropped=%d", stored, q.Dropped())
	}
}

func TestAuditRequeueKeepsTheNewest(t *testing.T) {
	q := NewAuditQueue(3)
	q.Enqueue(AuditEvent{Path: "/3"})
	q.Enqueue(AuditEvent{Path: "/4"})
	q.requeue([]AuditEvent{{Path: "/1"}, {Path: "/2"}})
	got := q.drain(10)
	if len(got) != 3 || got[0].Path != "/2" || got[2].Path != "/4" || q.Dropped() != 1 {
		t.Fatalf("got %+v dropped=%d", got, q.Dropped())
	}
}

// A table column of the NULL type has values of no bytes: rows of thousands of
// them cost columns times rows.
func TestMsRPCTableOfNullColumns(t *testing.T) {
	const cols, rows = 9000, 60000
	b := []byte{byte(cols & 0xff), byte(cols >> 8)}
	for range cols {
		b = append(b, 0, 0, 0, 0, 0, 0, 0x1F, 0)
	}
	b = append(b, 0)
	for range rows {
		b = append(b, 1)
	}
	b = append(b, 0)
	r := &msReader{b: b}
	start := time.Now()
	r.table()
	if r.err == nil {
		t.Fatal("a NULL column was accepted")
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("took %v", d)
	}
	_ = tunnel.FromUCS2
}

func TestKubeNamespaceLimitCoversNodeProxy(t *testing.T) {
	r := kubeRules{Namespaces: []string{"shop"}, PortForward: true}
	for _, p := range []string{"/api/v1/nodes/n1/proxy/pods", "/api/v1/nodes/n1/proxy/containerLogs/kube-system/etcd-0/etcd", "/api/v1/nodes/n1/proxy/exec/kube-system/etcd-0/etcd"} {
		if ok, _ := r.check(parseKubeReq("GET", p, url.Values{})); ok {
			t.Errorf("%s allowed", p)
		}
	}
	for _, p := range []string{"/api/v1/nodes/n1", "/api/v1/namespaces/shop/services/web/proxy/index.html"} {
		if ok, why := r.check(parseKubeReq("GET", p, url.Values{})); !ok {
			t.Errorf("%s refused: %s", p, why)
		}
	}
}

func TestPlainKubePath(t *testing.T) {
	for p, want := range map[string]bool{
		"/api/v1/namespaces/shop/pods": true, "/api/v1/namespaces/shop/pods/": true, "/": true, "/version": true,
		"/api/v1/namespaces/shop/../kube-system/secrets": false, "/api/v1/./pods": false, "/api/v1//pods": false, "/api/v1/namespaces/shop/..": false,
	} {
		if plainKubePath(p) != want {
			t.Errorf("%s: want %v", p, want)
		}
	}
}

func TestRecordingKeyHasOneOwner(t *testing.T) {
	var o recKeyOwners
	body := []byte(`{"recordingKey":"k1"}`)
	if !o.claim("t", "u1", "s1", body) || !o.claim("t", "u1", "s1", body) {
		t.Fatal("the owner was refused")
	}
	if o.claim("t", "u2", "s1", body) || o.claim("t", "u1", "s2", body) {
		t.Fatal("another user or resource could post")
	}
	if !o.claim("t2", "u2", "s1", body) {
		t.Fatal("another workspace's key is another key")
	}
	if o.claim("t", "u1", "s1", []byte(`{}`)) {
		t.Fatal("no key accepted")
	}
}

func TestSignOutEndsDatabaseSessions(t *testing.T) {
	hub := NewSessionHub()
	closed := map[string]bool{}
	add := func(id, user, signInID string) {
		ls := hub.RegisterNative(id, "postgres", "s1", user, "db", time.Now(), "c1", "")
		ls.SetSignIn("t1", signInID)
		hub.SetCloser(id, func() { closed[id] = true })
	}
	add("a", "u1", "sess-1")
	add("b", "u1", "sess-2")
	add("c", "u2", "sess-3")
	if n := endNativeSessions(hub, nil, ticketSelector{SignInIDs: []string{"sess-1"}}, "signed_out"); n != 1 || !closed["a"] || closed["b"] {
		t.Fatalf("n=%d closed=%v", n, closed)
	}
	if n := endNativeSessions(hub, nil, ticketSelector{UserIDs: []string{"u2"}}, "user_disabled"); n != 1 || !closed["c"] {
		t.Fatalf("n=%d closed=%v", n, closed)
	}
}
