package main

import (
	"errors"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// fakeSignIns is the manager's answer about sign-ins: a console token
// "tok-<user>" or an agent token "agent-<user>" is that user's until signOut.
type fakeSignIns struct {
	mu     sync.Mutex
	gone   map[string]bool
	outage bool
	calls  int
}

func (f *fakeSignIns) resolve(token, prefix string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.outage {
		return "", errors.New("unreachable")
	}
	if f.gone[token] || !strings.HasPrefix(token, prefix) {
		return "", nil
	}
	return strings.TrimPrefix(token, prefix), nil
}

func (f *fakeSignIns) ResolveSession(token string) (string, string, error) {
	u, err := f.resolve(token, "tok-")
	return u, "", err
}

func (f *fakeSignIns) ResolveAgentNative(token, _ string) (string, error) {
	return f.resolve(token, "agent-")
}

func (f *fakeSignIns) signOut(token string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.gone == nil {
		f.gone = map[string]bool{}
	}
	f.gone[token] = true
}

func (f *fakeSignIns) setOutage(v bool) {
	f.mu.Lock()
	f.outage = v
	f.mu.Unlock()
}

// jumpBanner connects with a ticket and returns what the jump host printed and
// whether it let the client in.
func jumpBanner(t *testing.T, addr, code string) (banner string, in bool) {
	t.Helper()
	c, err := ssh.Dial("tcp", addr, &ssh.ClientConfig{
		User: code, HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 5 * time.Second,
		BannerCallback: func(m string) error { banner = m; return nil },
	})
	if err == nil {
		c.Close()
		return banner, true
	}
	return banner, false
}

func hasReason(evs []AuditEvent, decision, reason string) bool {
	for _, e := range evs {
		if e.Decision == decision && e.Reason == reason {
			return true
		}
	}
	return false
}

func TestSSHTicketWorksSeveralTimesWhileItsSignInHolds(t *testing.T) {
	ctrl := &fakeSSHCtrl{allow: true}
	addr, tickets, _, _, _ := jumpRig(t, ctrl)
	addTicket(tickets, "k7f3q9wz2m4x")
	// VS Code and scp open several connections with one command.
	for i := 0; i < 3; i++ {
		c, err := dialJump(addr, "k7f3q9wz2m4x")
		if err != nil {
			t.Fatalf("connection %d: %v", i, err)
		}
		conn, err := c.Dial("tcp", "10.0.0.5:22")
		if err != nil {
			t.Fatalf("jump %d: %v", i, err)
		}
		conn.Close()
		c.Close()
	}
}

func TestSSHTicketIsRefusedAfterSignOut(t *testing.T) {
	ctrl := &fakeSSHCtrl{allow: true}
	addr, tickets, hub, audit, dialed := jumpRig(t, ctrl)
	addTicket(tickets, "k7f3q9wz2m4x")
	if _, in := jumpBanner(t, addr, "k7f3q9wz2m4x"); !in {
		t.Fatal("a ticket from a live sign-in must work")
	}
	// Signed out, and the manager's revocation has not arrived (or was lost):
	// the ticket is refused because its sign-in is gone, and says so.
	ctrl.signOut("tok-u1")
	banner, in := jumpBanner(t, addr, "k7f3q9wz2m4x")
	if in {
		t.Fatal("a ticket outlived the sign-out")
	}
	if !strings.Contains(banner, "you signed out of Captivo") {
		t.Fatalf("banner %q", banner)
	}
	if len(*dialed) != 0 || len(hub.List()) != 0 {
		t.Fatal("a refused ticket reached the connector")
	}
	if evs := audit.drain(10); !hasReason(evs, "DENY", "native_ssh_signed_out") {
		t.Fatalf("audit %+v", evs)
	}
}

func TestSSHTicketRefusedWhenTheManagerCannotCheckTheSignIn(t *testing.T) {
	ctrl := &fakeSSHCtrl{allow: true}
	addr, tickets, _, _, _ := jumpRig(t, ctrl)
	addTicket(tickets, "k7f3q9wz2m4x")
	ctrl.setOutage(true)
	banner, in := jumpBanner(t, addr, "k7f3q9wz2m4x")
	if in || !strings.Contains(banner, "could not check your sign-in") {
		t.Fatalf("in=%v banner %q", in, banner)
	}
	// Not ended: once the manager answers again, the ticket works.
	ctrl.setOutage(false)
	if _, in := jumpBanner(t, addr, "k7f3q9wz2m4x"); !in {
		t.Fatal("an outage must not end the ticket")
	}
}

func TestSSHRefusalSaysWhy(t *testing.T) {
	ctrl := &fakeSSHCtrl{allow: true}
	addr, tickets, _, _, _ := jumpRig(t, ctrl)
	sel := func(code string) ticketSelector { return ticketSelector{SignInIDs: []string{"sess-" + code}} }
	add := func(code string, exp time.Duration) {
		tickets.Add(issuedTicket{Code: code, TenantID: "t1", SiteID: "s1", UserID: "u1", SignIn: signIn{Kind: signInSession, Token: "tok-u1", ID: "sess-" + code}, Exp: time.Now().Add(exp)})
	}
	add("signedout000", time.Minute)
	tickets.Revoke(sel("signedout000"), ticketSignedOut, time.Now())
	add("ended0000000", time.Minute)
	tickets.Revoke(sel("ended0000000"), ticketSessionEnded, time.Now())
	add("disabled0000", time.Minute)
	tickets.Revoke(sel("disabled0000"), ticketUserDisabled, time.Now())
	add("expired00000", -time.Second)
	for code, want := range map[string]string{
		"signedout000": "Captivo Access: you signed out of Captivo, so this SSH command no longer works. Sign in again and get a new one from My access.",
		"ended0000000": "your Captivo sign-in was ended",
		"disabled0000": "your Captivo account is disabled",
		"expired00000": "this SSH command has expired",
		"neverissued0": "this SSH command is not known here",
	} {
		banner, in := jumpBanner(t, addr, code)
		if in || !strings.Contains(banner, want) {
			t.Errorf("%s: in=%v banner %q", code, in, banner)
		}
	}
	// The messages do not blur into each other.
	if strings.Contains(sshRefusal(ticketExpired), "signed out") || strings.Contains(sshRefusal(ticketSignedOut), "expired") {
		t.Fatal("expired and signed-out messages overlap")
	}
}

func TestTicketEndsAreRememberedForTenMinutesOnly(t *testing.T) {
	s := newTicketStore()
	now := time.Now()
	s.Add(issuedTicket{Code: "abcdefghjk23", UserID: "u1", SignIn: signIn{Kind: signInSession, Token: "tok-u1", ID: "sess-u1"}, Exp: now.Add(time.Minute)})
	if n := s.Revoke(ticketSelector{UserIDs: []string{"u1"}}, ticketSignedOut, now); n != 1 {
		t.Fatalf("revoked %d", n)
	}
	tk, why := s.Lookup("ABCDEFGHJK23", now.Add(time.Minute))
	if why != ticketSignedOut || tk.UserID != "u1" || tk.SignIn.Token != "" {
		t.Fatalf("%+v %q (an ended ticket keeps who, never the token)", tk, why)
	}
	if _, why := s.Lookup("abcdefghjk23", now.Add(ticketEndMemory+time.Minute)); why != ticketUnknown {
		t.Fatalf("remembered too long: %q", why)
	}
	// A new ticket is not touched by an older revocation.
	s.Add(issuedTicket{Code: "abcdefghjk23", UserID: "u1", SignIn: signIn{Kind: signInSession, Token: "tok-u1", ID: "sess-u1"}, Exp: now.Add(time.Minute)})
	if _, why := s.Lookup("abcdefghjk23", now); why != "" {
		t.Fatalf("re-added: %q", why)
	}
}

func TestRevokeOnlyTouchesWhatItNames(t *testing.T) {
	s := newTicketStore()
	now := time.Now()
	for _, x := range []struct{ code, user, signin, tenant string }{
		{"aaaaaaaaaa01", "u1", "sess-a", "t1"},
		{"aaaaaaaaaa02", "u1", "sess-b", "t1"},
		{"aaaaaaaaaa03", "u2", "sess-c", "t1"},
		{"aaaaaaaaaa04", "u3", "sess-d", "t2"},
	} {
		s.Add(issuedTicket{Code: x.code, UserID: x.user, TenantID: x.tenant, SignIn: signIn{Kind: signInSession, Token: "tok-" + x.user, ID: x.signin}, Exp: now.Add(time.Minute)})
	}
	// Signing out of one browser ends that sign-in's tickets, not another's.
	if n := s.Revoke(ticketSelector{SignInIDs: []string{"sess-a"}}, ticketSignedOut, now); n != 1 {
		t.Fatalf("by sign-in: %d", n)
	}
	if _, why := s.Lookup("aaaaaaaaaa02", now); why != "" {
		t.Fatal("another sign-in's ticket was revoked")
	}
	if n := s.Revoke(ticketSelector{UserIDs: []string{"u1"}}, ticketUserDisabled, now); n != 1 {
		t.Fatalf("by user: %d", n)
	}
	if n := s.Revoke(ticketSelector{TenantID: "t2"}, ticketSessionEnded, now); n != 1 {
		t.Fatalf("by workspace: %d", n)
	}
	if n := s.Revoke(ticketSelector{}, ticketSignedOut, now); n != 0 {
		t.Fatal("an empty selector must match nothing")
	}
	if _, why := s.Lookup("aaaaaaaaaa03", now); why != "" {
		t.Fatal("u2's ticket was revoked")
	}
}

func TestRevokeEndpointNeedsTheSecretAndEndsTicketsAndSessions(t *testing.T) {
	ctrl := &fakeSSHCtrl{allow: true}
	addr, tickets, hub, audit, _ := jumpRig(t, ctrl)
	addTicket(tickets, "k7f3q9wz2m4x")
	c, err := dialJump(addr, "k7f3q9wz2m4x")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	conn, err := c.Dial("tcp", "10.0.0.5:22")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(hub.List()) == 1 })
	audit.drain(10)

	h := serveTicketRevoke(tickets, hub, audit, "s")
	post := func(secret, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/tickets/revoke", strings.NewReader(body))
		if secret != "" {
			r.Header.Set("x-dataplane-secret", secret)
		}
		w := httptest.NewRecorder()
		h(w, r)
		return w
	}
	for _, secret := range []string{"", "wrong"} {
		if w := post(secret, `{"userIds":["u1"],"reason":"signed_out"}`); w.Code != 403 {
			t.Fatalf("secret %q: %d", secret, w.Code)
		}
	}
	if _, why := tickets.Lookup("k7f3q9wz2m4x", time.Now()); why != "" || len(hub.List()) != 1 {
		t.Fatal("a revocation without the secret had an effect")
	}
	for _, body := range []string{`{"reason":"signed_out"}`, `{"userIds":["u1"],"reason":"because"}`, `nope`} {
		if w := post("s", body); w.Code != 400 {
			t.Fatalf("%s: %d", body, w.Code)
		}
	}
	w := post("s", `{"signInIds":["sess-u1"],"reason":"signed_out"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"tickets":1`) || !strings.Contains(w.Body.String(), `"sessions":1`) {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	// The open jump ends at once, not a minute later, and the ticket says why.
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := conn.Read(make([]byte, 1)); err == nil {
		t.Fatal("jump still open after the revocation")
	}
	waitFor(t, func() bool { return len(hub.List()) == 0 })
	if hub.EndedReason("u1", "s1") != "signed_out" {
		t.Fatalf("ended reason %q", hub.EndedReason("u1", "s1"))
	}
	if !hasReason(audit.drain(10), "DENY", "session_end_policy signed_out") {
		t.Fatal("the end is not audited as a policy end")
	}
	banner, in := jumpBanner(t, addr, "k7f3q9wz2m4x")
	if in || !strings.Contains(banner, "you signed out of Captivo") {
		t.Fatalf("in=%v banner %q", in, banner)
	}
}

