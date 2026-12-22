package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"net"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/yamux"

	"crypto/tls"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// A resource's list of databases holds for the whole connection, not only for
// the database named at its start.

func TestMyDatabases(t *testing.T) {
	for stmt, want := range map[string][]string{
		"use crm":                           {"crm"},
		" USE `my db` ;":                    {"my db"},
		"use`a``b`":                         {"a`b"},
		"-- note\n# more\n/* x */ use/**/a": {"a"},
		"/*!40000 use a */":                 {"a"},
		"/*!use a*/; /*M!100100 use b*/":    {"a", "b"},
		"select 1; use a; select 2; use b":  {"a", "b"},
		"select ';use a' , \"; use a\"":     nil,
		"select 'it''s; \\'; use a'":        nil,
		"select `;use a`":                   nil,
		"select 1 -- ; use a":               nil,
		"select 1 /* ; use a */":            nil,
		"select t.use from t use index (a)": nil,
		"insert into t values ('/*'); use a; insert into t values ('*/')": {"a"},
		"":  nil,
		"'": nil,
	} {
		if got := myDatabases(append([]byte{myComQuery}, stmt...)); !slices.Equal(got, want) {
			t.Errorf("%q: %q, want %q", stmt, got, want)
		}
	}
	if got := myDatabases([]byte("\x02crm")); !slices.Equal(got, []string{"crm"}) {
		t.Errorf("COM_INIT_DB: %q", got)
	}
	if got := myDatabases([]byte("\x16use crm")); got != nil {
		t.Errorf("a prepared statement: %q", got)
	}
}

