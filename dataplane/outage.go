package main

import (
	"log"
	"sync"
	"time"
)

// What the minute recheck (recheck.go) does with a running session while the
// manager does not answer. An outage must not cut everybody off at once, and it
// must not keep a door open either: nobody can withdraw access or end a session
// in that time. So a session goes on, but access whose end was already known
// ends on time, and one that could not be checked for `limit` is ended.

const (
	defaultOutageMinutes = 60
	managerUnreachable   = "manager_unreachable"
)

// outageLimit: 0 (or less) is no limit.
func outageLimit(minutes int) time.Duration {
	if minutes <= 0 {
		return 0
	}
	return time.Duration(minutes) * time.Minute
}

// endKnower remembers what the answer that opened a session said about its end.
type endKnower interface {
	KnownEnd(userID, siteID, clientIP string) accessEnd
}

// endMemory keeps those ends until the first recheck has surely passed.
type endMemory struct {
	mu sync.Mutex
	m  map[string]keptEnd
}

type keptEnd struct {
	end accessEnd
	at  time.Time
}

const endMemoryFor = 10 * time.Minute

func (e *endMemory) keep(userID, siteID, clientIP string, end accessEnd) {
	e.mu.Lock()
	defer e.mu.Unlock()
	key := userID + "\x00" + siteID + "\x00" + clientIP
	if end.At.IsZero() {
		delete(e.m, key)
		return
	}
	if e.m == nil {
		e.m = map[string]keptEnd{}
	}
	now := time.Now()
	if len(e.m) >= cacheSweepAt {
		for k, v := range e.m {
			if now.Sub(v.at) > endMemoryFor {
				delete(e.m, k)
			}
		}
	}
	e.m[key] = keptEnd{end, now}
}

func (e *endMemory) get(userID, siteID, clientIP string) accessEnd {
	e.mu.Lock()
	defer e.mu.Unlock()
	k, ok := e.m[userID+"\x00"+siteID+"\x00"+clientIP]
	if !ok || time.Since(k.at) > endMemoryFor {
		return accessEnd{}
	}
	return k.end
}

type lastCheck struct {
	at  time.Time // the last answer that access holds
	end accessEnd // what it said about the end
	hit bool      // asked about in this round
}

// outageGuard remembers the last answer for every running session. Only the
// recheck's own goroutine uses it.
type outageGuard struct {
	limit   time.Duration
	now     func() time.Time
	last    map[any]*lastCheck // by session ID, or a web app's *watchedWS
	waiting int                // sessions without an answer in this round
	out     bool               // the round before had some
}

func newOutageGuard(limit time.Duration) *outageGuard {
	return &outageGuard{limit: limit, now: time.Now, last: map[any]*lastCheck{}}
}

// check is why this session must end now, or "".
func (g *outageGuard) check(key any, ctrl accessChecker, userID, siteID string, auth signIn, clientIP string) string {
	reason, end, ok := accessReasonEnd(ctrl, userID, siteID, auth, clientIP)
	now := g.now()
	l := g.last[key]
	if l == nil {
		// First seen: it was checked when it opened, less than a round ago.
		l = &lastCheck{at: now}
		if k, is := ctrl.(endKnower); is {
			l.end = k.KnownEnd(userID, siteID, clientIP)
		}
		g.last[key] = l
	}
	l.hit = true
	if ok {
		if reason == "" {
			l.at, l.end = now, end
		}
		return reason
	}
	g.waiting++
	if !l.end.At.IsZero() && !now.Before(l.end.At) {
		if l.end.Reason == "" {
			return "expired"
		}
		return l.end.Reason
	}
	if g.limit > 0 && now.Sub(l.at) >= g.limit {
		return managerUnreachable
	}
	return ""
}

// roundDone forgets sessions that are over and says in the log when the manager
// stops answering and when it is back.
func (g *outageGuard) roundDone() {
	for k, l := range g.last {
		if !l.hit {
			delete(g.last, k)
		}
		l.hit = false
	}
	if out := g.waiting > 0; out != g.out {
		g.out = out
		if out {
			log.Printf("policy-recheck: no answer from the manager for %d running session(s); they go on for at most %s (0s = no limit)", g.waiting, g.limit)
		} else {
			log.Printf("policy-recheck: the manager answers again")
		}
	}
	g.waiting = 0
}

// checkRound stops asking a manager that is not there: each question waits out
// the client's timeout, and a round of hundreds would take longer than the
// outage. One failure can be that one question's; two in a row are not.
type checkRound struct {
	accessChecker
	failed int
}

const roundGivesUpAfter = 2

func (r *checkRound) note(err error) {
	if err == nil || isHTTPStatus(err) {
		r.failed = 0
	} else {
		r.failed++
	}
}

var errManagerDown = &managerDown{}

type managerDown struct{}

func (*managerDown) Error() string { return "the manager does not answer" }

func (r *checkRound) ResolveSession(token string) (userID, email string, err error) {
	if r.failed >= roundGivesUpAfter {
		return "", "", errManagerDown
	}
	userID, email, err = r.accessChecker.ResolveSession(token)
	r.note(err)
	return userID, email, err
}

func (r *checkRound) ResolveAgentNative(token, siteID string) (userID string, err error) {
	if r.failed >= roundGivesUpAfter {
		return "", errManagerDown
	}
	userID, err = r.accessChecker.ResolveAgentNative(token, siteID)
	r.note(err)
	return userID, err
}

func (r *checkRound) KnownEnd(userID, siteID, clientIP string) accessEnd {
	if k, is := r.accessChecker.(endKnower); is {
		return k.KnownEnd(userID, siteID, clientIP)
	}
	return accessEnd{}
}

func (r *checkRound) CheckAccessEnd(userID, siteID, clientIP string) (allow bool, reason string, end accessEnd, err error) {
	if r.failed >= roundGivesUpAfter {
		return false, "", accessEnd{}, errManagerDown
	}
	allow, reason, end, err = r.accessChecker.CheckAccessEnd(userID, siteID, clientIP)
	r.note(err)
	return allow, reason, end, err
}