func TestRecheckClosesAnOpenJumpSessionAfterSignOut(t *testing.T) {
	ctrl := &fakeSSHCtrl{allow: true}
	addr, tickets, hub, audit, _ := jumpRig(t, ctrl)
	addTicket(tickets, "k7f3q9wz2m4x")
	c, err := dialJump(addr, "k7f3q9wz2m4x")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	conn, err := c.Dial("tcp", "10.0.0.5:22")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(hub.List()) == 1 })
	audit.drain(10)

	// The grant holds and the sign-in too: the recheck leaves it.
	recheckOnce(ctrl, hub, audit, newOutageGuard(time.Hour))
	if len(hub.List()) != 1 {
		t.Fatal("a session whose sign-in holds was ended")
	}
	// Signed out; no revocation came. The next recheck ends it.
	ctrl.signOut("tok-u1")
	recheckOnce(ctrl, hub, audit, newOutageGuard(time.Hour))
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := conn.Read(make([]byte, 1)); err == nil {
		t.Fatal("jump still open after the recheck")
	}
	waitFor(t, func() bool { return len(hub.List()) == 0 })
	if hub.EndedReason("u1", "s1") != "signed_out" || !hasReason(audit.drain(10), "DENY", "session_end_policy signed_out") {
		t.Fatal("the end is not said and audited as signed out")
	}
	// And the open connection cannot start another jump.
	if _, err := c.Dial("tcp", "10.0.0.5:22"); err == nil {
		t.Fatal("a new jump after sign-out")
	}
}

