package main

import (
	"strings"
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
// because it cannot be checked; a deny list lets it through, because refusing every history
// recall would make a shell unusable. Keys typed into a full-screen program (vim, less) are not
// lines for the shell and are passed through, which is also why an allow list that lets such a
// program run lets the user out of the list.
type cmdGate struct {
	policy    *CommandPolicy
	line      []rune
	esc       int // 1 after ESC, 2 inside a CSI/SS3 sequence
	csi       []rune
	paste     bool
	uncertain bool
	moved     bool // the cursor may not be at the end, so a deletion takes something else
	quoted    bool // after Ctrl-V (Ctrl-Q): the next key is text, whatever it is
	alt       altScreen
	brackets  bool   // the shell reads a bracketed paste as one piece (it asked for it)
	seen      string // the end of what was shown: a sequence may be cut across two reads
	part      []byte // the start of a character cut across two reads
}

func newCmdGate(p *CommandPolicy) *cmdGate { return &cmdGate{policy: p} }

// shown tells the gate what the terminal showed, to follow full-screen programs.
func (g *cmdGate) shown(b []byte) {
	g.alt.shown(string(b))
	const mode = "\x1b[?2004"
	s := g.seen + string(b)
	for i := strings.LastIndex(s, mode); i >= 0; i = strings.LastIndex(s[:i], mode) {
		if rest := s[i+len(mode):]; rest != "" && (rest[0] == 'h' || rest[0] == 'l') {
			g.brackets = rest[0] == 'h'
			break
		}
	}
	g.seen = s[max(0, len(s)-len(mode)):]
}

// lost: the line may no longer be what was typed, nor the cursor at its end.
func (g *cmdGate) lost() { g.uncertain, g.moved = true, true }

// clear starts an empty line.
func (g *cmdGate) clear() { g.line, g.uncertain, g.moved = g.line[:0], false, false }

func (g *cmdGate) reset() {
	g.clear()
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
		if quoted && r != '\r' && r != '\n' {
			g.line = append(g.line, r)
			out = append(out, raw...)
			continue
		}
		if r == 0x03 { // Ctrl-C: the line is gone, whatever it was in the middle of
			g.reset()
			out = append(out, raw...)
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
			}
			out = append(out, raw...)
			continue
		case g.esc == 2:
			g.csi = append(g.csi, r)
			out = append(out, raw...)
			if r >= 0x40 && r <= 0x7e {
				g.esc = 0
				switch seq := string(g.csi); seq {
				case "200~", "201~":
					if !g.brackets || g.paste == (seq == "200~") {
						g.lost() // no paste begins or ends here
					}
					g.paste = seq == "200~"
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
		if g.paste && g.brackets {
			// The shell takes all of it as text; a newline starts another command of the same line.
			switch {
			case r == '\r' || r == '\n':
				r = '\n'
			case r == '\t':
				r = ' '
			case r < 0x20 || r == 0x7f:
				g.lost()
			}
			g.line = append(g.line, r)
			out = append(out, raw...)
			continue
		}
		switch {
		case r == '\r' || r == '\n' || r == 0x0f: // Ctrl-O runs the line too, and recalls the next one
			ok, why := g.decide()
			if quoted && !ok {
				g.lost() // the Ctrl-C becomes text too, and the line stays: hold back the next Enter as well
			} else {
				g.clear()
				g.uncertain = ok && r == 0x0f
			}
			if !ok {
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
			cmds := cmdSeparators.Split(string(g.line), -1)
			if !strings.Contains(strings.TrimLeft(cmds[len(cmds)-1], " "), " ") {
				g.uncertain = true
			}
			out = append(out, raw...)
		case r == 0x10 || r == 0x0e: // Ctrl-P, Ctrl-N: history
			g.uncertain = true
			out = append(out, raw...)
		case r == 0x07 || r == 0x0c || r == 0x1a || r == 0x1c || r == 0x04 && len(g.line) == 0 && !g.uncertain:
			// Ctrl-G, L, Z, \ and, on an empty line, D leave the line as it is.
			out = append(out, raw...)
		case r < 0x20: // moves, searches, kills, yanks, swaps, undoes, or is bound to who knows what
			g.lost()
			g.quoted = r == 0x16 || r == 0x11
			out = append(out, raw...)
		default:
			g.line = append(g.line, r)
			out = append(out, raw...)
		}
	}
	return out, refusals
}

func (g *cmdGate) decide() (bool, string) {
	text := strings.TrimSpace(string(g.line))
	if g.uncertain && g.policy.Mode == "allow" {
		return false, "the line was edited in a way that cannot be checked against the allow list; type the command in full"
	}
	if text == "" {
		return true, ""
	}
	return g.policy.Check(text)
}
