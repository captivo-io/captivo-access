package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	errControlHeld     = errors.New("control already held")
	errNotControllable = errors.New("this session can only be watched")
	errOwnModerated    = errors.New("this is your own moderated session: only someone else can take control of it")
	errNoSession       = errors.New("session not found")
)

// SessionInfo is the JSON snapshot of one active session for the internal list API.
type SessionInfo struct {
	SessionID    string    `json:"sessionId"`
	SiteID       string    `json:"siteId"`
	UserID       string    `json:"userId"`
	Kind         string    `json:"kind"`
	Protocol     string    `json:"protocol"`
	Host         string    `json:"host"`
	StartedAt    time.Time `json:"startedAt"`
	ViewerCount  int       `json:"viewerCount"`
	ControlOwner string    `json:"controlOwner"`
	ClientIP     string    `json:"clientIp"`
	Recording    bool      `json:"recording"`
	Keystrokes   bool      `json:"keystrokes"`
	// A native RDP client on the RD Gateway: no screen passes through Captivo,
	// so it can't be watched or recorded, only ended.
	Native bool `json:"native,omitempty"`
	// The connector carrying it: one of several on a connector-group resource.
	ConnectorID string `json:"connectorId,omitempty"`
	// A native session an admin can still watch: recorded native SSH, whose
	// terminal passes through the jump host (sshlive.go).
	Watchable bool `json:"watchable,omitempty"`
	// A native session an admin can take over (recorded native SSH and RDP).
	Controllable bool `json:"controllable,omitempty"`
	// Input over the last two minutes, in 5-second buckets, oldest first.
	Activity []int `json:"activity"`
	// A moderated session: who moderates, whether they watch (moderation.go).
	Moderation *ModerationState `json:"moderation,omitempty"`
}

// liveSession is one in-progress gateway session. Viewers join guacd's shared
// connection directly (by connID) rather than being fanned out here, so this
// holds only what viewers need to dial + join, plus control state.
type liveSession struct {
	id, siteID, userID, protocol, host string
	kind                               string
	startedAt                          time.Time
	connID, connectorID, guacdAddr     string
	kasmAddr                           string
	kasmPort                           int
	brokerSID, kasmControlAddr, ftMode string
	vncAuth                            string        // the session's VNC websocket password (isolated)
	auth                               signIn        // the sign-in the periodic access recheck checks (recheck.go)
	clientIP                           string        // for the periodic access recheck
	native                             bool          // a native client's session (RD Gateway, jump host, database...)
	ticket                             *issuedTicket // the ticket a native session was started with (ticketauth.go)
	tenantID, signInID                 string        // a database or cluster session: its workspace and the console sign-in its ticket came from

	away atomic.Bool // kept for a user who is not there right now

	mu           sync.Mutex
	controlOwner string // userID holding control, or "" for the vendor
	controlBy    string // how the user is told who holds it (watcher.who)
	viewers      int    // attached live viewers (for the console list)
	views        map[int]liveView
	nextView     int
	closer       func()    // closes the underlying tunnel; set by guactunnel after Register
	endAsked     bool      // Terminate came before the closer was set: it runs the moment it is
	term         *termLive // recorded native SSH: its terminals, for viewers (sshlive.go)
	notify       func(text string, watch bool) string
	rdpWatch     string       // recorded native RDP: the live picture's id on its connector (rdpview.go)
	act          liveActivity // the console's feed and activity bars (liveactivity.go)
	// A recorded native session that an admin can take over: what the
	// admin's viewer sends goes to adminInput, and onControl hears when
	// control changes hands (to tell the user, release keys...).
	adminInput func(msg []byte)
	onControl  func(taken bool, who string)
	typing     *guacTyping // a browser session: what becomes of typed input (guacinput.go)
	link       *guacLink   // a phone's session its user can come back to (guaclink.go)
	mod        *moderation // a moderated session (moderation.go); nil for any other
}

