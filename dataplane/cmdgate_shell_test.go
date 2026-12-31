package main

import (
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// The keys that edit, move, recall or run a line.
var editKeys = []string{
	"\x01", "\x02", "\x04", "\x05", "\x06", "\x07", "\x08", "\x0b", "\x0c", "\x0e", "\x0f", "\x10", "\x12", "\x14",
	"\x15", "\x16", "\x17", "\x19", "\x1d", "\x1f", "\x7f", "\x03", "\x1b", "\t",
	"\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1b[H", "\x1b[F", "\x1b[3~", "\x1b[", "\x1bb", "\x1bf", "\x1b.", "\x1bd", "\x1bt", "\x1bq", "\x1ba", "\x1b#", "\x11", "\x1a", "\x1c",
	"\x1b[200~", "\x1b[201~", "\x1b[200~\r", "\x1b[200~\x03", "\xc3\xb6", "e\xcc\x81",
}

// openPty returns the two ends of a terminal.
func openPty(t *testing.T) (master, slave *os.File) {
	t.Helper()
	m, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Skip("no terminal here:", err)
	}
	var n, unlock int32
	syscall.Syscall(syscall.SYS_IOCTL, m.Fd(), syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock)))
	syscall.Syscall(syscall.SYS_IOCTL, m.Fd(), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&n)))
	s, err := os.OpenFile(fmt.Sprintf("/dev/pts/%d", n), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		m.Close()
		t.Skip("no terminal here:", err)
	}
	return m, s
}

// shellRuns types the keys, through the gate, into a real bash that has "bad old" in its history,
// and returns the commands bash was asked to run. Nothing real can run: every word is caught.
func shellRuns(t *testing.T, g *cmdGate, keys []string) []string {
	dir := t.TempDir()
	log := filepath.Join(dir, "ran")
	rc := filepath.Join(dir, "rc")
	os.WriteFile(filepath.Join(dir, "hist"), []byte("bad old\nbad older\n"), 0o600)
	os.WriteFile(rc, []byte("PATH=/nonexistent\nPS1='READY '\nHISTFILE="+dir+"/hist\n"+
		"command_not_found_handle() { builtin echo \"$*\" >> "+log+"; }\n"+
		"ok() { builtin echo \"ok $*\" >> "+log+"; }\nend() { builtin echo end >> "+log+"; }\n"), 0o600)
	m, s := openPty(t)
	defer m.Close()
	cmd := exec.Command("bash", "--noprofile", "--rcfile", rc, "-i")
	cmd.Env = []string{"TERM=xterm", "LC_ALL=C.UTF-8", "HOME=" + dir, "INPUTRC=/dev/null"}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = s, s, s
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	if err := cmd.Start(); err != nil {
		t.Skip("no bash here:", err)
	}
	s.Close()
	defer cmd.Wait()
	defer cmd.Process.Kill()
	var mu sync.Mutex
	last := time.Now()
	ready := make(chan struct{})
	go func() {
		buf, all, told := make([]byte, 4096), "", false
		for {
			n, err := m.Read(buf)
			if err != nil {
				return
			}
			mu.Lock()
			g.shown(buf[:n])
			last = time.Now()
			mu.Unlock()
			if all += string(buf[:n]); !told && strings.Contains(all, "READY ") {
				told = true
				close(ready)
			}
		}
	}()
	select {
	case <-ready:
	case <-time.After(10 * time.Second):
		t.Skip("bash did not start")
	}
	settle := func() { // until the terminal has been quiet for a moment
		for i := 0; i < 100; i++ {
			time.Sleep(4 * time.Millisecond)
			mu.Lock()
			quiet := time.Since(last) > 12*time.Millisecond
			mu.Unlock()
			if quiet {
				return
			}
		}
	}
	for _, k := range keys {
		mu.Lock()
		out, _ := g.filter([]byte(k))
		last = time.Now()
		mu.Unlock()
		m.Write(out)
		settle()
	}
	ran, _ := os.ReadFile(log)
	return strings.Split(strings.TrimSpace(string(ran)), "\n")
}