func TestRecheckLeavesJumpSessionsAloneOnAnOutage(t *testing.T) {
	ctrl := &fakeSSHCtrl{allow: true}
	addr, tickets, hub, _, _ := jumpRig(t, ctrl)
	addTicket(tickets, "k7f3q9wz2m4x")
	c, err := dialJump(addr, "k7f3q9wz2m4x")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := c.Dial("tcp", "10.0.0.5:22"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(hub.List()) == 1 })
	ctrl.setOutage(true)
	recheckOnce(ctrl, hub, nil, newOutageGuard(time.Hour))
	if len(hub.List()) != 1 {
		t.Fatal("an outage cut a jump session")
	}
}

func TestAgentTicketFollowsTheAgentToken(t *testing.T) {
	ctrl := &fakeSSHCtrl{allow: true}
	addr, tickets, _, _, _ := jumpRig(t, ctrl)
	tickets.Add(issuedTicket{Code: "agentticket1", TenantID: "t1", SiteID: "s1", UserID: "bot", SignIn: signIn{Kind: signInAgent, Token: "agent-bot", ID: "tok-row-1"}, Exp: time.Now().Add(time.Minute)})
	if _, in := jumpBanner(t, addr, "agentticket1"); !in {
		t.Fatal("a live agent token's ticket must work")
	}
	ctrl.signOut("agent-bot") // the token was revoked
	if _, in := jumpBanner(t, addr, "agentticket1"); in {
		t.Fatal("a revoked agent token's ticket still works")
	}
}

