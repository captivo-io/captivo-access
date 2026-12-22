package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// The query log holds every statement that was sent: a client that doesn't wait
// for answers, or whose answers can't be followed, is logged like any other.

func texts(evs ...[]queryEvent) string {
	var out []string
	for _, l := range evs {
		for _, e := range l {
			out = append(out, e.Text)
		}
	}
	return strings.Join(out, "|")
}

func TestPgLogKeepsPipelinedStatements(t *testing.T) {
	now := time.Now()
	oid := binary.BigEndian.AppendUint32(nil, 1598)
	batch := func(q *queryTracker, sql string) []queryEvent {
		a := q.client('P', z("", sql), now)
		b := q.client('B', z("", ""), now)
		return append(append(a, b...), q.client('E', z(""), now)...)
	}
	t.Run("queries sent together", func(t *testing.T) {
		q := newQueryTracker(now, "")
		q.client('Q', z("select 1"), now)
		q.client('Q', z("select 2"), now)
		q.client('F', oid, now)
		var got [][]queryEvent
		for range 3 {
			got = append(got, q.server('C', z("SELECT 1"), now), q.server('Z', []byte{'I'}, now))
		}
		if s := texts(got...); s != "select 1|select 2|function call 1598" {
			t.Fatal(s)
		}
	})
	t.Run("batches sent together, the first failing", func(t *testing.T) {
		q := newQueryTracker(now, "")
		batch(q, "select nope")
		batch(q, "skipped")
		q.client('S', nil, now)
		batch(q, "delete from a")
		q.client('S', nil, now)
		got := texts(q.server('E', z("SERROR", "C42703", "Mno"), now), q.server('Z', []byte{'I'}, now), q.server('C', z("DELETE 1"), now), q.server('Z', []byte{'I'}, now))
		if got != "select nope|delete from a" {
			t.Fatal(got)
		}
	})
	t.Run("a COPY FROM STDIN in a batch", func(t *testing.T) { // libpq syncs before the data and after it
		q := newQueryTracker(now, "")
		batch(q, "copy t from stdin")
		q.client('S', nil, now)
		q.server('G', nil, now)
		q.client('c', nil, now)
		q.client('S', nil, now)
		q.client('Q', z("select 1"), now)
		q.client('Q', z("select 2"), now)
		a := q.server('C', z("COPY 3"), now)
		b := q.server('Z', []byte{'I'}, now)
		q.server('C', z("SELECT 1"), now)
		c := q.server('Z', []byte{'I'}, now)
		if texts(a) != "copy t from stdin" || len(b) != 0 || texts(c) != "select 1" || texts(q.close(now)) != "select 2" {
			t.Fatalf("%v %v %v", a, b, c)
		}
	})
	t.Run("rows left unread, and a connection that ends first", func(t *testing.T) {
		q := newQueryTracker(now, "")
		batch(q, "update t set a = 1 returning a")
		q.server('D', nil, now)
		q.server('s', nil, now)
		if got := texts(batch(q, "select 2")); got != "update t set a = 1 returning a" {
			t.Fatal(got)
		}
		if got := texts(q.close(now)); got != "select 2" {
			t.Fatal(got)
		}
	})
}

// The first ReadyForQuery ends the sign-in: a query already on its way is not its.
func TestPgRelayLogsAQuerySentBeforeTheServerIsReady(t *testing.T) {
	log := &queryLog{}
	s := &dbSession{log: log}
	p := &pgProxy{d: pgProxyDeps{now: time.Now}}
	tr := newQueryTracker(time.Now(), "")
	p.relayClient(bufio.NewReader(bytes.NewReader(append(pgMsg('Q', z("select 1")), pgMsg('Q', z("select 2"))...))), &bytes.Buffer{}, tr, s)
	var srv []byte
	for _, m := range [][]byte{pgMsg('Z', []byte{'I'}), pgMsg('C', z("SELECT 7")), pgMsg('Z', []byte{'I'}), pgMsg('C', z("SELECT 8")), pgMsg('Z', []byte{'I'})} {
		srv = append(srv, m...)
	}
	p.relayServer(bufio.NewReader(bytes.NewReader(srv)), &bytes.Buffer{}, tr, s, nil)
	if texts(log.buf) != "select 1|select 2" || *log.buf[0].Rows != 7 || *log.buf[1].Rows != 8 {
		t.Fatalf("%+v", log.buf)
	}
}

