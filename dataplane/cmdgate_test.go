package main

import (
	"strings"
	"testing"
	"time"
)

// type feeds the keys to the gate and returns what is forwarded and what was refused.
func typeKeys(g *cmdGate, parts ...string) (string, []string) {
	var fwd strings.Builder
	var refused []string
	for _, p := range parts {
		out, why := g.filter([]byte(p))
		fwd.Write(out)
		refused = append(refused, why...)
	}
	return fwd.String(), refused
}

func TestGateLetsAnAllowedLineRunAndHoldsBackARefusedOne(t *testing.T) {
	g := newCmdGate(allow("ls", "systemctl status *"))
	fwd, refused := typeKeys(g, "ls -la\r")
	if fwd != "ls -la\r" || len(refused) != 0 {
		t.Fatalf("allowed line: forwarded %q refused %v", fwd, refused)
	}
	fwd, refused = typeKeys(g, "rm -rf /\r")
	if fwd != "rm -rf /\x03" || len(refused) != 1 {
		t.Fatalf("refused line: forwarded %q refused %v (the Enter must become Ctrl-C)", fwd, refused)
	}
	// The next line starts clean.
	if fwd, refused = typeKeys(g, "systemctl status nginx\r"); fwd != "systemctl status nginx\r" || len(refused) != 0 {
		t.Fatalf("after a refusal: %q %v", fwd, refused)
	}
}

func TestGateFollowsEditingKeys(t *testing.T) {
	g := newCmdGate(deny("rm"))
	// Backspace: typed "rmx", deleted x, so the line is rm.
	if _, refused := typeKeys(g, "rmx\x7f\r"); len(refused) != 1 {
		t.Fatalf("backspace was not followed: %v", refused)
	}
	// Ctrl-U clears, so what was typed before it is not the line.
	if fwd, refused := typeKeys(g, "rm\x15ls\r"); len(refused) != 0 || !strings.HasSuffix(fwd, "ls\r") {
		t.Fatalf("Ctrl-U: %q %v", fwd, refused)
	}
	// Ctrl-W removes the last word.
	if _, refused := typeKeys(g, "ls rm\x17\r"); len(refused) != 0 {
		t.Fatalf("Ctrl-W: %v", refused)
	}
	// Ctrl-C discards the line.
	if _, refused := typeKeys(g, "rm\x03ls\r"); len(refused) != 0 {
		t.Fatalf("Ctrl-C: %v", refused)
	}
}

func TestGateUncertainLinesAreRefusedByAnAllowListNotADenyList(t *testing.T) {
	up := "\x1b[A" // history recall
	a := newCmdGate(allow("ls"))
	if _, refused := typeKeys(a, "ls"+up+"\r"); len(refused) != 1 {
		t.Fatalf("an allow list let an unverifiable line run: %v", refused)
	}
	d := newCmdGate(deny("rm"))
	if _, refused := typeKeys(d, "ls"+up+"\r"); len(refused) != 0 {
		t.Fatalf("a deny list refused a history recall: %v", refused)
	}
	// Completing the command word is uncertain; completing an argument is not.
	a = newCmdGate(allow("ls *"))
	if _, refused := typeKeys(a, "l\t\r"); len(refused) != 1 {
		t.Fatalf("a completed command word: %v", refused)
	}
	a = newCmdGate(allow("ls *"))
	if _, refused := typeKeys(a, "ls /va\t\r"); len(refused) != 0 {
		t.Fatalf("a completed argument was refused: %v", refused)
	}
	// The next line is certain again.
	a = newCmdGate(allow("ls"))
	if _, refused := typeKeys(a, "ls"+up+"\r", "ls\r"); len(refused) != 1 {
		t.Fatalf("uncertainty leaked into the next line: %v", refused)
	}
}

func TestGatePassesKeysToFullScreenProgramsAndPastedText(t *testing.T) {
	g := newCmdGate(deny("rm"))
	g.shown([]byte("\x1b[?1049h")) // vim opens
	if fwd, refused := typeKeys(g, "rm everything\r"); fwd != "rm everything\r" || len(refused) != 0 {
		t.Fatalf("typing inside a full-screen program: %q %v", fwd, refused)
	}
	g.shown([]byte("\x1b[?1049l$ "))
	if _, refused := typeKeys(g, "rm x\r"); len(refused) != 1 {
		t.Fatal("the shell is back, the gate must be too")
	}
	// A bracketed paste holds the newline until the paste ends; the line is then checked once.
	g = newCmdGate(deny("rm"))
	if _, refused := typeKeys(g, "\x1b[200~rm -rf x\r\x1b[201~\r"); len(refused) != 1 {
		t.Fatalf("a pasted refused line: %v", refused)
	}
}