func TestBrowserSessionsAreRecheckedAsBefore(t *testing.T) {
	h := NewSessionHub()
	// A browser session: its own sign-in token, no ticket.
	closed := liveWith(h, "s1", "site-ok", "u1", "t1")
	f := &fakeAccess{users: map[string]string{"t1": "u1"}}
	recheckOnce(f, h, nil, newOutageGuard(time.Hour))
	if *closed {
		t.Fatal("a live browser session was ended")
	}
	// A revocation ends ticket sessions only; the browser one is left to the recheck.
	if n := endTicketSessions(h, nil, ticketSelector{UserIDs: []string{"u1"}}, ticketSignedOut); n != 0 || *closed {
		t.Fatal("a revocation ended a browser session")
	}
	delete(f.users, "t1")
	recheckOnce(f, h, nil, newOutageGuard(time.Hour))
	if !*closed || h.EndedReason("u1", "site-ok") != "signed_out" {
		t.Fatal("the recheck no longer ends a signed-out browser session")
	}
	// A web app's socket without a sign-in cookie is checked on the grant only, as before.
	closedWS := false
	forget := watchWebSocket(&watchedWS{userID: "u1", siteID: "site-ok", close: func() { closedWS = true }})
	defer forget()
	recheckWebSockets(f, nil, newOutageGuard(time.Hour))
	if closedWS {
		t.Fatal("a socket without a token was ended")
	}
}

