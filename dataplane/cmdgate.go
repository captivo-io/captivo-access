package main

import (
	"bytes"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// cmdGate holds back a typed shell line the resource's command list refuses.
//
// It sees what the user's client sends and nothing of what the shell does with it, so it is a
// GUARDRAIL, not a boundary (cmdfilter.go says what is and is not guaranteed). It rebuilds the
// line from the bytes typed, and when Enter would run a refused line it sends Ctrl-C in its
// place: the shell drops the line and shows a fresh prompt, on bash with readline and on a plain
// sh alike. A line it cannot rebuild with confidence (edited with cursor keys, completed in the
// command word, recalled from history or searched) is "uncertain": an allow list refuses it,
// because it cannot be checked; a deny list judges it as the terminal shows it (look), and lets
// it through when that is not known, because refusing every history recall would make a shell
// unusable. Keys typed into a full-screen program (vim, less) are not
// lines for the shell and are passed through, which is also why an allow list that lets such a
// program run lets the user out of the list.
type cmdGate struct {
	policy    *CommandPolicy
	line      []rune
	esc       int // 1 after ESC, 2 inside a CSI/SS3 sequence
	csi       []rune
	paste     bool // inside a bracketed paste, which began at pasted
	pasted    int
	uncertain bool
	tabbed    bool      // something was completed
	onScreen  string    // the line as the terminal shows it, for the Enter that comes next
	moved     bool      // the cursor may not be at the end, so a deletion takes something else
	quoted    bool      // after Ctrl-V: the next key is text, whatever it is
	maybe     bool      // after Ctrl-Q: the same, unless the terminal took the Ctrl-Q for itself
	quotedAt  time.Time // when that key came
	alt       altScreen
	brackets  bool   // the shell reads a bracketed paste as one piece (it asked for it)
	seen      string // the end of what was shown: a sequence may be cut across two reads
	part      []byte // the start of a character cut across two reads

	ahead  int       // this many first keys of the line were typed before the prompt showed: a program may have read them
	pushed int       // zsh put this many lines aside (ESC q): each comes back on a later prompt
	screen []byte    // what was shown since the last prompt that asked for bracketed pastes, or lately
	prompt bool      // screen starts at such a prompt
	secret string    // the question for a password the line answers, "" for none
	began  time.Time // when the line's first key came
	hidden bool      // browser SSH: guacd says the line is typed at a password prompt and not shown
	ctrl   bool      // a control key came with the line: it may have stopped the output or the program that asked
	now    func() time.Time
}

func newCmdGate(p *CommandPolicy) *cmdGate { return &cmdGate{policy: p, now: time.Now} }

// shown tells the gate what the terminal showed, to follow full-screen programs.
func (g *cmdGate) shown(b []byte) {
	g.alt.shown(string(b))
	const mode = "\x1b[?2004"
	s := g.seen + string(b)
	g.screen = append(g.screen, b...)
	for i := strings.LastIndex(s, mode); i >= 0; i = strings.LastIndex(s[:i], mode) {
		if rest := s[i+len(mode):]; rest != "" && (rest[0] == 'h' || rest[0] == 'l') {
			g.brackets = rest[0] == 'h'
			if g.paste { // a line ended or a prompt came: the shell is done with it
				g.endPaste()
			}
			if g.brackets {
				g.ahead = len(g.line)
				g.screen, g.prompt = append([]byte(nil), rest[1:]...), true
			}
			break
		}
	}
	g.seen = s[max(0, len(s)-len(mode)):]
	if over := len(g.screen) - 4096; over > 0 {
		g.screen, g.prompt = append([]byte(nil), g.screen[over:]...), false
	}
	if g.ahead > 0 && g.prompt && len(g.line) > 0 && strings.HasSuffix(g.lastLine(), string(g.line)) {
		g.ahead = 0 // the shell shows the whole line, so nothing else read any of it
	}
}

// lastLine is the line the cursor is on, as shown.
func (g *cmdGate) lastLine() string {
	b := ansiEscape.ReplaceAll(g.screen, nil)
	return string(b[bytes.LastIndexAny(b, "\r\n")+1:])
}

// humanLine is the least time between the first key of a typed password and its Enter: longer
// than the echo of a key takes to come back, which tells a password from text that is shown.
const humanLine = 250 * time.Millisecond

// key notes the first key of a line: is it the answer to a question for a password?
func (g *cmdGate) key() {
	if len(g.line) == 0 && g.secret == "" {
		if q := g.lastLine(); passwordPromptTail.MatchString(q) {
			g.secret, g.began = q, g.now()
		}
	}
}

// answersSecret: the line is typed at a password prompt, not at a shell. Its keys were not shown
// (sudo may show a * for each), though there was time to.
func (g *cmdGate) answersSecret() bool {
	if g.ctrl { // Ctrl-S keeps the screen at the question, and Ctrl-Z goes back to the shell behind it
		return false
	}
	if g.hidden {
		return true
	}
	return g.secret != "" && g.now().Sub(g.began) >= humanLine &&
		strings.TrimRight(g.lastLine(), "*") == strings.TrimRight(g.secret, "*")
}

const pasteEnd = "\x1b[201~"

// endPaste: what was pasted is part of the line. A control key in it may not have become text.
func (g *cmdGate) endPaste() {
	g.paste = false
	for _, r := range g.line[min(g.pasted, len(g.line)):] {
		if r < 0x20 && r != '\n' || r == 0x7f {
			g.lost()
		}
	}
}

// lost: the line may no longer be what was typed, nor the cursor at its end.
func (g *cmdGate) lost() { g.uncertain, g.moved = true, true }

// clear empties the line.
func (g *cmdGate) clear() {
	g.tabbed, g.onScreen = false, ""
	g.line, g.uncertain, g.moved, g.ahead, g.secret = g.line[:0], false, false, 0, ""
}

// next starts a new line. A line zsh put aside is already on it.
func (g *cmdGate) next() {
	g.clear()
	g.screen, g.prompt = g.screen[:0], false
	g.ctrl, g.hidden = false, false
	g.uncertain = g.pushed > 0
}

func (g *cmdGate) reset() {
	g.next()
	g.esc, g.csi, g.paste, g.part, g.quoted = 0, g.csi[:0], false, nil, false
}

// filter returns what to forward to the server and, for each line it held back, why.
func (g *cmdGate) filter(b []byte) (out []byte, refusals []string) {
	if g.alt.on {
		g.reset()
		return b, nil
	}
	out = make([]byte, 0, len(b))
	sent := len(g.part) // forwarded with the read before
	b = append(g.part, b...)
	g.part = nil
	for i := 0; i < len(b); {
		// Work in runes so a multi-byte character counts once, but forward the original bytes.
		if !utf8.FullRune(b[i:]) {
			g.part = append([]byte(nil), b[i:]...)
			out = append(out, b[max(i, sent):]...)
			break
		}
		r, size := utf8.DecodeRune(b[i:])
		raw := b[max(i, min(sent, i+size)) : i+size]
		i += size
		quoted := g.quoted
		g.quoted = false
		g.key()
		if r < 0x20 && strings.IndexByte("\r\n\b\x15\x17", byte(r)) < 0 { // not those that only edit
			g.ctrl = true
		}
		if quoted || g.maybe {
			g.quotedAt = g.now()
		}
		g.maybe = false
		// Ctrl-C may leave the line there. For the key after Ctrl-V bash turns signals off, and a moment
		// passes before they are on again; an ESC that ends a history search takes the Ctrl-C with it.
		stays := g.now().Sub(g.quotedAt) < time.Second || g.esc != 0
		if quoted && r != '\r' && r != '\n' {
			g.line = append(g.line, r)
			out = append(out, raw...)
			continue
		}
		if r == 0x03 { // Ctrl-C: the line is gone, whatever it was in the middle of
			if stays {
				g.esc, g.paste = 0, false
				g.lost()
				g.ahead = len(g.line)
			} else {
				g.reset()
			}
			out = append(out, raw...)
			continue
		}
		if g.paste {
			// The shell takes all of it as text up to the end mark; a newline starts another command of
			// the same line.
			switch r {
			case '\r':
				r = '\n'
			case '\t':
				r = ' '
			}
			g.line = append(g.line, r)
			out = append(out, raw...)
			if end := len(g.line) - len(pasteEnd); end >= g.pasted && string(g.line[end:]) == pasteEnd {
				g.line = g.line[:end]
				g.endPaste()
			}
			continue
		}
		if g.esc != 0 && r < 0x20 && r != 0x1b {
			// No sequence holds a control key: it does what it always does. (Enter: a shell in vi
			// mode, or a plain sh, runs the line.)
			g.esc = 0
			g.lost()
		}
		switch {
		case g.esc == 1:
			g.esc = 0
			if r == '[' || r == 'O' {
				g.esc, g.csi = 2, g.csi[:0]
			} else {
				g.lost() // Alt-key editing
				switch r {
				case 'q', 'Q', 'g', 'G': // zsh puts the line aside, or takes one back
					g.pushed++
				case 'a', 'A', '#': // zsh runs the line and shows it again; # makes it a comment (its first line only) and runs it
					if ok, why := g.decide(); !ok {
						g.next()
						refusals = append(refusals, why)
						out = append(out, 0x03)
						continue
					}
				}
			}
			out = append(out, raw...)
			continue
		case g.esc == 2:
			g.csi = append(g.csi, r)
			out = append(out, raw...)
			if r >= 0x40 && r <= 0x7e {
				g.esc = 0
				switch seq := string(g.csi); seq {
				case "200~":
					if g.brackets {
						g.paste, g.pasted = true, len(g.line)
					} else {
						g.lost() // no paste begins here
					}
				case "A", "B": // history: another line, the cursor at its end
					g.uncertain = true
				default:
					g.lost() // cursor keys, Home/End, Delete
				}
			}
			continue
		case r == 0x1b:
			g.esc = 1
			out = append(out, raw...)
			continue
		}
		switch {
		case r == '\r' || r == '\n' || r == 0x0f: // Ctrl-O runs the line too, and recalls the next one
			ok, why := true, ""
			if !g.answersSecret() {
				ok, why = g.decide()
			}
			if stays && !ok {
				g.lost() // the Ctrl-C becomes text too, and the line stays: hold back the next Enter as well
				g.ahead = len(g.line)
			} else {
				if ok && g.pushed > 0 {
					g.pushed--
					g.next()
					g.uncertain = true
				} else {
					g.next()
				}
				g.uncertain = g.uncertain || ok && r == 0x0f
			}
			if !ok {
				g.paste = false
				refusals = append(refusals, why)
				out = append(out, 0x03) // drop the line, fresh prompt
				continue
			}
			out = append(out, raw...)
		case r == 0x7f || r == 0x08:
			for n := len(g.line); n > 0 && !g.moved; n = len(g.line) {
				last := g.line[n-1]
				g.line = g.line[:n-1]
				if !unicode.In(last, unicode.Mn, unicode.Me, unicode.Cf) {
					break // an accent goes together with its letter
				}
			}
			out = append(out, raw...)
		case (r == 0x15 || r == 0x17) && g.moved: // what is behind the cursor stays
			out = append(out, raw...)
		case r == 0x15: // Ctrl-U: the line is gone
			g.clear()
			out = append(out, raw...)
		case r == 0x17: // Ctrl-W: the last word
			g.line = []rune(strings.TrimRight(string(g.line), " "))
			if i := strings.LastIndex(string(g.line), " "); i >= 0 {
				g.line = []rune(string(g.line)[:i+1])
			} else {
				g.line = g.line[:0]
			}
			out = append(out, raw...)
		case r == 0x09: // Tab: completion. Only a completed command word changes what runs.
			g.tabbed = true
			cmds := cmdSeparators.Split(string(g.line), -1)
			if !strings.Contains(strings.TrimLeft(cmds[len(cmds)-1], " "), " ") {
				g.uncertain = true
			}
			out = append(out, raw...)
		case r == 0x10 || r == 0x0e: // Ctrl-P, Ctrl-N: history
			g.uncertain = true
			out = append(out, raw...)
		case r == 0x1a || r == 0x1c: // Ctrl-Z, \ leave a prompt's line as it is, but stop a program and drop what it had not read
			g.ahead = len(g.line)
			out = append(out, raw...)
		case r == 0x07 || r == 0x0c || r == 0x04 && len(g.line) == 0 && !g.uncertain:
			// Ctrl-G, L and, on an empty line, D leave the line as it is.
			out = append(out, raw...)
		case r < 0x20: // moves, searches, kills, yanks, swaps, undoes, or is bound to who knows what
			g.lost()
			g.quoted, g.maybe = r == 0x16, r == 0x11
			if r == 0x11 { // zsh puts the line aside
				g.pushed++
			}
			out = append(out, raw...)
		default:
			g.line = append(g.line, r)
			out = append(out, raw...)
		}
	}
	return out, refusals
}

func (g *cmdGate) decide() (bool, string) {
	g.ahead = min(g.ahead, len(g.line))
	allowList := g.policy.Mode == "allow"
	if allowList && (g.uncertain || g.ahead > 0) {
		return false, "the line was edited in a way that cannot be checked against the allow list; press Ctrl-U and type the command in full"
	}
	if !allowList {
		// A program may have read some of the first keys: the shell got the rest.
		for i := max(1, g.ahead-256); i <= g.ahead; i++ {
			if ok, why := g.check(g.line[i:]); !ok {
				return false, why
			}
		}
	}
	if ok, why := g.check(g.line); !ok || g.onScreen == "" {
		return ok, why
	}
	return g.check([]rune(g.onScreen))
}

// needsLook: the shell's line is not the one typed, and a deny list should see it before Enter
// goes on. The caller then finds out what the terminal shows, and sets onScreen.
func (g *cmdGate) needsLook() bool {
	return g.policy.Mode != "allow" && !g.alt.on && !g.paste && !g.quoted && (g.uncertain || g.tabbed) && !g.answersSecret()
}

func (g *cmdGate) check(line []rune) (bool, string) {
	text := strings.TrimSpace(string(line))
	if text == "" {
		return true, ""
	}
	return g.policy.Check(text)
}
