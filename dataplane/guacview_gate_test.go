package main

import (
	"strings"
	"testing"
)

func TestSplitInstructions(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{"4.sync,13.1234567890123;", "sync"},
		{"3.key,5.65507,1.1;", "key"},
		{"5.mouse,3.100,3.200,1.1;", "mouse"},
		{"3.nop;", "nop"},
		{"4.size,1.0,4.1024,3.768;", "size"},
		{"", ""},
		{"0.,4.ping,13.1234567890123;", ""}, // the tunnel's own ping has an empty opcode
		{"4.file,1.0,10.text/plain,5.çığ.t;", "file"},
		{"3.key,5.65507,1.1;3.key,5.65507,1.0;5.mouse,1.1,1.2,1.0;", "key key mouse"},
	} {
		insts, err := splitInstructions([]byte(tc.raw))
		var ops []string
		raw := ""
		for _, in := range insts {
			ops = append(ops, in.op)
			raw += string(in.raw)
		}
		if err != nil || strings.Join(ops, " ") != tc.want || raw != tc.raw {
			t.Errorf("splitInstructions(%q) = %q (%q), %v", tc.raw, ops, raw, err)
		}
	}
	for _, raw := range []string{
		"notalength.x;",
		"9.sync,1.1;",      // prefix longer than the value
		"3.nop",            // not finished
		"3.nop;3.key,2.65", // whole, then not finished
		"3.nop;;",
		"+3.nop;",
		" 3.nop;",
		"4294967299.nop;",
		"4.nop\x00;",
		"3.n\xffp;",
		"3.key,6. 65293,1.1;",
		"3.key,10.4295032589,1.1;",
		"3.key,5.65293,2.01;",
		"3.key,5.65293;",
	} {
		if insts, err := splitInstructions([]byte(raw)); err == nil {
			t.Errorf("splitInstructions(%q) = %v, want an error", raw, insts)
		}
	}
}

// The rules hold for every instruction of a message, not for the message as a whole.
func TestEachInstructionOfAMessageIsJudged(t *testing.T) {
	const sync, key, mouse = "4.sync,1.1;", "3.key,2.65,1.1;", "5.mouse,1.1,1.2,1.0;"
	for _, tc := range []struct{ name, got, want string }{
		{"a watching viewer", string(viewerMessage([]byte(sync+key+"3.nop;"+mouse), false)), sync + "3.nop;"},
		{"a viewer in control", string(viewerMessage([]byte(sync+key+mouse), true)), sync + key + mouse},
		{"a user whose input is held", string(vendorMessage([]byte("3.nop;"+key+sync+mouse), false)), "3.nop;" + sync},
		{"a user", string(vendorMessage([]byte("3.nop;"+key+sync+mouse), true)), "3.nop;" + key + sync + mouse},
		{"nothing of an unreadable message", string(vendorMessage([]byte(sync+key+"3.no"), true)), ""},
	} {
		if tc.got != tc.want {
			t.Errorf("%s: %q, want %q", tc.name, tc.got, tc.want)
		}
	}
}

// A watching admin holds no control, and guacd disconnects a user it hears nothing
// from within 15 s. So the sync echo has to pass while input does not: gating the
// whole upstream direction killed the view seconds after it opened, and opening the
// direction entirely would let a spectator drive the vendor's session.
func TestViewerMayForward(t *testing.T) {
	const watching, controlling = false, true

	for _, op := range []string{"sync", "nop"} {
		if !viewerMayForward(op, watching) {
			t.Errorf("%q must pass for a watching viewer: guacd drops a silent user", op)
		}
	}
	for _, op := range []string{"key", "mouse", "size", "clipboard", "put", "ack", ""} {
		if viewerMayForward(op, watching) {
			t.Errorf("%q must NOT pass for a watching viewer: it would drive or mutate the shared session", op)
		}
		if !viewerMayForward(op, controlling) {
			t.Errorf("%q must pass once the viewer holds control", op)
		}
	}
}
