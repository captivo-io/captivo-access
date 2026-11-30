package main

import (
	"crypto/sha256"
	"encoding/hex"
	"sync"
	"time"
)

// cachedControl answers the three questions every proxied request asks the
// control plane -- whose session is this, which site is this host, may this
// person reach it from here -- from a short-lived memory of recent answers.
//
// A page load is dozens of requests at once (CyberArk PVWA: about a hundred),
// and each asked all three in turn. Under that burst the manager took about a
// second per request to answer, before the app was even reached. Now
// concurrent identical questions share one call, and a positive answer is
// reused for decisionTTL.
//
// Only positive answers are kept: a live session, a known site, an allowed
// request. A refusal, an unknown host or an error is asked again next time, so
// nothing is ever denied from memory, and a fix on the manager's side applies
// at once. A revocation (sign-out, access removed, a schedule ending) takes
// effect within decisionTTL; requests already streaming are not cut off by
// the proxy either way. Agent tokens and everything else go straight through.
type cachedControl struct {
	proxyControl
	ttl     time.Duration
	now     func() time.Time
	session *answerCache[sessionAnswer]
	site    *answerCache[siteRoute]
	access  *answerCache[accessAnswer]
}

const decisionTTL = 5 * time.Second

type sessionAnswer struct{ userID, email string }

type accessAnswer struct {
	allow  bool
	reason string
}

func newCachedControl(c proxyControl, ttl time.Duration) *cachedControl {
	return &cachedControl{
		proxyControl: c,
		ttl:          ttl,
		now:          time.Now,
		session:      newAnswerCache[sessionAnswer](),
		site:         newAnswerCache[siteRoute](),
		access:       newAnswerCache[accessAnswer](),
	}
}

func (c *cachedControl) ResolveSession(token string) (string, string, error) {
	if token == "" {
		return c.proxyControl.ResolveSession(token)
	}
	// Keyed by a hash: the cache never holds a session token itself.
	sum := sha256.Sum256([]byte(token))
	a, err := c.session.get(hex.EncodeToString(sum[:]), c.ttl, c.now, func() (sessionAnswer, bool, error) {
		u, e, err := c.proxyControl.ResolveSession(token)
		return sessionAnswer{u, e}, err == nil && u != "", err
	})
	return a.userID, a.email, err
}

func (c *cachedControl) SiteByHost(host string) (siteRoute, error) {
	return c.site.get(host, c.ttl, c.now, func() (siteRoute, bool, error) {
		s, err := c.proxyControl.SiteByHost(host)
		return s, err == nil, err
	})
}

func (c *cachedControl) CheckAccess(userID, siteID, clientIP string) (bool, string, error) {
	a, err := c.access.get(userID+"\x00"+siteID+"\x00"+clientIP, c.ttl, c.now, func() (accessAnswer, bool, error) {
		allow, reason, err := c.proxyControl.CheckAccess(userID, siteID, clientIP)
		return accessAnswer{allow, reason}, err == nil && allow, err
	})
	if err != nil {
		return false, "", err
	}
	return a.allow, a.reason, nil
}

// answerCache is a TTL memory of answers with one call in flight per key:
// callers asking while it runs wait for its answer instead of asking again.
type answerCache[T any] struct {
	mu      sync.Mutex
	entries map[string]cachedAnswer[T]
	flights map[string]*flight[T]
}

type cachedAnswer[T any] struct {
	v       T
	expires time.Time
}

type flight[T any] struct {
	done chan struct{}
	v    T
	err  error
}

// cacheSweepAt bounds the map: past this many entries, expired ones are
// dropped on the next store.
const cacheSweepAt = 4096

func newAnswerCache[T any]() *answerCache[T] {
	return &answerCache[T]{entries: map[string]cachedAnswer[T]{}, flights: map[string]*flight[T]{}}
}

// get returns key's answer: a fresh remembered one, the one an in-flight call
// for key produces, or a new call's. fetch reports whether its answer may be
// remembered.
func (c *answerCache[T]) get(key string, ttl time.Duration, now func() time.Time, fetch func() (T, bool, error)) (T, error) {
	c.mu.Lock()
	if e, ok := c.entries[key]; ok && now().Before(e.expires) {
		c.mu.Unlock()
		return e.v, nil
	}
	if f, ok := c.flights[key]; ok {
		c.mu.Unlock()
		<-f.done
		return f.v, f.err
	}
	f := &flight[T]{done: make(chan struct{})}
	c.flights[key] = f
	c.mu.Unlock()

	v, keep, err := fetch()
	f.v, f.err = v, err

	c.mu.Lock()
	delete(c.flights, key)
	if keep && ttl > 0 {
		t := now()
		if len(c.entries) >= cacheSweepAt {
			for k, e := range c.entries {
				if !t.Before(e.expires) {
					delete(c.entries, k)
				}
			}
		}
		c.entries[key] = cachedAnswer[T]{v: v, expires: t.Add(ttl)}
	} else {
		delete(c.entries, key)
	}
	c.mu.Unlock()
	close(f.done)
	return v, err
}