func TestGateHandlesSeveralLinesInOneRead(t *testing.T) {
	g := newCmdGate(deny("rm"))
	fwd, refused := typeKeys(g, "ls\rrm x\rpwd\r")
	if fwd != "ls\rrm x\x03pwd\r" || len(refused) != 1 {
		t.Fatalf("pasted lines: %q %v", fwd, refused)
	}
}

func TestGateCountsMultiByteCharactersOnce(t *testing.T) {
	g := newCmdGate(deny("rm"))
	if _, refused := typeKeys(g, "ö\x7frm\r"); len(refused) != 1 {
		t.Fatalf("a multi-byte backspace: %v", refused)
	}
}

func TestCheckArgvMatchesWordsAsTheyAre(t *testing.T) {
	d := deny("FLUSHALL", "CONFIG SET *")
	for _, c := range []struct {
		argv []string
		ok   bool
	}{
		{[]string{"GET", "k"}, true},
		{[]string{"flushall"}, false},
		{[]string{"CONFIG", "SET", "maxmemory", "1"}, false},
		{[]string{"CONFIG", "GET", "maxmemory"}, true},
		{[]string{"SET", "k", "a;rm|b"}, true}, // ; and | are data in a Redis value
	} {
		if ok, why := d.CheckArgv(c.argv); ok != c.ok {
			t.Errorf("deny %v: got %v (%s)", c.argv, ok, why)
		}
	}
	a := allow("GET", "SET", "KEYS *")
	for _, c := range []struct {
		argv []string
		ok   bool
	}{{[]string{"get", "k"}, true}, {[]string{"DEL", "k"}, false}, {[]string{"KEYS", "user:*"}, true}, {nil, true}} {
		if ok, why := a.CheckArgv(c.argv); ok != c.ok {
			t.Errorf("allow %v: got %v (%s)", c.argv, ok, why)
		}
	}
}

// A password typed at sudo's question is no command: it goes through and is never told to anyone.
func TestGateLeavesAPasswordAlone(t *testing.T) {
	ask := func(prompt string) (*cmdGate, *time.Time) {
		g, now := newCmdGate(allow("sudo", "ls")), time.Now()
		g.now = func() time.Time { return now }
		g.shown([]byte("\x1b[?2004h$ "))
		if _, refused := typeKeys(g, "sudo ls\r"); len(refused) != 0 {
			t.Fatal(refused)
		}
		g.shown([]byte("sudo ls\r\n\x1b[?2004l\r" + prompt))
		return g, &now
	}
	g, now := ask("[sudo] password for ada: ")
	typeKeys(g, "hunter2")
	*now = now.Add(time.Second)
	if fwd, refused := typeKeys(g, "\r"); fwd != "\r" || len(refused) != 0 {
		t.Errorf("a password: %q %v", fwd, refused)
	}
	if _, refused := typeKeys(g, "rm x\r"); len(refused) != 1 {
		t.Error("the line after it went unchecked")
	}
	// sudo may show a star for each key.
	g, now = ask("Password: ")
	typeKeys(g, "hun")
	g.shown([]byte("***"))
	*now = now.Add(time.Second)
	if _, refused := typeKeys(g, "\r"); len(refused) != 0 {
		t.Errorf("a password shown as stars: %v", refused)
	}
	// What is shown as it is typed is not a password, nor is what came with its Enter.
	g, now = ask("password: ")
	typeKeys(g, "rm x #password:")
	g.shown([]byte("rm x #password:"))
	*now = now.Add(time.Second)
	if _, refused := typeKeys(g, "\r"); len(refused) != 1 {
		t.Error("a command shown after a false question ran")
	}
	g, _ = ask("password: ")
	_, refused := typeKeys(g, "hunter2\r")
	if len(refused) != 1 || strings.Contains(refused[0], "hunter2") {
		t.Errorf("at once: %v", refused)
	}
	// No refusal of an allow list repeats what was typed.
	for _, line := range []string{"hunter2\r", "hunt=er2\r", "$hunter2\r", "sudo -hunter2\r", "ls; hunter2\r"} {
		if _, refused := typeKeys(newCmdGate(allow("ls")), line); len(refused) != 1 || strings.Contains(refused[0], "unter2") || strings.Contains(refused[0], "er2") {
			t.Errorf("%q: %v", line, refused)
		}
	}
}

