package main

import (
	"context"
	"net"
	"net/http"
	"regexp"
	"sync"
	"sync/atomic"
	"time"
)

// An isolated browser opened from a phone waits for its user like a remote
// desktop does (guaclink.go). It is simpler here: the browser runs on a screen
// of its own, and a VNC client that connects to it again is sent all of it.
//
// The phone's page names its session with a random value of its own, so that
// two tabs on one resource keep to their own browsers. The name opens nothing:
// sign-in and access are checked first, and it is looked up under that user.

var kasmKeepName = regexp.MustCompile(`^[A-Za-z0-9-]{16,64}$`)

func parseKasmKeep(s string) string {
	if kasmKeepName.MatchString(s) {
		return s
	}
	return ""
}

type keptKasms struct {
	mu sync.Mutex
	m  map[string]*keptKasm
	// Names of sessions an administrator or a rule ended. The phone's page tries
	// again as after any lost connection, and must not be given a new browser.
	ended map[string]time.Time
	// Names whose browser is being opened, which takes seconds.
	opening map[string]chan struct{}
}

const endedNameFor = 10 * time.Minute // longer than a page goes on trying

var keptBrowsers = keptKasms{m: map[string]*keptKasm{}, ended: map[string]time.Time{}}

func keptKasmKey(by kasmCaller) string { return by.userID + "\x00" + by.siteID + "\x00" + by.keep }

// keptKasm is one isolated browser its user can come back to.
type keptKasm struct {
	backendAddr, vncAuth string
	usual                bool // the backend is the hub, which takes no password of ours
	dial                 func() (net.Conn, error)
	auth                 func(token, clientIP string)
	away                 *atomic.Bool // the hub's: nobody is at it

	mu   sync.Mutex
	conn net.Conn // the connection now showing it
	// Connections are numbered as they come; an older one never takes the
	// browser from a newer. The one that opens the browser is number 1.
	turns, shown int
	uses         int
	left         time.Time
	over         bool
	// When the phone's page last said that it is there. A phone that went to
	// sleep can leave its connection open for hours; its page falls silent.
	// Zero until the page said so once.
	heard time.Time
}

// kasmSilent is how long a page may say nothing before its user counts as away.
// It speaks every 20 seconds; a browser slows a page in the background to once
// a minute.
var kasmSilent = 90 * time.Second

// here notes that the phone's page is there.
func (k *keptKasm) here() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.heard = time.Now()
}

// gone tells whether nobody is at the browser, and since when. Called with mu held.
func (k *keptKasm) gone() (time.Time, bool) {
	if k.uses == 0 {
		return k.left, true
	}
	if !k.heard.IsZero() && time.Since(k.heard) > kasmSilent {
		return k.heard, true
	}
	return time.Time{}, false
}

// begin lets one request at a time open or find the browser of a name. A phone
// that lost its connection while its browser was starting asks again: it waits
// for that browser instead of being given a second one. False when the one who
// asks has gone. done may be called more than once.
func (s *keptKasms) begin(ctx context.Context, key string) (done func(), ok bool) {
	for {
		s.mu.Lock()
		busy := s.opening[key]
		if busy == nil {
			mine := make(chan struct{})
			if s.opening == nil {
				s.opening = map[string]chan struct{}{}
			}
			s.opening[key] = mine
			s.mu.Unlock()
			return sync.OnceFunc(func() {
				s.mu.Lock()
				delete(s.opening, key)
				s.mu.Unlock()
				close(mine)
			}), true
		}
		s.mu.Unlock()
		select {
		case <-busy:
		case <-ctx.Done():
			return nil, false
		}
	}
}

func (s *keptKasms) get(key string) *keptKasm {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.m[key]
}

// refuse keeps a name from opening another browser for a while.
func (s *keptKasms) refuse(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, at := range s.ended {
		if time.Since(at) > endedNameFor {
			delete(s.ended, k)
		}
	}
	s.ended[key] = time.Now()
}

func (s *keptKasms) refused(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	at, ok := s.ended[key]
	return ok && time.Since(at) <= endedNameFor
}

func (s *keptKasms) put(key string, k *keptKasm) (forget func()) {
	s.mu.Lock()
	s.m[key] = k
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		if s.m[key] == k {
			delete(s.m, key)
		}
		s.mu.Unlock()
	}
}

// open dials the browser for a connection of its user, in place of the one before.
func (k *keptKasm) open(turn int) (net.Conn, error) {
	c, err := k.dial()
	if err != nil {
		k.end() // the browser itself is gone: whoever comes next gets a new one
		return nil, err
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.over || turn < k.shown {
		_ = c.Close()
		return nil, errLinkGone
	}
	if k.conn != nil {
		_ = k.conn.Close()
	}
	k.conn, k.shown = c, turn
	return c, nil
}

// back takes the sign-in the periodic access check goes by from now on.
func (k *keptKasm) back(token, clientIP string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.over {
		return false
	}
	k.auth(token, clientIP)
	return true
}

// show relays a connection of the user who comes back; false when the browser is gone.
func (k *keptKasm) show(at kasmMount, w http.ResponseWriter, r *http.Request) bool {
	k.mu.Lock()
	k.turns++
	turn := k.turns
	k.mu.Unlock()
	return k.showTurn(turn, at, w, r)
}

func (k *keptKasm) showTurn(turn int, at kasmMount, w http.ResponseWriter, r *http.Request) bool {
	k.mu.Lock()
	if k.over {
		k.mu.Unlock()
		return false
	}
	if turn < k.turns { // its user is back already, on another connection
		k.mu.Unlock()
		return true
	}
	k.uses++
	if !k.heard.IsZero() {
		k.heard = time.Now()
	}
	k.setAway(false)
	k.mu.Unlock()
	defer func() {
		k.mu.Lock()
		k.uses--
		k.left = time.Now()
		k.setAway(k.uses == 0)
		k.mu.Unlock()
	}()
	proxy := newKasmProxy(k.backendAddr, at.framedBy, func() (net.Conn, error) { return k.open(turn) })
	r.URL.Path = at.path(r)
	setKasmVNCAuth(r, !k.usual, k.vncAuth)
	proxy.ServeHTTP(w, r)
	return true
}

func (k *keptKasm) setAway(on bool) {
	if k.away != nil {
		k.away.Store(on)
	}
}

// end closes the browser: its user left, or an administrator or a rule ended it.
func (k *keptKasm) end() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.over = true
	if k.conn != nil {
		_ = k.conn.Close()
	}
}

// wait returns when the browser is over, or its user has been away too long. A
// connection a sleeping phone left open is closed then.
func (k *keptKasm) wait() {
	for {
		k.mu.Lock()
		since, away := k.gone()
		if k.over || (away && time.Since(since) > awayGrace) {
			k.over = true
			if k.conn != nil {
				_ = k.conn.Close()
			}
			k.mu.Unlock()
			return
		}
		k.setAway(away)
		k.mu.Unlock()
		time.Sleep(200 * time.Millisecond)
	}
}
