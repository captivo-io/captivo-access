package main

import (
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Remote-desktop and isolated-browser sessions are one long WebSocket: the
// sign-in, the grant (its expiry, schedule window, revocation), the user's
// status and the vendor IP allowlist were checked once, when it opened, and
// then never again. A web app is checked on every request; these sessions
// now are too, every recheckInterval: when access no longer holds, the
// session is closed, the reason audited, and the vendor's page told why
// (watch-status "ended").

var recheckInterval = 60 * time.Second // a var for tests

// A recent policy end, so the vendor's page can say why it was disconnected.
type policyEnd struct {
	reason string
	at     time.Time
}

const policyEndMemory = 10 * time.Minute

func endKey(userID, siteID string) string { return userID + "\x00" + siteID }

// EndedReason is why this user's session on this site was last closed by
// policy, if that happened in the last few minutes.
func (h *SessionHub) EndedReason(userID, siteID string) string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	e, ok := h.ended[endKey(userID, siteID)]
	if !ok || time.Since(e.at) > policyEndMemory {
		return ""
	}
	return e.reason
}

func (h *SessionHub) noteEnded(userID, siteID, reason string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for k, e := range h.ended {
		if time.Since(e.at) > policyEndMemory {
			delete(h.ended, k)
		}
	}
	h.ended[endKey(userID, siteID)] = policyEnd{reason: reason, at: time.Now()}
}

// clearEnded forgets an earlier end once the user is back in a session there.
func (h *SessionHub) clearEnded(userID, siteID string) {
	h.mu.Lock()
	delete(h.ended, endKey(userID, siteID))
	h.mu.Unlock()
}

// SetAuth keeps what a recheck needs: the vendor's sign-in token and the
// trusted client address the session was opened from.
func (ls *liveSession) SetAuth(token, clientIP string) {
	ls.mu.Lock()
	ls.auth, ls.clientIP = signIn{Kind: signInSession, Token: token}, clientIP
	ls.mu.Unlock()
}

// SetTicket binds a native session to the ticket that started it: the recheck
// then checks that ticket's sign-in too, and revoking it ends the session.
func (ls *liveSession) SetTicket(tk issuedTicket) {
	ls.mu.Lock()
	ls.ticket, ls.auth = &tk, tk.SignIn
	ls.mu.Unlock()
}

// SetSignIn names the workspace and console sign-in of a session whose ticket
// the manager keeps (database, Kubernetes), so ending that sign-in ends it at once.
func (ls *liveSession) SetSignIn(tenantID, signInID string) {
	ls.mu.Lock()
	ls.tenantID, ls.signInID = tenantID, signInID
	ls.mu.Unlock()
}

type recheckTarget struct {
	id, userID, siteID, clientIP string
	auth                         signIn
}

func (h *SessionHub) recheckTargets() []recheckTarget {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]recheckTarget, 0, len(h.m))
	for _, ls := range h.m {
		ls.mu.Lock()
		if ls.auth.Token != "" || ls.native {
			out = append(out, recheckTarget{id: ls.id, userID: ls.userID, siteID: ls.siteID, clientIP: ls.clientIP, auth: ls.auth})
		}
		ls.mu.Unlock()
	}
	return out
}

type ticketSession struct {
	id, userID, siteID string
	ticket             issuedTicket
}

// ticketSessions are the live sessions a ticket started (ticketauth.go).
func (h *SessionHub) ticketSessions() []ticketSession {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var out []ticketSession
	for _, ls := range h.m {
		ls.mu.Lock()
		if ls.ticket != nil {
			out = append(out, ticketSession{id: ls.id, userID: ls.userID, siteID: ls.siteID, ticket: *ls.ticket})
		}
		ls.mu.Unlock()
	}
	return out
}

// browserSessions are the live sessions opened in the browser with a console
// sign-in (remote desktop over guacd, the isolated browser): no ticket, the
// token they were opened with.
func (h *SessionHub) browserSessions() []recheckTarget {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var out []recheckTarget
	for _, ls := range h.m {
		ls.mu.Lock()
		if ls.ticket == nil && !ls.native && ls.auth.Kind == signInSession && ls.auth.Token != "" {
			out = append(out, recheckTarget{id: ls.id, userID: ls.userID, siteID: ls.siteID, clientIP: ls.clientIP, auth: ls.auth})
		}
		ls.mu.Unlock()
	}
	return out
}

// endBrowserSessions ends, at once, the browser sessions of a sign-in that
// ended (named by its token hash) or of a user named by a revocation: the
// recheck would find the same a minute later. A workspace-wide sign-out names
// the workspace (a session's is its resource's, sitetenant.go) and every
// sign-in it ended by its token hash (manager lib/platform/tenant-admin.ts
// forceLogoutTenant).
func endBrowserSessions(hub *SessionHub, audit *AuditQueue, sel ticketSelector, reason string) int {
	if hub == nil || sel.empty() {
		return 0
	}
	n := 0
	for _, t := range hub.browserSessions() {
		if !sel.namesBrowser(t.userID, t.auth.Token) && !sel.namesSite(t.siteID) && (sel.TenantID == "" || siteTenants.of(t.siteID) != sel.TenantID) {
			continue
		}
		if endByPolicy(hub, audit, t.id, t.userID, t.siteID, reason) {
			n++
		}
	}
	return n
}

