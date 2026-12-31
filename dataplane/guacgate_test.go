package main

import (
	"strconv"
	"strings"
	"testing"
)

func keyMsg(keysym int, down bool) []byte {
	d := "0"
	if down {
		d = "1"
	}
	return encodeInstruction("key", strconv.Itoa(keysym), d)
}

// typeText sends each character as a key press and returns what reaches guacd and the notices.
func typeText(k *guacCmdGate, s string) (string, []string) {
	var fwd strings.Builder
	var notes []string
	for _, c := range s {
		sym := int(c)
		if c == '\r' {
			sym = ksReturn
		}
		for _, down := range []bool{true, false} {
			out, n := k.process(keyMsg(sym, down))
			fwd.Write(out)
			notes = append(notes, n...)
		}
	}
	return fwd.String(), notes
}

func TestBrowserSSHGateSwallowsARefusedEnterAndSendsCtrlC(t *testing.T) {
	k := newGuacCmdGate(deny("rm"))
	fwd, notes := typeText(k, "ls\r")
	if strings.Count(fwd, string(keyMsg(ksReturn, true))) != 1 || len(notes) != 0 {
		t.Fatalf("an allowed line: %q %v", fwd, notes)
	}
	fwd, notes = typeText(k, "rm -rf /\r")
	if strings.Contains(fwd, string(keyMsg(ksReturn, true))) || strings.Contains(fwd, string(keyMsg(ksReturn, false))) {
		t.Fatalf("the Enter of a refused line reached guacd: %q", fwd)
	}
	if !strings.Contains(fwd, string(keyMsg(ksControlL, true))+string(keyMsg('c', true))) || len(notes) != 1 || !strings.Contains(notes[0], "Command refused") {
		t.Fatalf("Ctrl-C or the notice is missing: %q %v", fwd, notes)
	}
	// The next line is clean again.
	if fwd, notes = typeText(k, "pwd\r"); !strings.Contains(fwd, string(keyMsg(ksReturn, true))) || len(notes) != 0 {
		t.Fatalf("after a refusal: %q %v", fwd, notes)
	}
}

func TestBrowserSSHGateFollowsBackspaceAndControlKeys(t *testing.T) {
	k := newGuacCmdGate(deny("rm"))
	// "rmx" then BackSpace is "rm".
	for _, m := range [][]byte{keyMsg('r', true), keyMsg('m', true), keyMsg('x', true), keyMsg(ksBackspace, true), keyMsg(ksBackspace, false)} {
		k.process(m)
	}
	if _, notes := k.process(keyMsg(ksReturn, true)); len(notes) != 1 {
		t.Fatalf("the backspace was not followed: %v", notes)
	}
	// Ctrl-U clears the line: "rm", Ctrl-U, "ls" is "ls".
	k = newGuacCmdGate(deny("rm"))
	for _, m := range [][]byte{keyMsg('r', true), keyMsg('m', true), keyMsg(ksControlL, true), keyMsg('u', true), keyMsg('u', false), keyMsg(ksControlL, false), keyMsg('l', true), keyMsg('s', true)} {
		k.process(m)
	}
	if _, notes := k.process(keyMsg(ksReturn, true)); len(notes) != 0 {
		t.Fatalf("Ctrl-U was not followed: %v", notes)
	}
}

func TestBrowserSSHGateDropsPastesWhileAListIsActive(t *testing.T) {
	k := newGuacCmdGate(deny("rm"))
	out, notes := k.process(encodeInstruction("clipboard", "5", "text/plain"))
	if len(out) != 0 || len(notes) != 1 {
		t.Fatalf("clipboard: %q %v", out, notes)
	}
	if out, _ = k.process(encodeInstruction("blob", "5", "cm0gLXJmIC8K")); len(out) != 0 {
		t.Fatalf("the pasted data got through: %q", out)
	}
	if out, _ = k.process(encodeInstruction("end", "5")); len(out) != 0 {
		t.Fatalf("the end of the pasted stream got through: %q", out)
	}
	// A different stream (a file upload) is not touched.
	if out, _ = k.process(encodeInstruction("blob", "9", "AAAA")); string(out) != string(encodeInstruction("blob", "9", "AAAA")) {
		t.Fatalf("another stream was dropped: %q", out)
	}
	// And after the paste's end the stream id is free again.
	if out, _ = k.process(encodeInstruction("blob", "5", "AAAA")); len(out) == 0 {
		t.Fatal("a later stream with the same id was dropped")
	}
}