func dbSwitchProxy(t *testing.T, engine string) (*pgProxy, *yamux.Session, *AuditQueue) {
	t.Helper()
	certFile, keyFile, err := selfSignedDbCert(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := tls.LoadX509KeyPair(certFile, keyFile)
	a, b := net.Pipe()
	dp, _ := yamux.Client(a, nil)
	cs, _ := yamux.Server(b, nil)
	t.Cleanup(func() { dp.Close(); cs.Close() })
	audit := NewAuditQueue(100)
	return &pgProxy{
		d: pgProxyDeps{
			ctrl: fakeDbCtrl{t: dbTarget{
				Engine: engine, SiteID: "s1", UserID: "u1", Host: "10.0.0.9", Database: "crm", Databases: []string{"crm", "sales"}, TLS: "disable",
				Connectors: []routeCandidate{{ID: "c1", SealedSecret: "sealed"}},
			}},
			session: func(string) *Session { return &Session{mux: dp} },
			hub:     NewSessionHub(), audit: audit, now: time.Now,
		},
		sessions: map[string]*dbSession{}, cancels: map[uint64]dbCancel{}, myConns: map[uint32]myConnRef{},
		myTLS: &tls.Config{Certificates: []tls.Certificate{cert}},
	}, cs, audit
}

func TestMySQLListHoldsAfterConnecting(t *testing.T) {
	p, cs, _ := dbSwitchProxy(t, "mysql")
	fc := &fakeMyConnector{}
	go fc.run(t, cs)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go p.serve(ln, p.handleMySQL)
	c, ans := dialMy(t, ln.Addr().String(), "goodticket", true)
	if ans[0] != 0 {
		t.Fatalf("sign-in: %q", ans)
	}
	for _, q := range []struct {
		cmd  byte
		text string
		open bool
	}{
		{myComInitDB, "sales", true}, {myComInitDB, "hr", false},
		{myComQuery, "use sales", true}, {myComQuery, "USE `hr`", false},
		{myComQuery, "insert into t values (1); use hr; delete from t", false},
		{myComQuery, "insert into t values ('" + strings.Repeat("x", 2*myCommandKeep) + "'); use hr", false},
		{myComQuery, "insert into t values ('" + strings.Repeat("y", 2*myCommandKeep) + "')", true},
		{myComQuery, "insert into t values (2)", true}, // the connection goes on
	} {
		p := c.query(t, q.cmd, q.text)
		if refused := p[0] == 0xff && strings.Contains(string(p), `"hr" is not open`); refused == q.open {
			t.Errorf("%.40q: %.80q", q.text, p)
		}
	}
	fc.mu.Lock()
	defer fc.mu.Unlock()
	if len(fc.got) != 4 {
		t.Errorf("the server got %.60q", fc.got)
	}
}

func msEnvDB(to, from string) []byte {
	body := append([]byte{1, byte(len(to))}, tunnel.UCS2(to)...)
	body = append(append(body, byte(len(from))), tunnel.UCS2(from)...)
	return append(binary.LittleEndian.AppendUint16([]byte{tunnel.TokenEnvChange}, uint16(len(body))), body...)
}

func TestMsTrackerFollowsTheDatabase(t *testing.T) {
	now := time.Now()
	q := newMsTracker(now, "crm")
	eom := byte(tunnel.TDSStatusEOM)
	use := append(append([]byte{0xD1, tunnel.TokenEnvChange, 9, 0, 1}, msEnvDB("sales", "crm")...), doneToken(tunnel.TokenDone, 0, 0)...)
	for cut := range use { // however it falls into packets
		q := newMsTracker(now, "CRM")
		if got := append(q.databases(0, use[:cut]), q.databases(eom, use[cut:])...); !slices.Equal(got, []string{"sales"}) {
			t.Fatalf("cut at %d: %q", cut, got)
		}
	}
	if got := q.databases(eom, msEnvDB("hr", "other")); got != nil {
		t.Errorf("a row's bytes taken for a change: %q", got)
	}
	q.client(tunnel.TDSBatch, eom, append(msHeaders(), tunnel.UCS2("IF 1=1 USE sales")...), now)
	q.databases(eom, use)
	if ev := q.server(eom, use, now); len(ev) != 1 || ev[0].Db != "crm" {
		t.Fatalf("%+v", ev)
	}
	q.client(tunnel.TDSBatch, eom, append(msHeaders(), tunnel.UCS2("SELECT 1")...), now)
	if ev := q.server(eom, doneToken(tunnel.TokenDone, 0, 0), now); len(ev) != 1 || ev[0].Db != "sales" {
		t.Fatalf("%+v", ev)
	}
}

func TestMSSQLListHoldsAfterConnecting(t *testing.T) {
	eom := byte(tunnel.TDSStatusEOM)
	done := doneToken(tunnel.TokenDone, 0, 0)
	for _, c := range []struct {
		name    string
		packets [][]byte
		want    string // what the client is left with
		ends    bool
	}{
		{"an open one", [][]byte{append(msEnvDB("SALES", "crm"), done...)}, "", false},
		{"a closed one", [][]byte{append(msEnvDB("hr", "crm"), "rows of hr"...)}, `"hr" is not open`, true},
		{"a closed one, in a later packet", [][]byte{[]byte("rows of crm"), append(msEnvDB("hr", "crm"), "rows of hr"...)}, "rows of crm", true},
	} {
		p, _, audit := dbSwitchProxy(t, "mssql")
		dt, _ := p.d.ctrl.DatabaseTarget("goodticket", "")
		s, err := p.join("goodticket", "203.0.113.5", dt, "app")
		if err != nil {
			t.Fatal(err)
		}
		var in, out bytes.Buffer
		for i, b := range c.packets {
			status := byte(0)
			if i == len(c.packets)-1 {
				status = eom
			}
			n := len(b) + tunnel.TDSHeaderLen
			in.Write(append([]byte{tunnel.TDSReply, status, byte(n >> 8), byte(n), 0, 0, 1, 0}, b...))
		}
		sent := in.Len()
		p.relayMsPackets(bufio.NewReader(&in), &out, newMsTracker(s.start, "crm"), s, false)
		text := strings.ReplaceAll(out.String(), "\x00", "")
		if strings.Contains(text, "rows of hr") || !strings.Contains(text, c.want) {
			t.Errorf("%s: the client got %q", c.name, text)
		}
		if !c.ends && out.Len() != sent {
			t.Errorf("%s: %d of %d bytes", c.name, out.Len(), sent)
		}
		denied := slices.ContainsFunc(audit.drain(100), func(e AuditEvent) bool { return e.Reason == "database_not_allowed" })
		if denied != c.ends {
			t.Errorf("%s: audited = %v", c.name, denied)
		}
		p.leave(s)
	}
}