// adminWho is how the user is told about an admin: by role, not by name.
const adminWho = "An admin"

// guestPrefix marks a viewer id that is a guest's: "guest:<invite id>".
const guestPrefix = "guest:"

// watcher is someone watching a live session: an admin, by their console user
// id, or a guest invited into this one session, by "guest:<invite id>".
type watcher struct {
	id    string
	name  string // a guest's name, as the user and the feed are told it
	guest bool
	until time.Time // a guest's invite ends here; zero for an admin
	token string    // an admin's console sign-in, checked again while they watch (recheckViews)
}

// who names the watcher to the user: admins stay anonymous, a guest does not.
func (w watcher) who() string {
	if w.guest {
		return guestWho(w.name)
	}
	return adminWho
}

func guestWho(name string) string { return name + " (guest)" }

type liveView struct {
	w      watcher
	cancel context.CancelFunc
}

// watch counts a viewer in until the returned done is called. Its context
// ends when done is called, when an admin removes the guest (KickViewer), or
// when the guest's invite runs out.
func (ls *liveSession) watch(parent context.Context, w watcher) (context.Context, func()) {
	var ctx context.Context
	var cancel context.CancelFunc
	if w.until.IsZero() {
		ctx, cancel = context.WithCancel(parent)
	} else {
		ctx, cancel = context.WithDeadline(parent, w.until)
	}
	ls.mu.Lock()
	if ls.views == nil {
		ls.views = map[int]liveView{}
	}
	ls.nextView++
	n := ls.nextView
	ls.views[n] = liveView{w: w, cancel: cancel}
	ls.viewers++
	ls.act.addEvent("watch", w.who()+" started watching", time.Now())
	text := ls.modSeenLocked(time.Now())
	ls.mu.Unlock()
	ls.tellUser(text)
	var once sync.Once
	return ctx, func() {
		once.Do(func() {
			cancel()
			ls.mu.Lock()
			delete(ls.views, n)
			if ls.viewers > 0 {
				ls.viewers--
			}
			ls.act.addEvent("watch", w.who()+" stopped watching", time.Now())
			text := ls.modSeenLocked(time.Now())
			ls.mu.Unlock()
			ls.tellUser(text)
		})
	}
}

// guests are the names of the guests watching now, each once.
func (ls *liveSession) guests() []string {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	seen := map[string]bool{}
	var out []string
	for _, v := range ls.views {
		if v.w.guest && !seen[v.w.id] {
			seen[v.w.id] = true
			out = append(out, v.w.name)
		}
	}
	sort.Strings(out)
	return out
}

// setTakeover makes a recorded native session controllable.
func (ls *liveSession) setTakeover(input func(msg []byte), onControl func(taken bool, who string)) {
	ls.mu.Lock()
	ls.adminInput, ls.onControl = input, onControl
	ls.mu.Unlock()
}

// controllable reports whether an admin can take this session over: every
// browser session, and native ones that set a takeover.
func (ls *liveSession) controllable() bool {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return !ls.native || ls.adminInput != nil
}

// fromController hands what the admin holding control sent to the session.
func (ls *liveSession) fromController(viewerUserID string, msg []byte) {
	ls.mu.Lock()
	input := ls.adminInput
	ls.mu.Unlock()
	if input != nil && ls.viewerInputAllowed(viewerUserID) {
		input(msg)
	}
}

func (ls *liveSession) shareInfo() (string, string, string) {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return ls.connID, ls.connectorID, ls.guacdAddr
}

// setTerm makes a recorded native SSH session watchable: viewers get its
// terminals and notify writes a line into the user's.
func (ls *liveSession) setTerm(live *termLive, notify func(string, bool) string) {
	ls.mu.Lock()
	ls.term, ls.notify = live, notify
	ls.mu.Unlock()
}