// rdpOpen takes a gateway connection through to an open channel, or returns
// the tunnel response's status when the ticket is refused.
func rdpOpen(t *testing.T, h *gwHarness, ticket string) uint32 {
	t.Helper()
	c := h.dial(t)
	_, _ = c.Write(clientHandshake(tsgExtAuthPAA))
	expect(t, c, tsgHandshakeResponse)
	_, _ = c.Write(clientTunnelCreate(ticket))
	if st := status(expect(t, c, tsgTunnelResponse), 2); st != 0 {
		return st
	}
	_, _ = c.Write(clientTunnelAuth("x"))
	expect(t, c, tsgTunnelAuthResponse)
	_, _ = c.Write(clientChannelCreate("dc.corp.local", 3389))
	expect(t, c, tsgChannelResponse)
	return 0
}

func TestRdpTicketRefusalsSayWhy(t *testing.T) {
	cases := []struct {
		name, reason string
		prep         func(h *gwHarness, auth *fakeRdpAuth) string
	}{
		{"signed out, no revocation came", "native_rdp_signed_out", func(h *gwHarness, a *fakeRdpAuth) string { a.signOut("tok-u1"); return goodTicket() }},
		{"revoked at sign-out", "native_rdp_signed_out", func(h *gwHarness, a *fakeRdpAuth) string {
			h.tickets.Revoke(ticketSelector{SignInIDs: []string{"sess-u1"}}, ticketSignedOut, time.Now())
			return goodTicket()
		}},
		{"sign-in ended by an admin", "native_rdp_session_ended", func(h *gwHarness, a *fakeRdpAuth) string {
			h.tickets.Revoke(ticketSelector{SignInIDs: []string{"sess-u1"}}, ticketSessionEnded, time.Now())
			return goodTicket()
		}},
		{"user disabled", "native_rdp_user_disabled", func(h *gwHarness, a *fakeRdpAuth) string {
			h.tickets.Revoke(ticketSelector{UserIDs: []string{"u1"}}, ticketUserDisabled, time.Now())
			return goodTicket()
		}},
		{"expired", "native_rdp_ticket_expired", func(h *gwHarness, a *fakeRdpAuth) string {
			return mintTestTicket("s3cret", rdpTicket{TenantID: "t1", SiteID: "site1", UserID: "u1", Exp: time.Now().Add(-time.Second).Unix(), Nonce: "ab"})
		}},
		{"never registered", "native_rdp_ticket_unknown", func(h *gwHarness, a *fakeRdpAuth) string {
			return mintTestTicket("s3cret", rdpTicket{TenantID: "t1", SiteID: "site1", UserID: "u1", Exp: time.Now().Add(time.Minute).Unix(), Nonce: "cd"})
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			auth := goodAuth()
			h := newGwHarness(t, auth)
			ticket := c.prep(h, auth)
			if st := rdpOpen(t, h, ticket); st != eProxyCookieAuthDenied {
				t.Fatalf("status %#x", st)
			}
			if len(h.hub.List()) != 0 {
				t.Fatal("a refused ticket opened a session")
			}
			if evs := h.audit.drain(10); !hasReason(evs, "DENY", c.reason) {
				t.Fatalf("audit %+v", evs)
			}
		})
	}
}