// endNativeSessions ends the database and Kubernetes sessions a revocation
// names by user, workspace or the console sign-in their ticket came from. The
// manager's own answer about the ticket (every minute) stays the safety net.
func endNativeSessions(hub *SessionHub, audit *AuditQueue, sel ticketSelector, reason string) int {
	if hub == nil || sel.empty() {
		return 0
	}
	var hit []recheckTarget
	hub.mu.RLock()
	for _, ls := range hub.m {
		ls.mu.Lock()
		if ls.native && ls.ticket == nil && (ls.signInID != "" || sel.namesSite(ls.siteID)) && sel.matches(issuedTicket{TenantID: ls.tenantID, SiteID: ls.siteID, UserID: ls.userID, SignIn: signIn{ID: ls.signInID}}) {
			hit = append(hit, recheckTarget{id: ls.id, userID: ls.userID, siteID: ls.siteID})
		}
		ls.mu.Unlock()
	}
	hub.mu.RUnlock()
	n := 0
	for _, t := range hit {
		if endByPolicy(hub, audit, t.id, t.userID, t.siteID, reason) {
			n++
		}
	}
	return n
}

// endWebSockets closes a web app's open sockets for the same sign-ins and users.
func endWebSockets(audit *AuditQueue, sel ticketSelector, reason string) int {
	if sel.empty() {
		return 0
	}
	webSockets.Lock()
	var hit []*watchedWS
	for _, w := range webSockets.m {
		if sel.namesBrowser(w.userID, w.auth.Token) || sel.namesSite(w.siteID) || (sel.TenantID != "" && siteTenants.of(w.siteID) == sel.TenantID) {
			hit = append(hit, w)
		}
	}
	webSockets.Unlock()
	for _, w := range hit {
		w.close()
		log.Printf("tickets: web socket site=%s user=%s ended: %s", w.siteID, w.userID, reason)
		if audit != nil {
			r, _ := http.NewRequest(http.MethodGet, "http://dataplane/tickets-revoke", nil)
			audit.Enqueue(auditEvent("DENY", "session_end_policy "+strings.ReplaceAll(reason, " ", "_"), w.userID, w.siteID, "", r, http.StatusForbidden, 0))
		}
	}
	return len(hit)
}

// namesBrowser says whether a revocation names a browser session: its user, or
// the sign-in token it was opened with.
func (s ticketSelector) namesBrowser(userID, token string) bool {
	for _, u := range s.UserIDs {
		if u != "" && u == userID {
			return true
		}
	}
	return s.namesToken(token)
}

// accessChecker is the part of ControlClient a recheck uses.
type accessChecker interface {
	signInChecker
	CheckAccessEnd(userID, siteID, clientIP string) (allow bool, reason string, end accessEnd, err error)
}

// A web app's own long-lived WebSockets (a VM console in a hypervisor panel)
// are relayed raw and so, like a remote-desktop session, were checked only
// when they opened. They are not live sessions in the console, so they are
// kept here rather than in the hub.
var webSockets = struct {
	sync.Mutex
	n uint64
	m map[uint64]*watchedWS
}{m: map[uint64]*watchedWS{}}

type watchedWS struct {
	userID, siteID, clientIP string
	auth                     signIn // a person's console sign-in, or an agent's token
	close                    func()
}

func watchWebSocket(w *watchedWS) (forget func()) {
	webSockets.Lock()
	webSockets.n++
	id := webSockets.n
	webSockets.m[id] = w
	webSockets.Unlock()
	return func() {
		webSockets.Lock()
		delete(webSockets.m, id)
		webSockets.Unlock()
	}
}

// accessReason is "" while access holds, else why not; ok=false when the
// control plane could not answer (nothing is ended on an outage). The sign-in
// comes first: a browser session's own token, or for a native client (SSH
// jump, native RDP) the sign-in its ticket was issued from (ticketauth.go).
// Then the grant, the user and the allowlist.
func accessReason(ctrl accessChecker, userID, siteID string, auth signIn, clientIP string) (reason string, ok bool) {
	reason, _, ok = accessReasonEnd(ctrl, userID, siteID, auth, clientIP)
	return reason, ok
}

// accessReasonEnd also says when access that holds is known to end.
func accessReasonEnd(ctrl accessChecker, userID, siteID string, auth signIn, clientIP string) (reason string, end accessEnd, ok bool) {
	if reason, ok := signInReason(ctrl, userID, siteID, auth); !ok || reason != "" {
		return reason, accessEnd{}, ok
	}
	allow, why, end, err := ctrl.CheckAccessEnd(userID, siteID, clientIP)
	if err != nil {
		return "", accessEnd{}, false
	}
	if allow {
		return "", end, true
	}
	if why == "" {
		why = "denied"
	}
	return why, accessEnd{}, true
}

