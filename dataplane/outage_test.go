package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestAnOutageEndsWhatIsKnownToEndAndWhatWaitsTooLong(t *testing.T) {
	h := NewSessionHub()
	start := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	now := start
	g := newOutageGuard(time.Hour)
	g.now = func() time.Time { return now }
	open := liveWith(h, "s1", "open", "u1", "t1")
	ending := liveWith(h, "s2", "ending", "u1", "t1")
	hours := liveWith(h, "s3", "hours", "u1", "t1")
	f := &fakeAccess{users: map[string]string{"t1": "u1"}, ends: map[string]accessEnd{
		"ending": {At: start.Add(20 * time.Minute), Reason: "expired"},
		"hours":  {At: start.Add(30 * time.Minute), Reason: "off_schedule"},
	}}
	round := func(after time.Duration) {
		now = start.Add(after)
		recheckOnce(&checkRound{accessChecker: f}, h, nil, g)
		g.roundDone()
	}
	round(0)
	f.outage = true
	round(19 * time.Minute)
	if *open || *ending || *hours {
		t.Fatal("an outage must not cut sessions")
	}
	round(20 * time.Minute)
	if *open || !*ending || *hours || h.EndedReason("u1", "ending") != "expired" {
		t.Fatalf("the known end: open=%v ending=%v (%s)", *open, *ending, h.EndedReason("u1", "ending"))
	}
	round(30 * time.Minute)
	if *open || !*hours || h.EndedReason("u1", "hours") != "off_schedule" {
		t.Fatalf("the hours: open=%v hours=%v (%s)", *open, *hours, h.EndedReason("u1", "hours"))
	}
	round(59 * time.Minute)
	if *open {
		t.Fatal("ended before the limit")
	}
	round(60 * time.Minute)
	if !*open || h.EndedReason("u1", "open") != managerUnreachable {
		t.Fatalf("the limit: open=%v (%s)", *open, h.EndedReason("u1", "open"))
	}
}

func TestAnAnswerStartsTheLimitAgain(t *testing.T) {
	h := NewSessionHub()
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	g := newOutageGuard(time.Hour)
	g.now = func() time.Time { return now }
	// First seen during the outage: it was checked when it opened, just before.
	s := liveWith(h, "s1", "site", "u1", "t1")
	f := &fakeAccess{users: map[string]string{"t1": "u1"}, outage: true}
	for i := 0; i < 5; i++ {
		f.outage = i%2 == 0
		recheckOnce(f, h, nil, g)
		g.roundDone()
		now = now.Add(40 * time.Minute)
	}
	if *s {
		t.Fatal("ended although the manager had answered within the hour")
	}
	g.limit = 0
	f.outage = true
	now = now.Add(100 * time.Hour)
	recheckOnce(f, h, nil, g)
	if *s {
		t.Fatal("0 is no limit")
	}
}

func TestTheGuardForgetsSessionsThatAreOver(t *testing.T) {
	h := NewSessionHub()
	liveWith(h, "s1", "site", "u1", "t1")
	g := newOutageGuard(time.Hour)
	f := &fakeAccess{users: map[string]string{"t1": "u1"}}
	recheckOnce(f, h, nil, g)
	g.roundDone()
	h.Terminate("s1")
	h.Remove("s1")
	recheckOnce(f, h, nil, g)
	g.roundDone()
	if len(g.last) != 0 {
		t.Fatalf("kept %d", len(g.last))
	}
}

func TestARoundStopsAskingAManagerThatIsNotThere(t *testing.T) {
	h := NewSessionHub()
	for i := 0; i < 50; i++ {
		id := fmt.Sprint("s", i)
		h.Register(id, "site", "u1", "rdp", "h", time.Now(), "c", "conn", "g").native = true // no sign-in of its own: one question each
	}
	f := &fakeAccess{outage: true}
	recheckOnce(&checkRound{accessChecker: f}, h, nil, newOutageGuard(time.Hour))
	if f.asked != roundGivesUpAfter {
		t.Fatalf("asked %d times", f.asked)
	}
	// One question that fails while others are answered stops nothing.
	r := &checkRound{accessChecker: f}
	for i := 0; i < 4; i++ {
		f.outage = i%2 == 0
		r.CheckAccessEnd("u", "s", "")
	}
	f.outage, f.asked = false, 0
	r.CheckAccessEnd("u", "s", "")
	if f.asked != 1 {
		t.Fatal("gave up on a manager that answers")
	}
}

func TestTheControlClientReadsTheEnd(t *testing.T) {
	body := `{"allow":true,"reason":"allow","end":{"at":"2026-07-27T13:00:00.001Z","reason":"expired"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, body) }))
	defer srv.Close()
	c := NewControlClient(srv.URL, "x")
	allow, _, end, err := c.CheckAccessEnd("u", "s", "203.0.113.5")
	if err != nil || !allow || end.Reason != "expired" || !end.At.Equal(time.Date(2026, 7, 27, 13, 0, 0, 1e6, time.UTC)) {
		t.Fatalf("%v %v %v", allow, end, err)
	}
	// A session this answer opened, and the manager goes down before its first
	// recheck: the end is known all the same.
	h := NewSessionHub()
	ended := liveWith(h, "s1", "s", "u", "t")
	g := newOutageGuard(0)
	srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "", http.StatusBadGateway) })
	recheckOnce(&checkRound{accessChecker: c}, h, nil, g)
	if !*ended || h.EndedReason("u", "s") != "expired" {
		t.Fatalf("ended=%v %q", *ended, h.EndedReason("u", "s"))
	}
	srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, body) })
	body = `{"allow":true,"reason":"allow"}` // an older manager, or no end
	if _, _, end, err := c.CheckAccessEnd("u", "s", "203.0.113.5"); err != nil || !end.At.IsZero() {
		t.Fatalf("%v %v", end, err)
	}
	if !c.KnownEnd("u", "s", "203.0.113.5").At.IsZero() {
		t.Fatal("an answer without an end must clear the one before")
	}
}
