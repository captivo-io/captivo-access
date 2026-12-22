package main

import (
	"encoding/binary"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// The query log of a SQL Server connection (mssqlproxy.go), the same events
// as PostgreSQL's and MySQL's: which statement ran, when, for how long, how
// many rows it touched and whether it failed. A client sends one request at a
// time (MARS is not offered) and the server answers each with one message, so
// the tracker pairs them in turn. Statements come from SQL batches and from
// the statement text of sp_executesql and its relatives; parameter values are
// never kept.

const (
	msRequestKeep = 1 << 20 // the start of a request: every call of a batched one is in the log
	msReplyKeep   = 4 << 10 // the start and the end of a reply
)

// The RPCs that carry statement text, and which parameter holds it.
var msTextParam = map[uint16]int{
	2:  1, // sp_cursoropen (cursor, stmt, ...)
	3:  2, // sp_cursorprepare (handle, params, stmt, ...)
	5:  3, // sp_cursorprepexec (handle, cursor, params, stmt, ...)
	10: 0, // sp_executesql (stmt, params, values...)
	11: 2, // sp_prepare (handle, params, stmt, ...)
	13: 2, // sp_prepexec (handle, params, stmt, values...)
}

// RPCs that only move a cursor or free a statement: not statements of their own.
var msHousekeeping = map[uint16]bool{1: true, 6: true, 7: true, 8: true, 9: true, 15: true}

var msProcNames = map[uint16]string{
	1: "sp_cursor", 2: "sp_cursoropen", 3: "sp_cursorprepare", 4: "sp_cursorexecute", 5: "sp_cursorprepexec",
	6: "sp_cursorunprepare", 7: "sp_cursorfetch", 8: "sp_cursoroption", 9: "sp_cursorclose", 10: "sp_executesql",
	11: "sp_prepare", 12: "sp_execute", 13: "sp_prepexec", 14: "sp_prepexecrpc", 15: "sp_unprepare",
}

type msPending struct {
	texts     []string // what goes in the log: one for a batch, one per call for RPCs
	at        time.Time
	cancelled bool
	useDB     string
}

type msTracker struct {
	mu      sync.Mutex
	start   time.Time
	db      string
	pending []*msPending // a client may send the next request before reading the last answer

	req     []byte // the client's request so far
	reqOver bool
	head    []byte // the start of the server's reply so far
	tail    []byte // its end
	inReply bool
	seen    []byte // the end of the reply's previous packet, for databases
	moved   string // the database the server moved to in this reply
}

func newMsTracker(start time.Time, db string) *msTracker {
	return &msTracker{start: start, db: db}
}

var msUseRE = regexp.MustCompile(`(?i)^\s*use\s+\[?([^\];\s]+)\]?\s*;?\s*$`)

// client sees one packet the client sent.
func (q *msTracker) client(typ, status byte, payload []byte, now time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if typ == tunnel.TDSAttention {
		if n := len(q.pending); n > 0 {
			q.pending[n-1].cancelled = true
		}
		return
	}
	if room := msRequestKeep - len(q.req); room > 0 {
		q.req = append(q.req, payload[:min(len(payload), room)]...)
	} else {
		q.reqOver = true
	}
	if status&tunnel.TDSStatusEOM == 0 {
		return
	}
	req, over := q.req, q.reqOver
	q.req, q.reqOver = nil, false
	p := &msPending{at: now}
	switch typ {
	case tunnel.TDSBatch:
		p.texts = []string{msBatchText(req)}
		if m := msUseRE.FindStringSubmatch(p.texts[0]); m != nil {
			p.useDB = m[1]
		}
	case tunnel.TDSRPC:
		p.texts = msRPCTexts(req, over)
	case tunnel.TDSTransMgr:
		if text, ok := msTransText(req); ok {
			p.texts = []string{text}
		}
	case tunnel.TDSBulk:
		p.texts = []string{"(bulk load data: rows not logged)"}
	default:
		return
	}
	q.pending = append(q.pending, p)
}

// close logs what was sent and never answered: the connection ended first.
func (q *msTracker) close(now time.Time) []queryEvent {
	q.mu.Lock()
	defer q.mu.Unlock()
	var out []queryEvent
	for _, p := range q.pending {
		out = append(out, q.events(p, now)...)
	}
	q.pending = nil
	return out
}

// msEnvMax is the longest ENVCHANGE token that names two databases.
const msEnvMax = 3 + 1 + 2*(1+2*128)

// databases returns the databases one packet of the server's reply says the
// connection moved to (ENVCHANGE). It is the server's own word, whatever
// statement caused it. Rows can hold any bytes, so a token counts only when its
// lengths add up and it names the database the connection was in.
func (q *msTracker) databases(status byte, payload []byte) []string {
	q.mu.Lock()
	defer q.mu.Unlock()
	b := append(q.seen, payload...)
	var out []string
	for i := 0; i+6 <= len(b); i++ {
		if b[i] != tunnel.TokenEnvChange || b[i+3] != 1 {
			continue
		}
		end := i + 3 + int(binary.LittleEndian.Uint16(b[i+1:]))
		old := i + 5 + 2*int(b[i+4])
		if end > len(b) || end <= len(q.seen) || old >= end || old+1+2*int(b[old]) != end {
			continue
		}
		now := q.db
		if q.moved != "" {
			now = q.moved
		}
		if from := tunnel.FromUCS2(b[old+1 : end]); now != "" && !strings.EqualFold(from, now) {
			continue
		}
		q.moved = tunnel.FromUCS2(b[i+5 : old])
		out = append(out, q.moved)
		i = end - 1
	}
	q.seen = append([]byte(nil), b[max(0, len(b)-msEnvMax):]...)
	if status&tunnel.TDSStatusEOM != 0 {
		q.seen = nil
	}
	return out
}

// events are a request's entries in the log, before its result is known.
func (q *msTracker) events(p *msPending, now time.Time) []queryEvent {
	var out []queryEvent
	for _, text := range p.texts {
		out = append(out, queryEvent{AtMs: p.at.Sub(q.start).Milliseconds(), Kind: "query", Text: maskQuery(text), Ms: now.Sub(p.at).Milliseconds(), Db: q.db})
	}
	return out
}

// server sees one packet of the server's reply; at its end it returns the
// events for the request it answered. Calls sent together are answered together:
// each is logged with the request's time and error, and without a row count,
// which would be one call's.
func (q *msTracker) server(status byte, payload []byte, now time.Time) []queryEvent {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.inReply {
		q.head, q.tail, q.inReply = nil, nil, true
	}
	if room := msReplyKeep - len(q.head); room > 0 {
		q.head = append(q.head, payload[:min(len(payload), room)]...)
	}
	q.tail = append(q.tail, payload...)
	if len(q.tail) > msReplyKeep {
		q.tail = append([]byte(nil), q.tail[len(q.tail)-msReplyKeep:]...)
	}
	if status&tunnel.TDSStatusEOM == 0 {
		return nil
	}
	q.inReply = false
	if len(q.pending) == 0 {
		return nil
	}
	p := q.pending[0]
	q.pending = q.pending[1:]
	events := q.events(p, now)
	var e queryEvent // the result
	done, rows, ok := msFinalDone(q.tail)
	failed := ok && done&(tunnel.DoneError|tunnel.DoneServerError) != 0
	if len(events) > 1 && !failed { // an earlier call's error is not in the last DONE
		_, atHead := msFindError(q.head)
		_, atTail := msFindError(q.tail)
		failed = atHead || atTail
	}
	switch {
	case p.cancelled || (ok && done&tunnel.DoneAttn != 0):
		e.Error = "cancelled"
	case failed:
		e.Error = "the statement failed"
		if se, found := msFindError(q.head); found {
			e.Error, e.Code = se.Msg, msCode(se.Number)
		} else if se, found := msFindError(q.tail); found {
			e.Error, e.Code = se.Msg, msCode(se.Number)
		}
	case ok && done&tunnel.DoneCount != 0 && len(events) == 1:
		n := int64(rows)
		e.Rows = &n
	}
	switch {
	case q.moved != "":
		q.db, q.moved = q.moved, ""
	case e.Error == "" && p.useDB != "":
		q.db = p.useDB
	}
	for i := range events {
		events[i].Error, events[i].Code, events[i].Rows = e.Error, e.Code, e.Rows
	}
	return events
}

func msCode(n uint32) string { return strconv.FormatUint(uint64(n), 10) }

// msFinalDone reads the DONE token a reply ends with. A procedure's reply
// (sp_executesql and the like) ends with DONEPROC, which counts nothing; the
// rows are in the DONEINPROC before it (and its RETURNSTATUS).
func msFinalDone(tail []byte) (status uint16, rows uint64, ok bool) {
	done := func(at int) (uint16, uint64, bool) {
		if at < 0 || at+13 > len(tail) {
			return 0, 0, false
		}
		d := tail[at:]
		if d[0] != tunnel.TokenDone && d[0] != tunnel.TokenDoneProc && d[0] != tunnel.TokenDoneInProc {
			return 0, 0, false
		}
		return binary.LittleEndian.Uint16(d[1:]), binary.LittleEndian.Uint64(d[5:]), true
	}
	at := len(tail) - 13
	status, rows, ok = done(at)
	if !ok || tail[at] != tunnel.TokenDoneProc || status&tunnel.DoneCount != 0 {
		return status, rows, ok
	}
	if at >= 5 && tail[at-5] == 0x79 { // RETURNSTATUS
		at -= 5
	}
	if inner, n, found := done(at - 13); found && inner&tunnel.DoneCount != 0 {
		return status | tunnel.DoneCount, n, true
	}
	return status, rows, ok
}

// msFindError finds the first ERROR token in a piece of a reply. Rows can hold
// any bytes, so a candidate counts only when its lengths add up exactly.
func msFindError(b []byte) (tunnel.TDSServerError, bool) {
	for i := 0; i+3 < len(b); i++ {
		if b[i] != tunnel.TokenError {
			continue
		}
		n := int(binary.LittleEndian.Uint16(b[i+1:]))
		if n < 15 || i+3+n > len(b) {
			continue
		}
		body := b[i+3 : i+3+n]
		e, ok := tunnel.ParseErrorToken(body)
		if !ok || e.Class < 11 {
			continue
		}
		at := 8 + 2*int(binary.LittleEndian.Uint16(body[6:]))
		if at >= len(body) {
			continue
		}
		at += 1 + 2*int(body[at]) // server name
		if at >= len(body) {
			continue
		}
		at += 1 + 2*int(body[at]) // procedure name
		if at+4 == len(body) {
			return e, true
		}
	}
	return tunnel.TDSServerError{}, false
}

// msSkipHeaders skips a request's ALL_HEADERS (TDS 7.2 and later).
func msSkipHeaders(b []byte) []byte {
	if len(b) < 4 {
		return b
	}
	total := int(binary.LittleEndian.Uint32(b))
	if total < 4 || total > len(b) || total > 1024 {
		return b
	}
	return b[total:]
}

func msBatchText(b []byte) string {
	b = msSkipHeaders(b)
	return strings.TrimSpace(tunnel.FromUCS2(b[:len(b)&^1]))
}

// msTransText names a transaction manager request.
func msTransText(b []byte) (string, bool) {
	b = msSkipHeaders(b)
	if len(b) < 2 {
		return "", false
	}
	switch binary.LittleEndian.Uint16(b) {
	case 5:
		return "BEGIN TRANSACTION", true
	case 7:
		return "COMMIT TRANSACTION", true
	case 8:
		return "ROLLBACK TRANSACTION", true
	case 9:
		return "SAVE TRANSACTION", true
	}
	return "", false
}