func TestBrowserSSHGateLeavesFullScreenProgramsAlone(t *testing.T) {
	k := newGuacCmdGate(deny("rm"))
	k.setAlt(true)
	if fwd, notes := typeText(k, "rm\r"); len(notes) != 0 || !strings.Contains(fwd, string(keyMsg(ksReturn, true))) {
		t.Fatalf("typing in a full-screen program: %q %v", fwd, notes)
	}
	k.setAlt(false)
	if _, notes := typeText(k, "rm\r"); len(notes) != 1 {
		t.Fatalf("the shell is back: %v", notes)
	}
}

func TestBrowserSSHGatePassesOtherInstructionsUntouched(t *testing.T) {
	k := newGuacCmdGate(allow("ls"))
	for _, m := range [][]byte{encodeInstruction("mouse", "10", "20", "0", "0"), encodeInstruction("size", "800", "600"), encodeInstruction("sync", "123")} {
		if out, notes := k.process(m); string(out) != string(m) || len(notes) != 0 {
			t.Fatalf("%q was changed: %q %v", m, out, notes)
		}
	}
}

// Keys count wherever in a message they are, and pipes are text streams like the clipboard.
func TestBrowserSSHGateReadsWholeMessages(t *testing.T) {
	k := newGuacCmdGate(deny("rm"))
	msg := "3.nop;" + string(keyMsg('r', true)) + string(keyMsg('m', true)) + "4.sync,1.1;" + string(keyMsg(ksReturn, true))
	out, notes := k.process([]byte(msg))
	if strings.Contains(string(out), string(keyMsg(ksReturn, true))) || len(notes) != 1 {
		t.Fatalf("a refused line in a mixed message: %q %v", out, notes)
	}
	if !strings.HasPrefix(string(out), "3.nop;") || !strings.Contains(string(out), "4.sync,1.1;") {
		t.Fatalf("the other instructions are gone: %q", out)
	}
	if out, notes = k.process(encodeInstruction("pipe", "3", "text/plain", "STDIN")); len(out) != 0 || len(notes) != 1 {
		t.Fatalf("pipe: %q %v", out, notes)
	}
	if out, _ = k.process([]byte("3.nop;3.ke")); len(out) != 0 {
		t.Fatalf("part of an unreadable message: %q", out)
	}
}

// typeSyms presses and releases keys as given: +k down, -k up.
func typeSyms(k *guacCmdGate, syms ...int) (string, []string) {
	var fwd strings.Builder
	var notes []string
	for _, s := range syms {
		out, n := k.process(keyMsg(max(s, -s), s > 0))
		fwd.Write(out)
		notes = append(notes, n...)
	}
	return fwd.String(), notes
}

