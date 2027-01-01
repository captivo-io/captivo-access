package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type fakeAccess struct {
	users  map[string]string // token -> userID
	deny   map[string]string // siteID -> reason
	ends   map[string]accessEnd
	outage bool
	asked  int
}

func (f *fakeAccess) ResolveSession(token string) (string, string, error) {
	if f.outage {
		return "", "", errors.New("unreachable")
	}
	return f.users[token], "", nil
}

func (f *fakeAccess) ResolveAgentNative(token, siteID string) (string, error) {
	if f.outage {
		return "", errors.New("unreachable")
	}
	return f.users[token], nil
}

func (f *fakeAccess) CheckAccessEnd(userID, siteID, clientIP string) (bool, string, accessEnd, error) {
	f.asked++
	if f.outage {
		return false, "", accessEnd{}, errors.New("unreachable")
	}
	if r, ok := f.deny[siteID]; ok {
		return false, r, accessEnd{}, nil
	}
	return true, "allow", f.ends[siteID], nil
}

func liveWith(h *SessionHub, id, site, user, token string) *bool {
	closed := false
	h.Register(id, site, user, "rdp", "h", time.Now(), "c", "conn", "g").SetAuth(token, "203.0.113.5")
	h.SetCloser(id, func() { closed = true })
	return &closed
}

func TestRecheckEndsSessionsWhoseAccessNoLongerHolds(t *testing.T) {
	h := NewSessionHub()
	ok := liveWith(h, "s1", "site-ok", "u1", "t1")
	expired := liveWith(h, "s2", "site-exp", "u1", "t1")
	signedOut := liveWith(h, "s3", "site-ok", "u2", "t2")
	f := &fakeAccess{users: map[string]string{"t1": "u1"}, deny: map[string]string{"site-exp": "expired"}}

	recheckOnce(f, h, nil, newOutageGuard(time.Hour))

	if *ok {
		t.Fatal("a session whose access holds must stay")
	}
	if !*expired || h.EndedReason("u1", "site-exp") != "expired" {
		t.Fatalf("expired grant: closed=%v reason=%q", *expired, h.EndedReason("u1", "site-exp"))
	}
	if !*signedOut || h.EndedReason("u2", "site-ok") != "signed_out" {
		t.Fatalf("signed out: closed=%v reason=%q", *signedOut, h.EndedReason("u2", "site-ok"))
	}
	// Back in a session there: the old reason is forgotten.
	h.clearEnded("u1", "site-exp")
	if h.EndedReason("u1", "site-exp") != "" {
		t.Fatal("cleared")
	}
}

func TestRecheckEndsNothingWhenTheControlPlaneIsUnreachable(t *testing.T) {
	h := NewSessionHub()
	closed := liveWith(h, "s1", "site-exp", "u1", "t1")
	recheckOnce(&fakeAccess{outage: true, deny: map[string]string{"site-exp": "expired"}}, h, nil, newOutageGuard(time.Hour))
	if *closed {
		t.Fatal("an outage must not cut sessions")
	}
}

func TestRecheckClosesAWebAppsWebSocket(t *testing.T) {
	closedA, closedB := false, false
	forgetA := watchWebSocket(&watchedWS{userID: "u1", siteID: "site-ok", auth: signIn{Kind: signInSession, Token: "t1"}, close: func() { closedA = true }})
	defer forgetA()
	forgetB := watchWebSocket(&watchedWS{userID: "u1", siteID: "site-off", auth: signIn{Kind: signInSession, Token: "t1"}, close: func() { closedB = true }})
	defer forgetB()
	recheckWebSockets(&fakeAccess{users: map[string]string{"t1": "u1"}, deny: map[string]string{"site-off": "off_schedule"}}, nil, newOutageGuard(time.Hour))
	if closedA || !closedB {
		t.Fatalf("ok=%v off=%v", closedA, closedB)
	}
}

func (f *fakeAccess) ViewAuthz(userID, siteID string) (bool, error) {
	if f.outage {
		return false, errors.New("unreachable")
	}
	_, no := f.deny["view:"+userID]
	return !no, nil
}

func TestRecheckEndsTheViewOfSomeoneWhoMayNoLongerWatch(t *testing.T) {
	h := NewSessionHub()
	liveWith(h, "s1", "site1", "vendor", "t0")
	ls := h.Get("s1")
	open := func(w watcher) func() bool {
		ctx, _ := ls.watch(context.Background(), w)
		return func() bool { return ctx.Err() == nil }
	}
	good, demoted := open(watcher{id: "a1", token: "t1"}), open(watcher{id: "a2", token: "t2"})
	signedOut, guest := open(watcher{id: "a3", token: "t3"}), open(watcher{id: "guest:i", guest: true, until: time.Now().Add(time.Hour)})
	if err := ls.setControl("a2"); err != nil {
		t.Fatal(err)
	}
	f := &fakeAccess{users: map[string]string{"t1": "a1", "t2": "a2"}, deny: map[string]string{"view:a2": "role"}}

	f.outage = true
	recheckViews(f, h)
	if !good() || !demoted() || !signedOut() || !guest() {
		t.Fatal("an outage must not end a view")
	}
	f.outage = false
	recheckViews(f, h)
	if !good() || demoted() || signedOut() || !guest() {
		t.Fatalf("good=%v demoted=%v signedOut=%v guest=%v", good(), demoted(), signedOut(), guest())
	}
	if ls.viewerInputAllowed("a2") {
		t.Fatal("control stayed with someone who may no longer watch")
	}
	h.endViews(ticketSelector{SiteIDs: []string{"other"}, UserIDs: []string{"a1"}})
	if good() {
		t.Fatal("a disabled user went on watching")
	}
}

func TestADeletedResourceEndsItsSessions(t *testing.T) {
	h := NewSessionHub()
	gone, other := liveWith(h, "s1", "gone", "u1", "t1"), liveWith(h, "s2", "other", "u1", "t1")
	native := false
	h.RegisterNative("s3", "database", "gone", "u2", "h", time.Now(), "c", "").SetSignIn("tn", "")
	h.SetCloser("s3", func() { native = true })
	sel := ticketSelector{SiteIDs: []string{"gone"}}
	if n := endBrowserSessions(h, nil, sel, resourceRemoved) + endNativeSessions(h, nil, sel, resourceRemoved); n != 2 || !*gone || !native || *other {
		t.Fatalf("ended %d: gone=%v native=%v other=%v", n, *gone, native, *other)
	}
	if sel.empty() || !isRevokeReason(resourceRemoved) || !sel.matches(issuedTicket{SiteID: "gone"}) || sel.matches(issuedTicket{SiteID: "other"}) {
		t.Fatal("a ticket for a deleted resource")
	}

	// Without that message the minute recheck finds it: the manager knows no such resource.
	answer, code := `{"error":"unknown_tenant"}`, http.StatusNotFound
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(code)
		_, _ = w.Write([]byte(answer))
	}))
	defer srv.Close()
	c := &ControlClient{BaseURL: srv.URL, HTTP: srv.Client()}
	if allow, why, err := c.CheckAccess("u", "gone", ""); allow || why != resourceRemoved || err != nil {
		t.Fatalf("deleted: %v %q %v", allow, why, err)
	}
	for _, other := range []struct {
		answer string
		code   int
	}{{"not found", 404}, {`{"error":"unknown_tenant"}`, 502}, {"", 500}} {
		answer, code = other.answer, other.code
		if _, _, err := c.CheckAccess("u", "s", ""); err == nil {
			t.Fatalf("%v is no answer about the resource", other)
		}
	}
}