func TestGateKeysAProgramMayHaveRead(t *testing.T) {
	const on, off = "\x1b[?2004h", "\x1b[?2004l"
	// "ls " went to a pager; the shell got "rm x".
	for name, p := range map[string]*CommandPolicy{"allow": allow("ls"), "deny": deny("rm")} {
		g := newCmdGate(p)
		g.shown([]byte(on + "$ "))
		typeKeys(g, "ls\r")
		g.shown([]byte("ls\r\n" + off + "--More--"))
		typeKeys(g, "ls")
		g.shown([]byte("\r\n" + on + "$ "))
		typeKeys(g, "rm x")
		g.shown([]byte("rm x"))
		if _, refused := typeKeys(g, "\r"); len(refused) != 1 {
			t.Errorf("%s: %v", name, refused)
		}
	}
	// Typed ahead and shown by the shell: nothing else had it.
	g := newCmdGate(allow("ls"))
	typeKeys(g, "ls -")
	g.shown([]byte(on + "$ "))
	g.shown([]byte("ls -"))
	if _, refused := typeKeys(g, "l", "\r"); len(refused) != 0 {
		t.Errorf("typed ahead: %v", refused)
	}
	// Stopped with Ctrl-Z on a server whose shell does not mark its prompt.
	g = newCmdGate(deny("rm"))
	if _, refused := typeKeys(g, "x\x1arm x\r"); len(refused) != 1 {
		t.Error("after Ctrl-Z")
	}
}

func TestGatePasteMarksAndLinesPutAside(t *testing.T) {
	// A paste mark while a command runs opens no paste.
	g := newCmdGate(allow("ls"))
	g.shown([]byte("\x1b[?2004h$ "))
	typeKeys(g, "ls\r")
	g.shown([]byte("\x1b[?2004l"))
	typeKeys(g, "\x1b[200~")
	g.shown([]byte("\x1b[?2004h$ "))
	if _, refused := typeKeys(g, "rm x\r"); len(refused) != 1 {
		t.Error("an open paste mark let a line through")
	}
	// zsh: a line put aside comes back on the next prompt, after a refusal too.
	for _, aside := range []string{"\x1bq", "\x1bQ", "\x11"} {
		g, now := newCmdGate(allow("ls")), time.Now()
		g.now = func() time.Time { return now }
		for i, step := range []struct {
			keys    string
			refused int
		}{{"rm x" + aside + "ls\r", 1}, {"\r", 1}, {"\x15ls\r", 0}, {"\r", 1}, {"ls\r", 0}} {
			now = now.Add(2 * time.Second)
			if _, refused := typeKeys(g, step.keys); len(refused) != step.refused {
				t.Errorf("%q, step %d: %v", aside, i, refused)
			}
		}
		if _, refused := typeKeys(newCmdGate(allow("ls")), "rm x"+aside+"\x03", "\r"); len(refused) != 1 {
			t.Errorf("%q and Ctrl-C: %v", aside, refused)
		}
	}
	if _, refused := typeKeys(newCmdGate(deny("rm")), "rm x\x1ba"); len(refused) != 1 {
		t.Error("ESC a runs the line in zsh")
	}
}

// Ctrl-S leaves the question on the screen and Ctrl-Z goes back to the shell: what is typed then
// is a command nobody sees, not a password.
func TestGateChecksACommandBehindAFrozenPasswordPrompt(t *testing.T) {
	for _, keys := range [][]string{{"\x13", "\x1a", "rm x"}, {"\x1a", "rm x"}, {"rm x", "\x13"}, {"\x1c", "rm x"}} {
		g, now := newCmdGate(allow("sudo", "ls")), time.Now()
		g.now = func() time.Time { return now }
		g.shown([]byte("\x1b[?2004h$ "))
		typeKeys(g, "sudo ls\r")
		g.shown([]byte("sudo ls\r\n\x1b[?2004l\r[sudo] password for ada: "))
		for _, k := range keys {
			typeKeys(g, k)
			now = now.Add(time.Second)
		}
		if _, refused := typeKeys(g, "\r"); len(refused) != 1 {
			t.Errorf("%q: let through", keys)
		}
	}
}