func TestMySQLLogContinuesWhenAnswersCannotBeFollowed(t *testing.T) {
	now := time.Now()
	q := newMyTracker(now, "")
	q.client(myCom(myComQuery, "select 1"), now)
	if got := texts(q.client(myCom(0x12, "x"), now)); got != "select 1|(command 0x12)" {
		t.Fatal(got)
	}
	if got := texts(q.client(myCom(myComQuery, "drop table t"), now)); got != "drop table t" {
		t.Fatal(got)
	}
	if evs := q.client(myCom(0x0e, ""), now); len(evs) != 0 {
		t.Fatalf("a ping was logged: %v", evs)
	}
	q = newMyTracker(now, "")
	q.client(myCom(myComQuery, "select sleep(9)"), now)
	if got := texts(q.close(now)); got != "select sleep(9)" {
		t.Fatal(got)
	}
}

func TestMsLogKeepsRequestsSentTogether(t *testing.T) {
	now := time.Now()
	q := newMsTracker(now, "")
	eom := byte(tunnel.TDSStatusEOM)
	for _, s := range []string{"SELECT 1", "SELECT 2", "SELECT 3"} {
		q.client(tunnel.TDSBatch, eom, append(msHeaders(), tunnel.UCS2(s)...), now)
	}
	done := doneToken(tunnel.TokenDone, tunnel.DoneCount, 1)
	if got := texts(q.server(eom, done, now), q.server(eom, done, now), q.close(now)); got != "SELECT 1|SELECT 2|SELECT 3" {
		t.Fatal(got)
	}
}

func TestRedisLogContinuesAfterASubscription(t *testing.T) {
	log := &queryLog{}
	f := &redisFlow{start: time.Now(), now: time.Now, s: &dbSession{log: log}, out: &myClientOut{w: bufio.NewWriter(&bytes.Buffer{})}}
	f.relayClient(bufio.NewReader(strings.NewReader("get a\r\nsubscribe c\r\nunsubscribe\r\ndel b\r\n")), &bytes.Buffer{})
	if got := texts(log.buf); got != "GET a|SUBSCRIBE c|UNSUBSCRIBE|DEL b" {
		t.Fatal(got)
	}
}

func TestMongoLogKeepsUnansweredCommands(t *testing.T) {
	log := &queryLog{}
	f := &mongoFlow{start: time.Now(), now: time.Now, s: &dbSession{log: log}, calls: map[int32]*mongoCall{}, out: &myClientOut{w: bufio.NewWriter(&bytes.Buffer{})}}
	m := func(coll string) []byte {
		return tunnel.MongoMsg(5, 0, 0, tunnel.BSONDoc(tunnel.BSONStr("drop", coll), tunnel.BSONStr("$db", "d")))
	}
	f.relayClient(bufio.NewReader(bytes.NewReader(append(m("a"), m("b")...))), &bytes.Buffer{}) // one request id for both
	f.close()
	if got := texts(log.buf); got != "drop d.a|drop d.b" {
		t.Fatal(got)
	}
}

// A connection still being made when its session is terminated is closed as
// soon as it is there.
func TestATerminatedSessionTakesNoConnection(t *testing.T) {
	p := &pgProxy{d: pgProxyDeps{now: time.Now, session: func(string) *Session { return nil }}, sessions: map[string]*dbSession{}}
	target := dbTarget{Connectors: []routeCandidate{{ID: "c1"}}}
	s, err := p.join("t", "ip", target, "")
	if err != nil {
		t.Fatal(err)
	}
	var open, late atomic.Bool
	open.Store(true)
	var id int
	id = s.addConn(func() { open.Store(false); go s.dropConn(id) })
	s.terminate()
	s.addConn(func() { late.Store(true) })
	if open.Load() || !late.Load() || s.open() != 0 {
		t.Fatalf("open %v, late one closed %v, %d kept", open.Load(), late.Load(), s.open())
	}
}