func TestRdpTicketMustMatchItsRegistration(t *testing.T) {
	h := newGwHarness(t, goodAuth())
	// Registered for site1; the signed file names another resource.
	other := mintTestTicket("s3cret", rdpTicket{TenantID: "t1", SiteID: "site2", UserID: "u1", Exp: time.Now().Add(time.Minute).Unix(), Nonce: "ab"})
	if st := rdpOpen(t, h, other); st == 0 {
		t.Fatal("a ticket was used for another resource than its registration")
	}
}

func TestRdpTicketWorksSeveralTimesThenSignOutEndsTheSession(t *testing.T) {
	auth := goodAuth()
	h := newGwHarness(t, auth)
	// A reconnecting client uses the same file again within its two minutes.
	for i := 0; i < 2; i++ {
		if st := rdpOpen(t, h, goodTicket()); st != 0 {
			t.Fatalf("try %d: status %#x", i, st)
		}
	}
	waitFor(t, func() bool { return len(h.hub.List()) == 2 })
	h.audit.drain(20)
	auth.signOut("tok-u1")
	recheckOnce(auth, h.hub, h.audit, newOutageGuard(time.Hour))
	waitFor(t, func() bool { return len(h.hub.List()) == 0 })
	if h.hub.EndedReason("u1", "site1") != "signed_out" {
		t.Fatalf("ended reason %q", h.hub.EndedReason("u1", "site1"))
	}
	n := 0
	for _, e := range h.audit.drain(20) {
		if e.Reason == "session_end_policy signed_out" {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("%d policy ends audited", n)
	}
}

func TestRdpRegistrationEndpoint(t *testing.T) {
	s := newTicketStore()
	h := serveRdpTicket(s, "s")
	post := func(secret, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/rdp-ticket", strings.NewReader(body))
		r.Header.Set("x-dataplane-secret", secret)
		w := httptest.NewRecorder()
		h(w, r)
		return w
	}
	ok := `{"nonce":"0123456789abcdef","tenantId":"t1","siteId":"site1","userId":"u1","sessionToken":"tok-u1","sessionId":"sess-u1","expiresAt":"` + time.Now().Add(time.Hour).Format(time.RFC3339) + `"}`
	if w := post("wrong", ok); w.Code != 403 {
		t.Fatalf("no secret: %d", w.Code)
	}
	if w := post("s", `{"nonce":"0123456789abcdef","tenantId":"t1","siteId":"site1","userId":"u1"}`); w.Code != 400 {
		t.Fatalf("no sign-in: %d", w.Code)
	}
	if w := post("s", ok); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if _, why := s.Lookup(rdpBindingKey("0123456789ABCDEF"), time.Now()); why != "" {
		t.Fatalf("not registered: %q", why)
	}
	if _, why := s.Lookup(rdpBindingKey("0123456789abcdef"), time.Now().Add(rdpTicketMaxAge+time.Second)); why != ticketExpired {
		t.Fatalf("registration outlived two minutes: %q", why)
	}
}

func TestRecordedSSHSessionEndsAfterSignOut(t *testing.T) {
	r := recordedJumpRig(t, sshTarget{Record: true, FileTransfer: "none", Username: "ops", Secret: "pw", SecretKind: "PASSWORD", KeyID: "captivo:ana@acme.com"})
	c, _, err := r.innerClient(t)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	s, err := c.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Shell(); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(r.hub.List()) == 1 })
	if l := r.hub.List(); !l[0].Recording {
		t.Fatalf("not recorded: %+v", l)
	}
	recheckOnce(r.ctrl, r.hub, r.audit, newOutageGuard(time.Hour))
	if len(r.hub.List()) != 1 {
		t.Fatal("a recorded session whose sign-in holds was ended")
	}
	r.ctrl.signOut("tok-u1")
	recheckOnce(r.ctrl, r.hub, r.audit, newOutageGuard(time.Hour))
	done := make(chan error, 1)
	go func() { done <- s.Wait() }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("recorded session still open after sign-out")
	}
	waitFor(t, func() bool { return len(r.hub.List()) == 0 })
	if r.hub.EndedReason("u1", "s1") != "signed_out" {
		t.Fatalf("ended reason %q", r.hub.EndedReason("u1", "s1"))
	}
}
