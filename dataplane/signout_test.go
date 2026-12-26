package main

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func farFuture() time.Time { return time.Now().Add(time.Hour) }

// A sign-out names the sign-in by its token hash: the browser remote desktops,
// isolated browsers and web app sockets opened with it end at once, and
// another sign-in of the same person is left alone.
func TestRevokeEndsTheSignInsBrowserSessionsAtOnce(t *testing.T) {
	hub := NewSessionHub()
	mine := liveWith(hub, "b1", "site-rdp", "u1", "tok-a")
	otherSignIn := liveWith(hub, "b2", "site-rdp", "u1", "tok-b")
	otherUser := liveWith(hub, "b3", "site-rdp", "u2", "tok-c")
	wsMine, wsOther := false, false
	f1 := watchWebSocket(&watchedWS{userID: "u1", siteID: "site-web", auth: signIn{Kind: signInSession, Token: "tok-a"}, close: func() { wsMine = true }})
	defer f1()
	f2 := watchWebSocket(&watchedWS{userID: "u1", siteID: "site-web", auth: signIn{Kind: signInSession, Token: "tok-b"}, close: func() { wsOther = true }})
	defer f2()
	audit := NewAuditQueue(16)

	h := serveTicketRevoke(newTicketStore(), hub, audit, "s")
	body := `{"signInIds":["sess-a"],"tokenHashes":["` + strings.ToUpper(tokenHash("tok-a")) + `"],"reason":"signed_out"}`
	r := httptest.NewRequest("POST", "/tickets/revoke", strings.NewReader(body))
	r.Header.Set("x-dataplane-secret", "s")
	w := httptest.NewRecorder()
	h(w, r)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"sessions":2`) {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if !*mine || !wsMine {
		t.Fatalf("the signed-out sign-in's sessions stayed: rdp=%v ws=%v", *mine, wsMine)
	}
	if *otherSignIn || wsOther || *otherUser {
		t.Fatal("a revocation ended sessions of another sign-in")
	}
	if hub.EndedReason("u1", "site-rdp") != "signed_out" {
		t.Fatalf("ended reason %q", hub.EndedReason("u1", "site-rdp"))
	}
	if !hasReason(audit.drain(10), "DENY", "session_end_policy signed_out") {
		t.Fatal("the end is not audited as a policy end")
	}
}

func TestRevokeByUserEndsEveryBrowserSessionOfTheUser(t *testing.T) {
	hub := NewSessionHub()
	a := liveWith(hub, "b1", "site-rdp", "u1", "tok-a")
	b := liveWith(hub, "b2", "site-vnc", "u1", "tok-b")
	c := liveWith(hub, "b3", "site-rdp", "u2", "tok-c")
	if n := endBrowserSessions(hub, nil, ticketSelector{UserIDs: []string{"u1"}}, ticketUserDisabled); n != 2 {
		t.Fatalf("ended %d", n)
	}
	if !*a || !*b || *c {
		t.Fatalf("a=%v b=%v c=%v", *a, *b, *c)
	}
}

// A workspace-wide revocation does not know these sessions' workspace; the
// recheck ends them. Nothing else is named, nothing ends.
func TestRevokeByWorkspaceLeavesBrowserSessionsToTheRecheck(t *testing.T) {
	hub := NewSessionHub()
	a := liveWith(hub, "b1", "site-rdp", "u1", "tok-a")
	if n := endBrowserSessions(hub, nil, ticketSelector{TenantID: "t1"}, ticketSessionEnded); n != 0 || *a {
		t.Fatal("a workspace revocation ended a browser session")
	}
	if n := endBrowserSessions(hub, nil, ticketSelector{}, ticketSignedOut); n != 0 || *a {
		t.Fatal("an empty selector ended a browser session")
	}
}

func TestTicketsAreNamedByTheirSignInsTokenHash(t *testing.T) {
	store := newTicketStore()
	store.Add(issuedTicket{Code: "c1", UserID: "u1", SignIn: signIn{Kind: signInSession, Token: "tok-a", ID: "sess-a"}, Exp: farFuture()})
	store.Add(issuedTicket{Code: "c2", UserID: "u1", SignIn: signIn{Kind: signInAgent, Token: "tok-a", ID: "agent-1"}, Exp: farFuture()})
	if n := store.Revoke(ticketSelector{TokenHashes: []string{tokenHash("tok-a")}}, ticketSignedOut, time.Now()); n != 1 {
		t.Fatalf("revoked %d", n)
	}
}

// During the move to per-workspace cookie domains a browser sends two
// ca_session cookies; the first that is a live sign-in is used, whichever
// order they come in.
func TestSessionCookieTriesEveryValue(t *testing.T) {
	f := &fakeSignIns{}
	f.signOut("tok-old")
	for _, hdr := range []string{"ca_session=tok-old; ca_session=tok-u1", "ca_session=tok-u1; ca_session=tok-old"} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("Cookie", hdr)
		tok, uid, _, err := resolveSessionCookie(f, r)
		if err != nil || uid != "u1" || tok != "tok-u1" {
			t.Fatalf("%s: tok=%q uid=%q err=%v", hdr, tok, uid, err)
		}
	}
	r := httptest.NewRequest("GET", "/", nil)
	if _, uid, _, err := resolveSessionCookie(f, r); uid != "" || err != nil {
		t.Fatal("no cookie resolved to someone")
	}
	f.setOutage(true)
	r.Header.Set("Cookie", "ca_session=tok-u1")
	if _, uid, _, err := resolveSessionCookie(f, r); uid != "" || err == nil {
		t.Fatal("an outage must be reported, not read as signed out")
	}
}