func (ls *liveSession) termHooks() (*termLive, func(string, bool) string) {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return ls.term, ls.notify
}

// setRdpWatch makes a recorded native RDP session watchable: its connector
// decodes the picture, which viewers get under this id.
func (ls *liveSession) setRdpWatch(watchID string) {
	ls.mu.Lock()
	ls.rdpWatch = watchID
	ls.mu.Unlock()
}

func (ls *liveSession) rdpWatchHook() (connectorID, watchID string) {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return ls.connectorID, ls.rdpWatch
}

func (ls *liveSession) kasmAttach() (string, string, int, string) {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return ls.connectorID, ls.kasmAddr, ls.kasmPort, ls.vncAuth
}

// addViewer counts an admin's view that needs no context (tests).
func (ls *liveSession) addViewer() {
	_, _ = ls.watch(context.Background(), watcher{})
}

// vendorInputAllowed: nobody else holds control and, on a moderated
// session, the moderator watches.
func (ls *liveSession) vendorInputAllowed() bool {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return ls.controlOwner == "" && (ls.mod == nil || ls.mod.deadline.IsZero())
}

func (ls *liveSession) viewerInputAllowed(userID string) bool {
	ls.mu.Lock()
	defer ls.mu.Unlock()
	if userID == "" || ls.controlOwner != userID {
		return false
	}
	// On a moderated session the user has no second way in through a viewer,
	// and a guest's input waits for the moderator as the user's does.
	return ls.mod == nil || (userID != ls.userID && (ls.mod.deadline.IsZero() || !strings.HasPrefix(userID, guestPrefix)))
}

func (ls *liveSession) setControl(owner string) error {
	return ls.setControlAs(owner, adminWho, false)
}

// setControlAs gives control to owner, named who to the user. Control another
// viewer holds is refused, except that an admin (force) takes it from a guest.
func (ls *liveSession) setControlAs(owner, who string, force bool) error {
	ls.mu.Lock()
	if ls.native && ls.adminInput == nil {
		ls.mu.Unlock()
		return errNotControllable
	}
	if ls.mod != nil && owner == ls.userID {
		ls.mu.Unlock()
		return errOwnModerated
	}
	adminOverGuest := force && !strings.HasPrefix(owner, guestPrefix) && strings.HasPrefix(ls.controlOwner, guestPrefix)
	if ls.controlOwner != "" && ls.controlOwner != owner && !adminOverGuest {
		ls.mu.Unlock()
		return errControlHeld
	}
	taken := ls.controlOwner != owner
	if taken {
		ls.act.addEvent("control", who+" took control", time.Now())
	}
	ls.controlOwner, ls.controlBy = owner, who
	hook := ls.onControl
	ls.mu.Unlock()
	if taken && hook != nil {
		hook(true, who)
	}
	return nil
}

func (ls *liveSession) releaseControl(owner string) {
	ls.mu.Lock()
	released := ls.controlOwner == owner && owner != ""
	if released {
		ls.controlOwner, ls.controlBy = "", ""
		ls.act.addEvent("control", "Control returned to the user", time.Now())
	}
	hook := ls.onControl
	ls.mu.Unlock()
	if released && hook != nil {
		hook(false, "")
	}
}

// SessionHub is a thread-safe registry of active gateway sessions.
type SessionHub struct {
	mu    sync.RWMutex
	m     map[string]*liveSession
	ended map[string]policyEnd // userID+siteID -> why a recheck closed the session (recheck.go)
}

func NewSessionHub() *SessionHub {
	return &SessionHub{m: map[string]*liveSession{}, ended: map[string]policyEnd{}}
}

// CountByConnector is how many live sessions a connector carries: the load a
// connector group's members are balanced on (connpick.go).
func (h *SessionHub) CountByConnector(connectorID string) int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	n := 0
	for _, ls := range h.m {
		if ls.connectorID == connectorID {
			n++
		}
	}
	return n
}

