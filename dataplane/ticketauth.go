package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

// Tickets for a user's own apps (the SSH jump host, sshjump.go; the RD
// Gateway, rdpgw.go) belong to the sign-in that asked for them. The manager
// says which when it registers one: the console session's token (the same
// token a browser remote desktop is rechecked with, recheck.go) or, for the
// agent API, the agent token. A ticket starts connections only while that
// sign-in holds, and the sessions it started are rechecked against it every
// minute. Signing out, an admin ending the sign-in and the user being
// disabled also revoke the user's tickets at once (POST /tickets/revoke from
// the manager), and end the sessions they started.

const (
	signInSession = "session" // a console session token (ca_session / ca_support)
	signInAgent   = "agent"   // an agent API token
)

// signIn is the sign-in a ticket was issued from.
type signIn struct {
	Kind  string // signInSession or signInAgent
	Token string // what the manager resolves; never logged
	ID    string // the Session or ApiToken row's id, what revocations name
}

// Why a ticket no longer starts connections. The first three are revocations
// the manager pushes (and the recheck's code for a sign-in that is gone).
const (
	ticketSignedOut     = "signed_out"
	ticketSessionEnded  = "session_ended"
	ticketUserDisabled  = "user_disabled"
	resourceRemoved     = "resource_removed"
	ticketExpired       = "expired"
	ticketUnknown       = "unknown"
	ticketCheckFailed   = "check_failed" // the manager could not answer; nothing remembered
	ticketEndMemory     = 10 * time.Minute
	ticketRevokeMaxBody = 64 << 10
)

func isRevokeReason(r string) bool {
	return r == ticketSignedOut || r == ticketSessionEnded || r == ticketUserDisabled || r == resourceRemoved
}

// issuedTicket is one ticket the manager registered: an SSH command's jump
// user name, or an RD Gateway ticket's nonce.
type issuedTicket struct {
	Code, TenantID, SiteID, UserID string
	SignIn                         signIn
	Exp                            time.Time
}

type ticketEnd struct {
	reason string
	at     time.Time
	tk     issuedTicket // whose it was, for the audit of a later try; no token
}

func endOf(tk issuedTicket, reason string, now time.Time) ticketEnd {
	tk.SignIn.Token = ""
	return ticketEnd{reason: reason, at: now, tk: tk}
}

// ticketStore keeps the live tickets in memory (a restart costs a user one
// more click), a short memory of the ones that ended and why, so a refusal
// can say it, and the jump host connections each ticket has open.
type ticketStore struct {
	mu    sync.Mutex
	m     map[string]issuedTicket
	gone  map[string]ticketEnd
	conns map[string]map[uint64]func()
	n     uint64
}

func newTicketStore() *ticketStore {
	return &ticketStore{m: map[string]issuedTicket{}, gone: map[string]ticketEnd{}, conns: map[string]map[uint64]func(){}}
}

func ticketKey(code string) string { return strings.ToLower(code) }

// rdpBindingKey names an RD Gateway ticket's binding: the nonce in its token.
func rdpBindingKey(nonce string) string { return "rdp:" + strings.ToLower(nonce) }

func (t *ticketStore) Add(tk issuedTicket) {
	t.mu.Lock()
	defer t.mu.Unlock()
	k := ticketKey(tk.Code)
	t.m[k] = tk
	delete(t.gone, k)
}

// pruneLocked moves expired tickets to the memory of ended ones and forgets
// what ended longer ago than ticketEndMemory.
func (t *ticketStore) pruneLocked(now time.Time) {
	for k, v := range t.m {
		if !now.Before(v.Exp) {
			delete(t.m, k)
			t.gone[k] = endOf(v, ticketExpired, now)
		}
	}
	for k, e := range t.gone {
		if now.Sub(e.at) > ticketEndMemory {
			delete(t.gone, k)
		}
	}
}

// Lookup returns a ticket that can still start a connection (reason ""), or
// why not: expired, one of the revocation reasons, or unknown. A ticket that
// ended is returned too, without its sign-in, so a refusal can be audited.
func (t *ticketStore) Lookup(code string, now time.Time) (issuedTicket, string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pruneLocked(now)
	k := ticketKey(code)
	if tk, ok := t.m[k]; ok {
		return tk, ""
	}
	if e, ok := t.gone[k]; ok {
		return e.tk, e.reason
	}
	return issuedTicket{}, ticketUnknown
}