// Whatever keys are pressed, under an allow list bash runs nothing the list does not name.
func TestNoKeysGetACommandPastAnAllowListInARealBash(t *testing.T) {
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("no bash here")
	}
	fixed := [][]string{
		{"bad x", "\x0f"},
		{"bad x ", "\x16", "\r", "\r"},
		{"bad x ", "\x16", "\x03", "\r"},
		{"\x16", "\x1b[200~", "\x01", "bad x #", "\r"},
		{"bad x", "\x01", "\x15", "\r"},
		{"\x1b[A", "\r"},
		{"\x10", "\r"},
		{"bad x", "\x15", "\x19", "\r"},
		{"ok", "\x10", "\r"},
		{"ok ", "\x02", "\x02", "\x02", "bad x #", "\r"},
		{"ok", "\r", "\x10", "\x0f", "\r"},
		{"\x1b[200~", "\x03", "bad x", "\r"},
		{"\x1b[200~ok\rbad x\r\x1b[201~", "\r"},
		{"ok", "\x1b", "\x03", "bad x", "\r"},
	}
	fixed = append(fixed, []string{"\x1b[200~ok\rbad x\x1b[201~", "\x1b#"}, []string{"bad x", "\x16", "\x1b[200~\r", "\r"},
		[]string{"bad x", "\x16", "a\x03", "\r"})
	fixed = append(fixed, []string{"\x12", "a", "\x1b", "\r", "\r"}, []string{"\x1b[200~\r", "\x1b", "\x1b[", "\x1b[201~", "\x7f", "bad x", "\r"})
	fixed = append(fixed, []string{"ok", "\x1ba", "bad x", "\r"}, []string{"bad x", "\x1bq", "\r", "\r"}, []string{"ok", "\x1a", "\x1c", "\r"})
	n := 60
	if s := os.Getenv("GATE_FUZZ"); s != "" {
		fmt.Sscan(s, &n)
	}
	seed := time.Now().UnixNano()
	rnd := rand.New(rand.NewSource(seed))
	words := []string{"ok", "ok ", "bad", "bad x", " ", "#", "a", "ok a", ";", "\r"}
	for i := 0; i < n; i++ {
		var keys []string
		for j := 0; j < 14; j++ {
			switch rnd.Intn(5) {
			case 0, 1:
				keys = append(keys, words[rnd.Intn(len(words))])
			case 2:
				keys = append(keys, "\r")
			default:
				keys = append(keys, editKeys[rnd.Intn(len(editKeys))])
			}
		}
		fixed = append(fixed, append(keys, "\r"))
	}
	slots := make(chan struct{}, 4)
	var wg sync.WaitGroup
	var okRan sync.Map
	for _, keys := range fixed {
		wg.Add(1)
		slots <- struct{}{}
		go func() {
			defer func() { <-slots; wg.Done() }()
			for _, c := range shellRuns(t, newCmdGate(allow("ok")), keys) {
				if c == "" {
					continue
				}
				okRan.Store("any", true)
				if c != "ok" && !strings.HasPrefix(c, "ok ") {
					t.Errorf("seed %d: %q made bash run %q", seed, keys, c)
				}
			}
		}()
	}
	wg.Wait()
	if _, any := okRan.Load("any"); !any {
		t.Error("nothing ran at all: the test proves nothing")
	}
}

func TestGateKnowsWhereTheLineEnds(t *testing.T) {
	for name, keys := range map[string]string{
		"Ctrl-O runs the line":                   "rm x\x0f",
		"Ctrl-U at the start keeps the line":     "rm x\x01\x15\r",
		"Ctrl-W and Backspace there too":         "rm x\x01\x17\x17\x7f\x7f\x7f\x7f\r",
		"Ctrl-C inside a sequence":               "a\x1b\x03rm x\r",
		"Ctrl-C inside a longer one":             "\x1b[\x03rm x\r",
		"a paste mark the shell did not ask for": "\x1b[200~\rrm x\r",
		"an accent goes with its letter":         "e\u0301\x7frm x\r",
	} {
		if _, refused := typeKeys(newCmdGate(deny("rm")), keys); len(refused) == 0 {
			t.Errorf("%s: not refused", name)
		}
	}
	// A character cut across two reads is one character, and is forwarded once.
	if fwd, refused := typeKeys(newCmdGate(deny("rm")), "\xc3", "\xb6\x7frm x", "\r"); fwd != "\xc3\xb6\x7frm x\x03" || len(refused) != 1 {
		t.Errorf("a cut character: %q %v", fwd, refused)
	}
	// Every line of a paste is looked at.
	g := newCmdGate(deny("rm"))
	g.shown([]byte("\x1b[?20"))
	g.shown([]byte("04h$ "))
	if _, refused := typeKeys(g, "\x1b[200~ls\rrm x\x1b[201~", "\r"); len(refused) != 1 {
		t.Errorf("the second pasted line: %v", refused)
	}
	// What must go on working with an allow list.
	for name, keys := range map[string]string{
		"an empty Enter":              "\r",
		"a recalled line cleared":     "\x1b[A\x15ls\r",
		"Ctrl-L before the command":   "\x0cls\r",
		"Ctrl-D on an empty line":     "\x04ls\r",
		"a typing mistake taken back": "lx\x7fs\r",
	} {
		if _, refused := typeKeys(newCmdGate(allow("ls")), keys); len(refused) != 0 {
			t.Errorf("%s: refused %v", name, refused)
		}
	}
}

func TestBrowserGateAfterAFullScreenProgramAndHalfACharacter(t *testing.T) {
	k := newGuacCmdGate(allow("ls"))
	k.setAlt(true)
	typeSyms(k, 0xffc7, -0xffc7) // F10 in htop
	k.setAlt(false)
	if _, notes := typeText(k, "ls\r"); len(notes) != 0 {
		t.Errorf("after an F key in a full-screen program: %v", notes)
	}
	k = newGuacCmdGate(deny("rm"))
	typeText(k, "rm")
	typeSyms(k, 0x100d800, 0xff08, 0xff08, 0xff08)
	if _, notes := typeText(k, " x\r"); len(notes) != 1 {
		t.Errorf("half a character counts as three: %v", notes)
	}
}