func newSessionID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func (h *SessionHub) Register(sessionID, siteID, userID, protocol, host string, startedAt time.Time, connID, connectorID, guacdAddr string) *liveSession {
	ls := &liveSession{
		id: sessionID, siteID: siteID, userID: userID, protocol: protocol, host: host,
		kind:      "gateway",
		startedAt: startedAt, connID: connID, connectorID: connectorID, guacdAddr: guacdAddr,
	}
	h.mu.Lock()
	h.m[sessionID] = ls
	h.mu.Unlock()
	return ls
}

// RegisterNative adds a native RDP (rdpgw.go) or SSH (sshjump.go) session. It has no guacd connID,
// so nothing can join it; the console lists it and Terminate closes its tunnel.
func (h *SessionHub) RegisterNative(sessionID, protocol, siteID, userID, host string, startedAt time.Time, connectorID, clientIP string) *liveSession {
	ls := &liveSession{
		id: sessionID, siteID: siteID, userID: userID, protocol: protocol, host: host,
		kind:      "gateway",
		startedAt: startedAt, connectorID: connectorID, clientIP: clientIP, native: true,
	}
	h.mu.Lock()
	h.m[sessionID] = ls
	h.mu.Unlock()
	return ls
}

// RegisterIsolated adds an ISOLATED (KasmVNC) session. It has no guacd
// connID/guacdAddr — viewers attach to the per-session Xvnc instead (Slice 2) — so
// only the fields the console list + terminate need are set.
func (h *SessionHub) RegisterIsolated(sessionID, siteID, userID, host string, startedAt time.Time, connectorID, kasmAddr string, kasmPort int, brokerSID, kasmControlAddr, fileTransferMode, vncAuth string) *liveSession {
	ls := &liveSession{
		id: sessionID, siteID: siteID, userID: userID, protocol: "isolated", host: host,
		kind:      "isolated",
		startedAt: startedAt, connectorID: connectorID, kasmAddr: kasmAddr, kasmPort: kasmPort,
		brokerSID: brokerSID, kasmControlAddr: kasmControlAddr, ftMode: fileTransferMode,
		vncAuth: vncAuth,
	}
	h.mu.Lock()
	h.m[sessionID] = ls
	h.mu.Unlock()
	return ls
}

// IsolatedFileTarget finds the caller's active isolated session for a site and
// returns what the file-transfer relay needs. ok=false if none is active.
func (h *SessionHub) IsolatedFileTarget(userID, siteID string) (connectorID, kasmControlAddr, brokerSID, mode, host string, ok bool) {
	if ls := h.of(userID, siteID, true); ls != nil {
		return ls.connectorID, ls.kasmControlAddr, ls.brokerSID, ls.ftMode, ls.host, true
	}
	return "", "", "", "", "", false
}

func (h *SessionHub) Get(id string) *liveSession {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.m[id]
}

func (h *SessionHub) Remove(id string) {
	h.mu.Lock()
	delete(h.m, id)
	h.mu.Unlock()
}

func (h *SessionHub) List() []SessionInfo {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]SessionInfo, 0, len(h.m))
	now := time.Now()
	for _, ls := range h.m {
		activity := ls.activitySnapshot(now)
		ls.mu.Lock()
		out = append(out, SessionInfo{
			SessionID: ls.id, SiteID: ls.siteID, UserID: ls.userID, Kind: ls.kind, Protocol: ls.protocol,
			Host: ls.host, StartedAt: ls.startedAt, ViewerCount: ls.viewers, ControlOwner: ls.controlOwner,
			ClientIP: ls.clientIP, Recording: ls.act.recording, Keystrokes: ls.act.keystrokes, Activity: activity,
			Native: ls.native, ConnectorID: ls.connectorID, Watchable: ls.term != nil || ls.rdpWatch != "",
			Controllable: ls.native && ls.adminInput != nil, Moderation: ls.moderationLocked(),
		})
		ls.mu.Unlock()
	}
	return out
}