// end revokes one ticket, for a reason found when it was used.
func (t *ticketStore) end(code, reason string, now time.Time) {
	t.mu.Lock()
	k := ticketKey(code)
	if tk, live := t.m[k]; live {
		delete(t.m, k)
		t.gone[k] = endOf(tk, reason, now)
	}
	closers := t.takeConnsLocked(k)
	t.mu.Unlock()
	for _, c := range closers {
		c()
	}
}

// Track keeps an open connection a ticket started, so a revocation can close
// it; the returned func forgets it once it closed by itself.
func (t *ticketStore) Track(code string, closeFn func()) func() {
	t.mu.Lock()
	defer t.mu.Unlock()
	k := ticketKey(code)
	t.n++
	id := t.n
	if t.conns[k] == nil {
		t.conns[k] = map[uint64]func(){}
	}
	t.conns[k][id] = closeFn
	return func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		delete(t.conns[k], id)
		if len(t.conns[k]) == 0 {
			delete(t.conns, k)
		}
	}
}

func (t *ticketStore) takeConnsLocked(k string) []func() {
	var out []func()
	for _, c := range t.conns[k] {
		out = append(out, c)
	}
	delete(t.conns, k)
	return out
}

// ticketSelector is what a revocation names: a user, some sign-ins, some resources (deleted ones), or a whole
// workspace (a platform operator ending all its sessions). Empty matches nothing.
//
// TokenHashes names console sign-ins by the SHA-256 (hex) of their token, as
// the manager stores it (Session.tokenHash): a browser remote desktop or
// isolated browser holds only the token it was opened with, not the Session
// row's id, so this is how a sign-out reaches those sessions at once. The
// token itself is never sent.
type ticketSelector struct {
	UserIDs     []string `json:"userIds"`
	SignInIDs   []string `json:"signInIds"`
	TokenHashes []string `json:"tokenHashes"`
	SiteIDs     []string `json:"siteIds"`
	TenantID    string   `json:"tenantId"`
}

func (s ticketSelector) empty() bool {
	return len(s.UserIDs) == 0 && len(s.SignInIDs) == 0 && len(s.TokenHashes) == 0 && len(s.SiteIDs) == 0 && s.TenantID == ""
}

// tokenHash is the manager's Session.tokenHash for a console token.
func tokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// namesToken says whether the selector names this console sign-in token by its hash.
func (s ticketSelector) namesToken(token string) bool {
	if token == "" || len(s.TokenHashes) == 0 {
		return false
	}
	h := tokenHash(token)
	for _, x := range s.TokenHashes {
		if x != "" && strings.EqualFold(x, h) {
			return true
		}
	}
	return false
}

func (s ticketSelector) namesSite(siteID string) bool {
	return siteID != "" && slices.Contains(s.SiteIDs, siteID)
}

func (s ticketSelector) matches(tk issuedTicket) bool {
	if s.namesSite(tk.SiteID) {
		return true
	}
	if s.TenantID != "" && tk.TenantID == s.TenantID {
		return true
	}
	for _, u := range s.UserIDs {
		if u != "" && u == tk.UserID {
			return true
		}
	}
	for _, id := range s.SignInIDs {
		if id != "" && id == tk.SignIn.ID {
			return true
		}
	}
	return tk.SignIn.Kind == signInSession && s.namesToken(tk.SignIn.Token)
}

// Revoke ends every live ticket the selector matches, remembering why, and
// closes the jump host connections they opened. It returns how many it ended.
func (t *ticketStore) Revoke(sel ticketSelector, reason string, now time.Time) int {
	if sel.empty() {
		return 0
	}
	t.mu.Lock()
	t.pruneLocked(now)
	var closers []func()
	n := 0
	for k, tk := range t.m {
		if !sel.matches(tk) {
			continue
		}
		delete(t.m, k)
		t.gone[k] = endOf(tk, reason, now)
		closers = append(closers, t.takeConnsLocked(k)...)
		n++
	}
	t.mu.Unlock()
	for _, c := range closers {
		c()
	}
	return n
}

// signInChecker is the part of ControlClient that says whether a sign-in holds.
type signInChecker interface {
	ResolveSession(token string) (userID, email string, err error)
	ResolveAgentNative(token, siteID string) (userID string, err error)
}