// What the terminal types, the gate must read: each of these ran a refused line unseen.
func TestBrowserSSHGateReadsKeysAsTheTerminalDoes(t *testing.T) {
	const ctrlR, altL, metaL, f1 = 0xffe4, 0xffe9, 0xffe7, 0xffbe
	for name, before := range map[string][]int{
		"both Ctrl keys, one let go":             {ksControlL, ctrlR, -ctrlR},
		"a Ctrl whose release came once":         {ksControlL, ksControlL, -ksControlL},
		"Ctrl with a key that then does nothing": {ksControlL, '9', -'9', -ksControlL},
		"an F key first":                         {f1, -f1},
		"Alt let go again":                       {altL, -altL},
	} {
		k := newGuacCmdGate(deny("rm"))
		typeSyms(k, before...)
		if _, notes := typeText(k, "rm x\r"); len(notes) != 1 {
			t.Errorf("%s: the line was not refused: %v", name, notes)
		}
	}
	// The number pad types too, and a keysym is cut to 16 bits.
	k := newGuacCmdGate(deny("mkfs.4"))
	typeText(k, "mkfs")
	typeSyms(k, 0xffae, 0xffb4)
	if _, notes := typeText(k, " x\r"); len(notes) != 1 {
		t.Errorf("the number pad was not read: %v", notes)
	}
	for name, enter := range map[string]int{"keypad Enter": ksKPEnter, "a control character as a key": 13, "the same as Unicode": 0x100000d} {
		k = newGuacCmdGate(deny("rm"))
		typeText(k, "rm x")
		if fwd, notes := typeSyms(k, enter, -enter); len(notes) != 1 || strings.Contains(fwd, string(keyMsg(enter, true))) {
			t.Errorf("%s ran the line: %q %v", name, fwd, notes)
		}
	}
	// Ctrl+J and Ctrl+M are Enter, Ctrl+Enter is nothing, Alt+Enter is Escape and Enter.
	for name, keys := range map[string][]int{"Ctrl+J": {ksControlL, 'j'}, "Ctrl+M": {ksControlL, 'M'}, "Ctrl+Enter, then Enter": {ksControlL, ksReturn, -ksReturn, -ksControlL, ksReturn}, "Alt+Enter": {altL, ksReturn}, "Escape, then Enter": {0xff1b, -0xff1b, ksReturn}} {
		k = newGuacCmdGate(deny("rm"))
		typeText(k, "rm x")
		if _, notes := typeSyms(k, keys...); len(notes) != 1 {
			t.Errorf("%s ran the line: %v", name, notes)
		}
	}
	// The terminal's own pastes.
	for name, keys := range map[string][]int{"Ctrl+Shift+V": {ksControlL, 'V', -'V'}, "Cmd+V": {metaL, 'v', -'v'}} {
		k = newGuacCmdGate(deny("rm"))
		if fwd, notes := typeSyms(k, keys...); strings.Count(fwd, ";") != 1 || len(notes) != 1 {
			t.Errorf("%s got through: %q %v", name, fwd, notes)
		}
	}
	for in, want := range map[string]string{"4": "0", "2": "0", "5": "1", "1": "1", "8": "8"} {
		if out, _ := k.process(encodeInstruction("mouse", "10", "20", in)); string(out) != string(encodeInstruction("mouse", "10", "20", want)) {
			t.Errorf("mouse buttons %s: %q", in, out)
		}
	}
	// After a refusal Ctrl counts as released, as for the terminal.
	k = newGuacCmdGate(deny("rm"))
	typeText(k, "rm x")
	typeSyms(k, ksControlL, 'j')
	if _, notes := typeText(k, "rm y\r"); len(notes) != 1 {
		t.Errorf("the line after a refused one: %v", notes)
	}
}

func TestBrowserSSHGateKnowsModifiedCursorKeysMove(t *testing.T) {
	for _, mod := range []int{ksControlL, 0xffe9, 0xffe1} {
		for _, key := range []int{0xff51, 0xff50, 0xff57, 0xffff, 0xff09} {
			k := newGuacCmdGate(allow("ls"))
			typeText(k, "ls")
			typeSyms(k, mod, key, -key, -mod)
			if _, notes := typeText(k, "\r"); len(notes) != 1 {
				t.Errorf("modifier %x, key %x: %v", mod, key, notes)
			}
		}
	}
	// Ctrl+Left, then Ctrl+U: what is behind the cursor stays.
	k := newGuacCmdGate(deny("rm"))
	typeText(k, "rm x")
	typeSyms(k, ksControlL, 0xff50, -0xff50, 'u', -'u', -ksControlL)
	if _, notes := typeText(k, "\r"); len(notes) != 1 {
		t.Errorf("Ctrl+Home, Ctrl+U: %v", notes)
	}
}