// SetCloser records how to force-close this session's tunnel.
func (h *SessionHub) SetCloser(id string, fn func()) {
	if ls := h.Get(id); ls != nil {
		ls.mu.Lock()
		ls.closer = fn
		asked := ls.endAsked
		ls.mu.Unlock()
		// A session is listed from Register, a moment before its closer is set; an
		// end asked for in that moment must not be lost.
		if asked {
			fn()
		}
	}
}

// Terminate force-closes a session's tunnel. Returns false if no such session.
func (h *SessionHub) Terminate(id string) bool {
	ls := h.Get(id)
	if ls == nil {
		return false
	}
	ls.mu.Lock()
	fn := ls.closer
	if fn == nil {
		ls.endAsked = true
	}
	ls.mu.Unlock()
	if fn != nil {
		fn()
	}
	return true
}

// endByAdmin: the page says so, and a phone's page does not open the session again.
const endByAdmin = "ended_by_admin"

func (h *SessionHub) TerminateByAdmin(id string) bool {
	ls := h.Get(id)
	if ls == nil {
		return false
	}
	h.noteEnded(ls.userID, ls.siteID, endByAdmin)
	return h.Terminate(id)
}

// of finds the session a user's page on this site is about when it names none:
// one its user is at before one that waits for them, then the newest.
func (h *SessionHub) of(userID, siteID string, isolated bool) *liveSession {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var best *liveSession
	for _, ls := range h.m {
		if ls.userID != userID || ls.siteID != siteID || (isolated && ls.kind != "isolated") {
			continue
		}
		if best == nil || (best.away.Load() && !ls.away.Load()) || (best.away.Load() == ls.away.Load() && ls.startedAt.After(best.startedAt)) {
			best = ls
		}
	}
	return best
}

func (h *SessionHub) SetControl(id, ownerUserID string) error {
	return h.SetControlAs(id, ownerUserID, adminWho, false)
}

func (h *SessionHub) SetControlAs(id, ownerUserID, who string, force bool) error {
	ls := h.Get(id)
	if ls == nil {
		return errNoSession
	}
	return ls.setControlAs(ownerUserID, who, force)
}

// KickViewer closes every view a viewer has open on a session and gives back
// control it holds: an admin removed the guest, or their invite was withdrawn.
func (h *SessionHub) KickViewer(id, viewerID string) bool {
	ls := h.Get(id)
	if ls == nil || viewerID == "" {
		return false
	}
	ls.mu.Lock()
	var cancels []context.CancelFunc
	for _, v := range ls.views {
		if v.w.id == viewerID {
			cancels = append(cancels, v.cancel)
		}
	}
	ls.mu.Unlock()
	for _, c := range cancels {
		c()
	}
	ls.releaseControl(viewerID)
	return true
}

func (h *SessionHub) ReleaseControl(id, ownerUserID string) {
	if ls := h.Get(id); ls != nil {
		ls.releaseControl(ownerUserID)
	}
}

// ModerationOf is the moderation state of this user's session on this site;
// nil when it isn't moderated or isn't there.
func (h *SessionHub) ModerationOf(userID, siteID string) *ModerationState {
	ls := h.of(userID, siteID, false)
	if ls == nil {
		return nil
	}
	ls.mu.Lock()
	defer ls.mu.Unlock()
	return ls.moderationLocked()
}

// WatchStatus is what the user's session page shows: whether anyone watches,
// the guests among them, and who holds control ("" when nobody does).
func (h *SessionHub) WatchStatus(userID, siteID string) (watching bool, guests []string, controlBy string) {
	found := h.of(userID, siteID, false)
	if found == nil {
		return false, nil, ""
	}
	guests = found.guests()
	found.mu.Lock()
	defer found.mu.Unlock()
	return found.viewers > 0, guests, found.controlBy
}
