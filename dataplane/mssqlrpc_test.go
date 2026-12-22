package main

import (
	"bytes"
	"encoding/binary"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// msParamOf is a parameter without a name: its type, then its value.
func msParamOf(b ...byte) []byte { return append([]byte{0, 0}, b...) }

func msRPCBatch(sep byte, calls ...[]byte) []byte {
	out := append([]byte(nil), calls[0]...)
	for _, c := range calls[1:] {
		out = append(append(out, sep), c[len(msHeaders()):]...)
	}
	return out
}

func TestMsRPCEveryCallIsLogged(t *testing.T) {
	stmt := func(s string, params ...[]byte) []byte {
		return rpc(10, append([][]byte{nvarcharParam("", s, true)}, params...)...)
	}
	coll := []byte{9, 4, 0xD0, 0, 0x34}
	cat := func(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
	table := cat([]byte{0xF3, 0}, []byte{3}, tunnel.UCS2("dbo"), []byte{2}, tunnel.UCS2("tt"),
		[]byte{2, 0}, // two columns
		[]byte{0, 0, 0, 0, 1, 0, 0x26, 4, 0}, []byte{0, 0, 0, 0, 1, 0, 0xE7, 20, 0}, coll, []byte{0},
		[]byte{0x10, 1, 0, 1, 0, 1}, []byte{0}, // ordered by the first
		[]byte{1, 4, 1, 0, 0, 0, 2, 0, 'x', 0}, []byte{1, 0, 0xFF, 0xFF}, []byte{0}) // two rows
	// One parameter of each kind before the next call, which is found after all.
	for name, param := range map[string][]byte{
		"int":              intParam(7),
		"null int":         msParamOf(0x26, 4, 0),
		"fixed int":        msParamOf(0x38, 1, 0, 0, 0),
		"bigint":           msParamOf(0x7F, 1, 2, 3, 4, 5, 6, 7, 8),
		"decimal":          msParamOf(0x6C, 17, 18, 2, 5, 1, 1, 0, 0, 0),
		"date":             msParamOf(0x28, 3, 1, 2, 3),
		"datetime2":        msParamOf(0x2A, 7, 8, 1, 2, 3, 4, 5, 6, 7, 8),
		"uniqueidentifier": msParamOf(append([]byte{0x24, 16, 16}, make([]byte, 16)...)...),
		"nvarchar":         nvarcharParam("@p", "v", false),
		"nvarchar(max)":    nvarcharParam("@p", "v", true),
		"varbinary":        msParamOf(0xA5, 8, 0, 2, 0, 0xFF, 0xFF),
		"null varbinary":   msParamOf(0xA5, 8, 0, 0xFF, 0xFF),
		"null max":         msParamOf(append([]byte{0xA5, 0xFF, 0xFF}, bytes.Repeat([]byte{0xFF}, 8)...)...),
		"text":             msParamOf(cat([]byte{0x23, 9, 0, 0, 0}, coll, []byte{2, 0, 0, 0, 'a', 0xFF})...),
		"sql_variant":      msParamOf(0x62, 0x49, 0x1F, 0, 0, 6, 0, 0, 0, 0x38, 0, 1, 0, 0, 0),
		"xml":              msParamOf(0xF1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0xFF, 0xFF, 0, 0, 0, 0),
		"table":            msParamOf(table...),
		"null table":       msParamOf(0xF3, 0, 0, 0, 0xFF, 0xFF, 0, 0),
		"encrypted": append([]byte{0, 8, 0xA5, 4, 0, 1, 0, 0xFF, 0x26, 4, 2, 1},
			make([]byte, 4+4+4+8+1)...),
	} {
		got := msRPCTexts(msRPCBatch(msRPCNext, stmt("SELECT 1", param), stmt("DELETE t"), rpc(15, intParam(1)), rpc(12, intParam(3), param), stmt("SELECT 2")), false)
		if want := []string{"SELECT 1", "DELETE t", "EXEC sp_execute (a prepared statement)", "SELECT 2"}; !slices.Equal(got, want) {
			t.Errorf("%s: %q", name, got)
		}
	}
	if got := msRPCTexts(msRPCBatch(msRPCNextSkip, stmt("SELECT 1"), stmt("SELECT 2")), false); len(got) != 2 {
		t.Errorf("calls not to be run: %q", got)
	}

	// By name, as some drivers call them.
	named := func(proc string, params ...[]byte) []byte {
		b := binary.LittleEndian.AppendUint16(msHeaders(), uint16(len(proc)))
		return append(append(b, tunnel.UCS2(proc)...), append([]byte{0, 0}, cat(params...)...)...)
	}
	got := msRPCTexts(msRPCBatch(msRPCNext, named("sys.sp_executesql", nvarcharParam("", "SELECT 3", false)), named("dbo.pay", intParam(1))), false)
	if !slices.Equal(got, []string{"SELECT 3", "EXEC dbo.pay"}) {
		t.Errorf("by name: %q", got)
	}

	// What can't be read says so.
	got = msRPCTexts(stmt("SELECT 1", msParamOf(0x99, 1, 2)), false)
	if len(got) != 2 || got[0] != "SELECT 1" || !strings.Contains(got[1], "could not be read") {
		t.Errorf("an unknown type: %q", got)
	}
	long := stmt("SELECT 1", nvarcharParam("@p", "a long value", false))
	got = msRPCTexts(long[:len(long)-4], true)
	if len(got) != 2 || !strings.Contains(got[1], "too long") {
		t.Errorf("cut: %q", got)
	}
	many := bytes.Repeat(append(append([]byte(nil), rpc(12)[len(msHeaders()):]...), msRPCNext), 5000)
	if got = msRPCTexts(append(msHeaders(), many...), false); len(got) != msMaxCalls+1 {
		t.Errorf("%d entries for 5000 calls", len(got))
	}
	for n := range long { // never beyond the end
		msRPCTexts(long[:n], n%2 == 0)
	}
}

func TestMsTrackerBatchedCalls(t *testing.T) {
	now := time.Now()
	q := newMsTracker(now, "crm")
	eom := byte(tunnel.TDSStatusEOM)
	req := msRPCBatch(msRPCNext, rpc(10, nvarcharParam("", "INSERT a VALUES (1)", true)), rpc(10, nvarcharParam("", "DELETE b", true)))
	q.client(tunnel.TDSRPC, eom, req, now)
	ok := doneToken(tunnel.TokenDoneProc, tunnel.DoneCount, 1)
	ev := q.server(eom, append(slices.Clone(ok), ok...), now)
	if len(ev) != 2 || ev[0].Text != "INSERT a VALUES (1)" || ev[1].Text != "DELETE b" || ev[0].Rows != nil || ev[1].Rows != nil || ev[1].Error != "" {
		t.Fatalf("%+v", ev)
	}
	// The first call fails, the last does not: the failure is not lost.
	q.client(tunnel.TDSRPC, eom, req, now)
	ev = q.server(eom, append(tunnel.TDSErrorToken(547, 1, 16, "conflict", "db1"), ok...), now)
	if len(ev) != 2 || ev[0].Error != "conflict" || ev[1].Code != "547" {
		t.Fatalf("%+v", ev)
	}
	q.client(tunnel.TDSRPC, eom, req, now)
	if ev = q.close(now); len(ev) != 2 {
		t.Fatalf("never answered: %+v", ev)
	}
}