// signInReason is "" while the sign-in still holds for userID, else
// "signed_out"; ok=false when the manager could not answer. No sign-in (a
// session that never had one, like a database client's, whose ticket the
// manager checks itself) has nothing to check here.
func signInReason(c signInChecker, userID, siteID string, si signIn) (reason string, ok bool) {
	if si.Token == "" {
		return "", true
	}
	var uid string
	var err error
	switch si.Kind {
	case signInSession:
		uid, _, err = c.ResolveSession(si.Token)
	case signInAgent:
		uid, err = c.ResolveAgentNative(si.Token, siteID)
	default:
		return ticketSignedOut, true
	}
	if err != nil {
		return "", false
	}
	if uid == "" || uid != userID {
		return ticketSignedOut, true
	}
	return "", true
}

// admitTicket says whether a ticket may start a connection now (""): it is
// live and the sign-in it came from still holds. Else why not, with the
// ticket when it is a real one (UserID set), for the audit. A ticket whose sign-in is gone is
// ended here, so the next try says so without asking the manager again.
func admitTicket(store *ticketStore, c signInChecker, code string, now time.Time) (issuedTicket, string) {
	tk, why := store.Lookup(code, now)
	if why != "" {
		return tk, why
	}
	if tk.SignIn.Kind == "" || tk.SignIn.Token == "" {
		// Every ticket is registered with its sign-in; one without is refused.
		store.end(code, ticketSignedOut, now)
		return tk, ticketSignedOut
	}
	reason, ok := signInReason(c, tk.UserID, tk.SiteID, tk.SignIn)
	if !ok {
		return tk, ticketCheckFailed
	}
	if reason != "" {
		store.end(code, reason, now)
		return tk, reason
	}
	return tk, ""
}

// ticketDenyCode is how an audit names a refused ticket: the revocation's
// reason, or ticket_expired / ticket_unknown (not the grant's "expired").
func ticketDenyCode(why string) string {
	if why == ticketExpired || why == ticketUnknown {
		return "ticket_" + why
	}
	return why
}

// signInFromBody reads the sign-in a ticket registration names.
func signInFromBody(sessionToken, sessionID, agentToken, agentTokenID string) (signIn, bool) {
	switch {
	case sessionToken != "" && agentToken == "":
		return signIn{Kind: signInSession, Token: sessionToken, ID: sessionID}, sessionID != ""
	case agentToken != "" && sessionToken == "":
		return signIn{Kind: signInAgent, Token: agentToken, ID: agentTokenID}, agentTokenID != ""
	}
	return signIn{}, false
}

// endTicketSessions ends the live sessions that tickets matching sel started,
// as the recheck would once it found the sign-in gone, and says why. Browser
// sessions are ended by endBrowserSessions.
func endTicketSessions(hub *SessionHub, audit *AuditQueue, sel ticketSelector, reason string) int {
	if hub == nil || sel.empty() {
		return 0
	}
	n := 0
	for _, t := range hub.ticketSessions() {
		if !sel.matches(t.ticket) {
			continue
		}
		if endByPolicy(hub, audit, t.id, t.userID, t.siteID, reason) {
			n++
		}
	}
	return n
}

// serveTicketRevoke is POST /tickets/revoke on the internal listener: the
// manager ends a user's (or some sign-ins') tickets at once, and the sessions
// they started, when the sign-in ends. The browser remote desktops, isolated
// browsers and web app sockets opened with that sign-in end too (by user, or
// by the sign-in's token hash; a whole workspace's sign-out names each of its
// sign-ins that way too); the minute recheck stays the safety net for whatever
// this does not name or never receives.
func serveTicketRevoke(store *ticketStore, hub *SessionHub, audit *AuditQueue, secret string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !dpAuthorized(r, secret) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			ticketSelector
			Reason string `json:"reason"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, ticketRevokeMaxBody)).Decode(&body); err != nil || body.empty() || !isRevokeReason(body.Reason) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "reason": "invalid_body"})
			return
		}
		tickets := store.Revoke(body.ticketSelector, body.Reason, time.Now())
		sessions := endTicketSessions(hub, audit, body.ticketSelector, body.Reason)
		sessions += endNativeSessions(hub, audit, body.ticketSelector, body.Reason)
		sessions += endBrowserSessions(hub, audit, body.ticketSelector, body.Reason)
		sessions += endWebSockets(audit, body.ticketSelector, body.Reason)
		hub.endViews(body.ticketSelector)
		if tickets > 0 || sessions > 0 {
			log.Printf("tickets: revoked %d ticket(s), ended %d session(s): %s", tickets, sessions, body.Reason)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "tickets": tickets, "sessions": sessions})
	}
}
