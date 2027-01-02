package main

import (
	"bufio"
	"bytes"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// What a shell runs is often not what was typed: a line comes back from the history, Tab
// completes it, Ctrl-R finds it, a paste brings it. ranLine reads it off the terminal. When
// the first key of a line comes, the cursor stands behind the prompt; when the program ends
// the line after Enter, the line is the prompt and the command, edited to its end.
//
// Only what is shown is read: a password that is not echoed is not there. A command inside a
// script is not either, and an alias is shown as it was written.
type ranLine struct {
	mu      sync.Mutex
	prompt  string    // what stood before the cursor when the line's first key came
	right   string    // and behind it: a prompt on the right edge
	known   bool      // prompt and right are this line's
	left    string    // the line when the cursor last moved down from it after Enter
	entered time.Time // when Enter was pressed, zero when it was not
	typed   string    // the line as it was typed, to log only what differs
	by      string
	start   time.Time
}

// enterWait is how long after Enter the program may take to end the line.
const enterWait = 5 * time.Second

// prompted notes the prompt of the line being typed: `line` as shown, the cursor at `cursor`.
func (l *ranLine) prompted(line string, cursor int) {
	cursor = max(0, min(cursor, len(line)))
	l.prompt, l.right, l.known = line[:cursor], strings.TrimSpace(line[cursor:]), true
}

// enter notes that Enter was pressed on the line `typed`.
func (l *ranLine) enter(typed, by string, now time.Time) {
	l.typed, l.by, l.entered, l.left = typed, by, now, ""
}

// ended takes the line as the program left it and gives the event to log, when the command
// is not the one that was typed.
func (l *ranLine) ended(line string, now time.Time) (keyEvent, bool) {
	waited := !l.entered.IsZero() && now.Sub(l.entered) <= enterWait
	prompt, right, known, typed := l.prompt, l.right, l.known, strings.TrimSpace(l.typed)
	l.known, l.entered, l.typed = false, time.Time{}, ""
	if !waited || !known || passwordPromptTail.MatchString(prompt) {
		return keyEvent{}, false
	}
	p := strings.TrimRight(prompt, " ")
	if p != "" && !strings.HasPrefix(line, p) && strings.HasPrefix(l.left, p) {
		line = l.left // zsh leaves the line with a move when there is a row below it
	}
	text, ok := commandOf(prompt, right, line)
	if !ok { // the prompt was drawn anew and differs: the whole line, rather than nothing
		text = strings.TrimSpace(line)
		if typed != "" && strings.HasSuffix(text, typed) {
			return keyEvent{}, false
		}
	}
	if text == "" || text == typed {
		return keyEvent{}, false
	}
	if len(text) > termMaxLine {
		text = strings.ToValidUTF8(text[:termMaxLine], "")
	}
	return keyEvent{AtMs: now.Sub(l.start).Milliseconds(), Kind: "command", Text: hideSecrets(text), By: l.by, Ran: true}, true
}

// commandOf is the command on a line of the terminal behind this prompt, and before a prompt on
// the right edge; not ok: the line does not begin with the prompt.
func commandOf(prompt, right, line string) (string, bool) {
	line = strings.TrimRight(line, " ")
	if right != "" {
		line = strings.TrimRight(strings.TrimSuffix(line, right), " ")
	}
	p := strings.TrimRight(prompt, " ")
	if !strings.HasPrefix(line, p) {
		return "", false
	}
	return strings.TrimSpace(line[len(p):]), true
}

// searchPrompt is what bash shows in the prompt's place while it searches the history (Ctrl-R).
var searchPrompt = regexp.MustCompile("^\\((?:failed )?(?:reverse-)?i-search\\)`.*?': ")

// command is the line being typed as it is shown now, "" when that cannot be told.
func (l *ranLine) command(line string) string {
	if !l.known || passwordPromptTail.MatchString(l.prompt) {
		return ""
	}
	if at := searchPrompt.FindStringIndex(line); at != nil {
		return strings.TrimSpace(line[at[1]:])
	}
	text, _ := commandOf(l.prompt, l.right, line)
	return text
}

// command is the line being typed as the terminal shows it now.
func (t *termLines) command() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.screen.alt {
		return ""
	}
	line, _ := t.screen.line()
	return t.ranLine.command(line)
}

// termReport is an answer of the terminal itself to a program's question (where is the
// cursor, what are you), which comes the way keys do.
var termReport = regexp.MustCompile(`^(\x1b\[[?>]?[0-9;]*[Rnc]|\x1b[\]P][^\x07\x1b]*(\x07|\x1b\\)?|\x1b\[[IO])+$`)

// termLines follows one terminal whose bytes pass through here.
type termLines struct {
	ranLine
	screen *termScreen
	out    []keyEvent
	now    func() time.Time
}

func newTermLines(start time.Time, cols, rows int, now func() time.Time) *termLines {
	t := &termLines{ranLine: ranLine{start: start}, screen: newTermScreen(cols, rows), now: now}
	t.screen.onDown = func() {
		if !t.entered.IsZero() {
			t.left, _ = t.screen.line()
		}
	}
	t.screen.onLine = func() {
		if t.entered.IsZero() {
			return
		}
		line, _ := t.screen.line()
		if ev, ok := t.ended(line, t.now()); ok {
			t.out = append(t.out, ev)
		}
	}
	return t
}