// endByPolicy closes a live session that access no longer holds for, remembers
// why for the user's page, and audits it as the console shows policy ends.
func endByPolicy(hub *SessionHub, audit *AuditQueue, id, userID, siteID, reason string) bool {
	hub.noteEnded(userID, siteID, reason)
	if !hub.Terminate(id) {
		return false
	}
	log.Printf("policy-recheck: session %s site=%s user=%s ended: %s", id, siteID, userID, reason)
	if audit != nil {
		r, _ := http.NewRequest(http.MethodGet, "http://dataplane/policy-recheck", nil)
		audit.Enqueue(auditEvent("DENY", "session_end_policy "+strings.ReplaceAll(reason, " ", "_"), userID, siteID, "", r, http.StatusForbidden, 0))
	}
	return true
}

// recheckOnce ends every session whose access no longer holds. What a control
// plane that does not answer means for a session is the guard's to say.
func recheckOnce(ctrl accessChecker, hub *SessionHub, audit *AuditQueue, guard *outageGuard) {
	for _, t := range hub.recheckTargets() {
		if reason := guard.check(t.id, ctrl, t.userID, t.siteID, t.auth, t.clientIP); reason != "" {
			endByPolicy(hub, audit, t.id, t.userID, t.siteID, reason)
		}
	}
}

func recheckWebSockets(ctrl accessChecker, audit *AuditQueue, guard *outageGuard) {
	webSockets.Lock()
	list := make([]*watchedWS, 0, len(webSockets.m))
	for _, w := range webSockets.m {
		list = append(list, w)
	}
	webSockets.Unlock()
	for _, w := range list {
		reason := guard.check(w, ctrl, w.userID, w.siteID, w.auth, w.clientIP)
		if reason == "" {
			continue
		}
		w.close()
		log.Printf("policy-recheck: web socket site=%s user=%s ended: %s", w.siteID, w.userID, reason)
		if audit != nil {
			r, _ := http.NewRequest(http.MethodGet, "http://dataplane/policy-recheck", nil)
			audit.Enqueue(auditEvent("DENY", "session_end_policy "+strings.ReplaceAll(reason, " ", "_"), w.userID, w.siteID, "", r, http.StatusForbidden, 0))
		}
	}
}

// viewChecker is what says whether a console user may go on watching.
type viewChecker interface {
	ResolveSession(token string) (userID, email string, err error)
	ViewAuthz(userID, siteID string) (bool, error)
}

// mayStillWatch is false once the viewer's sign-in ended, or they may no longer
// watch this resource (disabled, another role). No answer changes nothing.
func mayStillWatch(ctrl viewChecker, userID, siteID, token string) bool {
	if token != "" {
		if uid, _, err := ctrl.ResolveSession(token); err == nil && uid != userID {
			return false
		}
	}
	allow, err := ctrl.ViewAuthz(userID, siteID)
	return err != nil || allow
}

type openView struct {
	sessionID, siteID string
	w                 watcher
}

// openViews are the console users watching live sessions now, guests left out:
// their views end with the invite.
func (h *SessionHub) openViews() []openView {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var out []openView
	for _, ls := range h.m {
		ls.mu.Lock()
		for _, v := range ls.views {
			if !v.w.guest && v.w.id != "" {
				out = append(out, openView{sessionID: ls.id, siteID: ls.siteID, w: v.w})
			}
		}
		ls.mu.Unlock()
	}
	return out
}

// recheckViews closes the views, and takes back the control, of console users
// who may no longer watch.
func recheckViews(ctrl viewChecker, hub *SessionHub) {
	for _, v := range hub.openViews() {
		if !mayStillWatch(ctrl, v.w.id, v.siteID, v.w.token) {
			log.Printf("policy-recheck: session %s viewer=%s may no longer watch", v.sessionID, v.w.id)
			hub.KickViewer(v.sessionID, v.w.id)
		}
	}
}

// endViews closes, at once, the views of the users and sign-ins a revocation names.
func (h *SessionHub) endViews(sel ticketSelector) {
	if h == nil {
		return
	}
	for _, v := range h.openViews() {
		if sel.namesBrowser(v.w.id, v.w.token) {
			h.KickViewer(v.sessionID, v.w.id)
		}
	}
}

// policyChecker is what the minute recheck asks the manager.
type policyChecker interface {
	accessChecker
	ViewAuthz(userID, siteID string) (bool, error)
}

func runPolicyRecheck(ctrl policyChecker, hub *SessionHub, audit *AuditQueue, limit time.Duration) {
	guard := newOutageGuard(limit)
	t := time.NewTicker(recheckInterval)
	defer t.Stop()
	for range t.C {
		round := &checkRound{accessChecker: ctrl}
		recheckOnce(round, hub, audit, guard)
		recheckWebSockets(round, audit, guard)
		guard.roundDone()
		recheckViews(ctrl, hub)
	}
}
