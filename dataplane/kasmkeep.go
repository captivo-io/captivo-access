package main

import (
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
	uses int
	left time.Time
	over bool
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
func (k *keptKasm) open() (net.Conn, error) {
	c, err := k.dial()
	if err != nil {
		k.end() // the browser itself is gone: whoever comes next gets a new one
		return nil, err
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.over {
		_ = c.Close()
		return nil, errLinkGone
	}
	if k.conn != nil {
		_ = k.conn.Close()
	}
	k.conn = c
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

// show relays one connection of the user; false when the browser is gone.
func (k *keptKasm) show(at kasmMount, w http.ResponseWriter, r *http.Request) bool {
	k.mu.Lock()
	if k.over {
		k.mu.Unlock()
		return false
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
	proxy := newKasmProxy(k.backendAddr, at.framedBy, k.open)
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
