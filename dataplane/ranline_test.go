package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"
)

func screenLine(cols int, out ...string) string {
	s := newTermScreen(cols, 6)
	for _, o := range out {
		s.write([]byte(o))
	}
	t, _ := s.line()
	return t
}

func TestTermScreenLine(t *testing.T) {
	for _, c := range []struct {
		name string
		cols int
		out  []string
		want string
	}{
		{"colours and a title", 80, []string{"\x1b]0;me@host\x07\x1b[1;32mme@host\x1b[0m:~$ ls"}, "me@host:~$ ls"},
		{"a longer recall, then a shorter one", 80, []string{"$ systemctl restart nginx", "\x1b[23D\x1b[Kls"}, "$ ls"},
		{"the line is drawn anew", 80, []string{"$ abc", "\r\x1b[K$ xyz"}, "$ xyz"},
		{"a character put in and one taken out", 80, []string{"$ cat fle", "\b\b\x1b[1@i", "\x1b[3G\x1b[1P"}, "$ at file"},
		{"wrapped", 10, []string{"$ 1234567890abcdef"}, "$ 1234567890abcdef"},
		{"wrapped at the bottom, scrolling", 10, []string{"\n\n\n\n\n\n\r$ 1234567890abcdefghijk"}, "$ 1234567890abcdefghijk"},
		{"wrapped, then erased back to one row", 10, []string{"$ 1234567890", "\x1b[A\r\x1b[J$ ls"}, "$ ls"},
		{"not wrapped: two lines", 10, []string{"12345\r\n678"}, "678"},
		{"cut characters and sequences", 80, []string{"$ \xc3", "\xa7ay \x1b[", "3", "1mx"}, "$ çay x"},
		{"wide characters", 80, []string{"$ 世界 a\b\x1b[K"}, "$ 世界"},
		{"a string sequence cut across reads", 80, []string{"\x1b]3008;start=1", ";x\x1b", "\\$ id"}, "$ id"},
		{"a scrolling region", 80, []string{"\x1b[2;4r\x1b[4;1Ha\nb\n$ x"}, "  $ x"},
		{"tabs", 80, []string{"a\tb"}, "a       b"},
	} {
		if got := screenLine(c.cols, c.out...); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

// Whatever a server sends, in whatever pieces: no panic, and the screen stays in bounds.
func FuzzTermScreen(f *testing.F) {
	f.Add([]byte("\x1b[2;4r\x1b[999;999H\x1b[99L\x1b[99M\x1b[99@\x1b[99P\x1b[99X世\x1b[1J\x1b7\x1b8\x1bM\x1b[99T\x1b[99S"), 3, 2)
	f.Add([]byte("abc\x1b[?1049h\x1b[H世世世\n\x1b[?1049l\x1bc\t\t\t\b"), 1, 1)
	f.Fuzz(func(t *testing.T, b []byte, cols, rows int) {
		s := newTermScreen(cols%200, rows%60)
		s.onLine = func() { s.line() }
		for i := 0; i < len(b); i += 7 {
			s.write(b[i:min(len(b), i+7)])
			if s.row < 0 || s.row >= s.rows || s.col < 0 || s.col >= s.cols || s.top > s.bottom {
				t.Fatalf("out of bounds: %d,%d of %dx%d", s.row, s.col, s.cols, s.rows)
			}
			if line, c := s.line(); c > len(line) {
				t.Fatalf("cursor %d behind %q", c, line)
			}
			if i%35 == 0 {
				s.resize(1+(i+len(b))%90, 1+i%40)
			}
		}
	})
}

func TestHideSecrets(t *testing.T) {
	for in, want := range map[string]string{
		"mysql -u root -pS3cret shop":                   "mysql -u root -p•••• shop",
		"mysql -u root -p shop":                         "mysql -u root -p shop",
		"ssh -p 2222 host":                              "ssh -p 2222 host",
		"mkdir -pv a && mysql -h db":                    "mkdir -pv a && mysql -h db",
		"sshpass -p 'a b' ssh x":                        "sshpass -p •••• ssh x",
		"tool --password=abc --token xyz -v":            "tool --password=•••• --token •••• -v",
		"tool --password -v":                            "tool --password -v",
		"export DB_PASSWORD=abc; PGPASSWORD='x y' psql": "export DB_PASSWORD=••••; PGPASSWORD=•••• psql",
		"curl -u bob:pw https://h/":                     "curl -u bob:•••• https://h/",
		`curl -H "Authorization: Bearer abc.def" h`:     `curl -H "Authorization: Bearer ••••" h`,
		"git clone https://u:tok@github.com/x":          "git clone https://u:••••@github.com/x",
		"systemctl restart nginx":                       "systemctl restart nginx",
		"passwd bob":                                    "passwd bob",
		"vim /etc/pam.d/common-password":                "vim /etc/pam.d/common-password",
	} {
		if got := hideSecrets(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

// Notices of guacd for a browser session.
func TestRanLineNotices(t *testing.T) {
	now := time.Now()
	l := &ranLine{start: now}
	run := func(typed, prompt, right, line string) string {
		l.notice("p", prompt, right, now)
		l.pressedEnter(typed, "admin", now)
		evs := l.notice("r", "", line, now)
		if len(evs) == 0 {
			return ""
		}
		if !evs[0].Ran || evs[0].By != "admin" || evs[0].Kind != "command" {
			t.Errorf("event %+v", evs[0])
		}
		return evs[0].Text
	}
	for _, c := range [][5]string{
		{"", "$ ", "", "$ systemctl stop db", "systemctl stop db"},            // history
		{"sys stop db", "$ ", "", "$ systemctl stop db", "systemctl stop db"}, // Tab
		{"ls", "$ ", "", "$ ls", ""},                                          // as typed
		{"", "$ ", "", "$", ""},                                               // just Enter
		{"ls", "% ", "      12:01", "% ls       12:01", ""},                   // a prompt on the right edge
		{"", "% ", "      12:01", "% id       12:01", "id"},
		{"hunter2", "[sudo] password for bob: ", "", "[sudo] password for bob: *******", ""},
		{"ls", "building...", "", "$ ls", ""}, // typed before the prompt came
		{"", "12:01 $ ", "", "12:02 $ reboot", "12:02 $ reboot"},
		{"", "$ ", "", "$ mysql -px y", "mysql -p•••• y"},
	} {
		if got := run(c[0], c[1], c[2], c[3]); got != c[4] {
			t.Errorf("%q: %q, want %q", c, got, c[4])
		}
	}
	if evs := l.notice("r", "", "$ x", now); evs != nil {
		t.Errorf("a line nobody pressed Enter on: %v", evs)
	}
	if p, b, a, ok := lineInstruction([]byte("12.captivo-line,1.p,3.ç $,2. x;")); !ok || p != "p" || b != "ç $" || a != " x" {
		t.Errorf("instruction: %q %q %q %v", p, b, a, ok)
	}
	if !captivoNotice([]byte("12.captivo-line,1.p,0.,0.;")) || !captivoNotice([]byte("17.captivo-altscreen,1.1;")) || captivoNotice([]byte("4.sync,1.1;")) {
		t.Error("notices for the data plane")
	}
	if _, _, _, ok := lineInstruction([]byte("4.sync,1.1;")); ok {
		t.Error("another instruction taken for the notice")
	}
}

// Real shells on a real terminal (script(1) gives them one).
func TestRanLineShells(t *testing.T) {
	if _, err := exec.LookPath("script"); err != nil {
		t.Skip("no script(1)")
	}
	for _, sh := range []struct{ name, cmd, env string }{
		{"bash", "bash --norc --noprofile -i", "PS1=me@host:~$ "},
		{"zsh", "zsh -f -i", "PS1=me@host %# "},
	} {
		t.Run(sh.name, func(t *testing.T) {
			if _, err := exec.LookPath(sh.name); err != nil {
				t.Skip("no " + sh.name)
			}
			dir := t.TempDir()
			for _, f := range []string{"quarterly-report.txt", "other.log"} {
				if err := os.WriteFile(dir+"/"+f, nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			cmd := exec.Command("script", "-qefc", "stty cols 60 rows 20; exec "+sh.cmd, "/dev/null")
			cmd.Dir = dir
			cmd.Env = append(os.Environ(), sh.env, "TERM=xterm-256color", "HISTFILE=", "HOME="+dir, "INPUTRC=/dev/null")
			in, _ := cmd.StdinPipe()
			out, _ := cmd.StdoutPipe()
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
			lines := &lineObserver{start: time.Now()}
			ran := newTermLines(time.Now(), 60, 20, time.Now)
			var mu sync.Mutex
			var got []string
			var last time.Time
			go func() {
				b := make([]byte, 4096)
				for {
					n, err := out.Read(b)
					mu.Lock()
					lines.shown(b[:n])
					for _, e := range ran.shown(b[:n]) {
						got = append(got, e.Text)
					}
					last = time.Now()
					mu.Unlock()
					if err != nil {
						return
					}
				}
			}()
			quiet := func() {
				for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
					mu.Lock()
					ok := !last.IsZero() && time.Since(last) > 150*time.Millisecond
					mu.Unlock()
					if ok {
						return
					}
				}
			}
			send := func(keys string) {
				mu.Lock()
				lines.typed([]byte(keys), time.Now())
				ran.keys([]byte(keys), lines.last, "")
				last = time.Now()
				mu.Unlock()
				_, _ = io.WriteString(in, keys)
				quiet()
			}
			quiet()
			long := "echo " + strings.Repeat("0123456789", 9)
			for _, step := range []struct {
				keys []string
				want string
			}{
				{[]string{"echo one", "\r"}, ""},
				{[]string{"echo two", "\r"}, ""},
				{[]string{"\x1b[A", "\x1b[A", "\r"}, "echo one"},
				{[]string{"\x1b[A", "\x1b[D", "\x1b[D", "\x1b[D", "x", "\r"}, "echo xone"},
				{[]string{"ls qu", "\t", "\r"}, "ls quarterly-report.txt"},
				{[]string{"\x12", "tw", "\r"}, "echo two"},
				{[]string{long, "\r"}, ""},
				{[]string{"\x1b[A", "\r"}, long},
				{[]string{"echo nope", "\x03"}, ""},
				{[]string{"\x0c", "\x1b[A", "\r"}, long},
				{[]string{"read -s x", "\r"}, ""},
				{[]string{"hunter2", "\r"}, ""},
				{[]string{"\x1b[200~echo pasted\x1b[201~", "\r"}, ""},
			} {
				mu.Lock()
				got = nil
				mu.Unlock()
				for _, k := range step.keys {
					send(k)
				}
				mu.Lock()
				if g := strings.Join(got, "|"); g != step.want {
					t.Errorf("%s: %q, want %q", fmt.Sprintf("%q", step.keys), g, step.want)
				}
				mu.Unlock()
			}
		})
	}
}

// What zsh sends after Ctrl-R, "tw", Enter: the line is left with a move down, because the
// row of the search is below it already.
func TestRanLineLeftWithAMove(t *testing.T) {
	now := time.Now()
	r := newTermLines(now, 80, 24, func() time.Time { return now })
	r.shown([]byte("\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jroot # \x1b[K\x1b[67C19:19\x1b[72D\x1b[?2004h"))
	r.keys([]byte("\x12"), "", "")
	r.shown([]byte("\r\r\nbck-i-search: _\x1b[K\x1b[A\x1b[8D"))
	r.keys([]byte("t"), "", "")
	r.shown([]byte("echo \x1b[4mt\x1b[24mwo\x1b[1B\x08t_\x1b[A\x08\x08\x08\x08"))
	r.keys([]byte("w"), "", "")
	r.shown([]byte("\x1b[4mt\x1b[4mw\x1b[24m\x1b[1B\x1b[1Cw_\x1b[A\x08\x08\x08\x08\x08"))
	r.keys([]byte("\r"), "tw", "")
	evs := r.shown([]byte("\x1b[24mt\x1b[24mw\x1b[1B\r\x1b[K\x1b[A\x1b[12C\x1b[?2004l\x1b[1B\rtwo\r\n"))
	if len(evs) != 1 || evs[0].Text != "echo two" {
		t.Errorf("%+v", evs)
	}
}

// A command with a lot of output must not be slowed down noticeably.
func BenchmarkTermLinesOutput(b *testing.B) {
	out := []byte(strings.Repeat("2027-01-02 10:08:13 \x1b[32mINFO\x1b[0m exported 221 orders to the warehouse in 1.4 s\r\n", 400))
	t := newTermLines(time.Now(), 200, 50, time.Now)
	b.SetBytes(int64(len(out)))
	for b.Loop() {
		t.shown(out)
	}
}

func TestRanLineCommandNow(t *testing.T) {
	l := &ranLine{}
	if got := l.command("$ rm x"); got != "" {
		t.Errorf("no prompt known: %q", got)
	}
	l.prompted("$ ", 2)
	for line, want := range map[string]string{
		"$ rm -rf /x":                           "rm -rf /x",
		"(reverse-i-search)`rm': rm -rf /x":     "rm -rf /x",
		"(failed reverse-i-search)`rmz': rm /x": "rm /x",
		"(i-search)`a': cat a":                  "cat a",
		"other":                                 "",
	} {
		if got := l.command(line); got != want {
			t.Errorf("%q: %q", line, got)
		}
	}
}

func TestGuacGatePartsAndOlderGuacd(t *testing.T) {
	k := newGuacCmdGate(&CommandPolicy{Mode: "deny", Entries: []string{"reboot"}})
	key := func(sym int) []byte {
		n := fmt.Sprint(sym)
		return append(encodeInstruction("key", n, "1"), encodeInstruction("key", n, "0")...)
	}
	msg := append(key(0xff52), key(ksReturn)...)
	parts := k.parts(msg)
	if len(parts) != 2 || string(parts[0])+string(parts[1]) != string(msg) {
		t.Fatalf("%q", parts)
	}
	run := func(answer bool) bool { // whether it was let through
		k.line("p", "$ ", "")
		asked := 0
		for _, p := range parts {
			k.look(p, func(b []byte) error {
				asked++
				if answer {
					k.line("q", "$ reboot", "")
				}
				return nil
			})
			if _, notes := k.process(p); len(notes) > 0 {
				return false
			}
		}
		return true
	}
	if run(true) {
		t.Error("reboot from the history was let through")
	}
	for range 2 { // no answer: as before
		if !run(false) {
			t.Error("refused without knowing the line")
		}
	}
	start := time.Now()
	run(false)
	if d := time.Since(start); d > 100*time.Millisecond {
		t.Errorf("an older guacd is still asked: %v", d)
	}
	if out, _ := k.process(key(ksAskLine)); len(out) != 0 {
		t.Errorf("the browser's own question went on: %q", out)
	}
}

// A password typed at sudo's question in browser SSH is not a command for the list.
func TestGuacGateLeavesAPasswordAlone(t *testing.T) {
	const q = "[sudo] password for ada: "
	press := func(k *guacCmdGate, answer string, keys ...int) (refused int) {
		for _, key := range keys {
			n := fmt.Sprint(key)
			b := append(encodeInstruction("key", n, "1"), encodeInstruction("key", n, "0")...)
			k.look(b, func([]byte) error { k.line("q", answer, ""); return nil })
			_, notes := k.process(b)
			refused += len(notes)
		}
		return refused
	}
	fresh := func() *guacCmdGate { return newGuacCmdGate(&CommandPolicy{Mode: "allow", Entries: []string{"sudo"}}) }
	wait := func() { time.Sleep(humanLine + 10*time.Millisecond) }

	k := fresh()
	k.line("p", q, "")
	press(k, q, 'r', 'm')
	wait()
	if press(k, q, ksReturn) != 0 {
		t.Error("the password was refused")
	}
	if press(k, q, 'r', 'm', ksReturn) != 1 { // typed ahead: no prompt was told of for it
		t.Error("the line after it went unchecked")
	}
	k = fresh()
	k.line("p", q, "")
	press(k, q, 'r', 'm')
	wait()
	if press(k, q+"rm", ksReturn) != 1 {
		t.Error("a line that is shown was taken for a password")
	}
	k = fresh() // Ctrl-C, and the question is still on the screen
	k.line("p", q, "")
	press(k, q, ksControlL)
	k.ctrl = true
	press(k, q, 'c')
	k.ctrl = false
	k.line("p", q, "")
	press(k, q, 'r', 'm')
	wait()
	if press(k, q, ksReturn) != 1 {
		t.Error("an old question let a command through")
	}
	k.line("p", "$ ", "") // the shell is back
	press(k, "$ sudo", 's', 'u', 'd', 'o')
	if press(k, "$ sudo", ksReturn) != 0 {
		t.Error("sudo refused")
	}
	k.line("p", q, "")
	press(k, q, 'x')
	wait()
	if press(k, q, ksReturn) != 0 {
		t.Error("the next question's password was refused")
	}
}