// shown takes what the terminal shows and gives the commands that were run meanwhile.
func (t *termLines) shown(b []byte) []keyEvent {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.screen.write(b)
	out := t.out
	t.out = nil
	return out
}

func (t *termLines) resize(cols, rows int) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.screen.resize(cols, rows)
}

// keys takes what was typed, before it goes to the server; line is what the typed line was
// when Enter came in it.
func (t *termLines) keys(b []byte, line, by string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(b) == 0 || t.screen.alt || termReport.Match(b) {
		return
	}
	now := t.now()
	if !t.entered.IsZero() && now.Sub(t.entered) <= enterWait && strings.TrimSpace(t.prompt) != "" {
		return // typed ahead: the line before it has not ended, its prompt is not there yet
	}
	if !t.entered.IsZero() { // it never ended: a program took it without a word (read -s)
		t.known, t.entered = false, time.Time{}
	}
	if !t.known {
		t.prompted(t.screen.line())
	}
	switch {
	case bytes.IndexByte(b, '\r') >= 0 && !bytes.HasPrefix(b, []byte(pasteStart)), bytes.Equal(b, []byte("\n")):
		t.enter(line, by, now)
	case bytes.IndexByte(b, 0x03) >= 0: // Ctrl-C: a new prompt comes
		t.known = false
	}
}

const pasteStart = "\x1b[200~"

// lineOp is the instruction the patched guacd (guacd/command-line-notice.patch) sends for a
// browser SSH session: "p" with the first key of a line, after Enter "d" when the cursor
// moves down from it and "r" when the line has ended, "q" when asked (ksAskLine); then the line up to the cursor and the rest of it.
const lineOp = "12.captivo-line,"

// lineInstruction reads that notice out of a raw guacd instruction.
func lineInstruction(inst []byte) (phase, before, after string, ok bool) {
	if !bytes.HasPrefix(inst, []byte(lineOp)) {
		return "", "", "", false
	}
	_, args, err := parseInstruction(bufio.NewReader(bytes.NewReader(inst)))
	if err != nil || len(args) != 3 || !utf8.ValidString(args[1]) || !utf8.ValidString(args[2]) {
		return "", "", "", true
	}
	return args[0], args[1], args[2], true
}

// captivoNotice: the patched guacd tells every connection to a session; the user's own, where
// the keystroke log is made, reads the notices, and no browser needs them.
func captivoNotice(inst []byte) bool {
	return bytes.HasPrefix(inst, []byte(lineOp)) || bytes.HasPrefix(inst, []byte(altScreenOp))
}

// notice takes guacd's notice; guacd itself waits for Enter.
func (l *ranLine) notice(phase, before, after string, now time.Time) []keyEvent {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	switch phase {
	case "p":
		l.prompted(before+after, len(before))
	case "d":
		l.left = before + after
	case "r":
		if ev, ok := l.ended(before+after, now); ok {
			return []keyEvent{ev}
		}
	}
	return nil
}

func (l *ranLine) pressedEnter(typed, by string, now time.Time) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.enter(typed, by, now)
}

// Secrets written into a command. The recording shows them as the screen did; the keystroke
// log, which is searched and read as text, does not keep them.
var secretPatterns = []struct {
	re *regexp.Regexp
	to string
}{
	{regexp.MustCompile(`(?i)(\s--?(?:password|passwd|passphrase|pass|pwd|token|secret|api-?key|secret-?key|access-?token|client-?secret)(?:=|\s+))("[^"]*"|'[^']*'|[^\s-]\S*)`), "${1}" + hidden},
	{regexp.MustCompile(`(?i)\b([A-Z0-9_]*(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|API_?KEY)[A-Z0-9_]*=)("[^"]*"|'[^']*'|[^\s;&|]+)`), "${1}" + hidden},
	{regexp.MustCompile(`((?:^|[\s/;&|])(?:mysql|mysqldump|mysqladmin|mysqlimport|mariadb|mariadb-dump|mariadb-admin)\s(?:[^;&|]*\s)?-p)("[^"]*"|'[^']*'|[^\s;&|]+)`), "${1}" + hidden},
	{regexp.MustCompile(`((?:^|[\s/;&|])sshpass\s+-p\s*)("[^"]*"|'[^']*'|\S+)`), "${1}" + hidden},
	{regexp.MustCompile(`((?:^|[\s/;&|])curl\s(?:[^;&|]*\s)?(?:-u|--user)[\s=]*["']?[^\s:"']+:)([^\s"']+)`), "${1}" + hidden},
	{regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://[^\s:/@]*:)([^\s/@]+)(@)`), "${1}" + hidden + "${3}"},
	{regexp.MustCompile(`(?i)(authorization:\s*(?:bearer|basic|token)\s+)([^\s"']+)`), "${1}" + hidden},
}

const hidden = "••••"

func hideSecrets(s string) string {
	for _, p := range secretPatterns {
		s = p.re.ReplaceAllString(s, p.to)
	}
	return s
}
