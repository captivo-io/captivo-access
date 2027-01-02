package main

import (
	"bytes"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// guacCmdGate applies the resource's command list to a BROWSER SSH session. The browser sends
// key events (keysyms), not bytes, so each key-down is turned back into the bytes a terminal
// would send and fed to the same cmdGate a native SSH session uses (cmdgate.go: a guardrail on
// the typed line, not a boundary). When Enter would run a refused line the Enter is swallowed and
// Ctrl-C is sent in its place.
//
// What a key does is guacd's to say, so press() below is guacd's own key handling (1.6.0,
// src/terminal/terminal.c, __guac_terminal_send_key), quirks included: one flag per modifier
// whatever key set it, the number pad, Alt as an ESC in front. Where the two differ, the gate
// judges another line than the shell gets.
//
// Pasting is turned off while a list is active: a paste arrives as a clipboard (or pipe)
// stream the gate cannot read as keys, and a pasted newline would run a line unseen. The
// terminal pastes by itself too, what was selected in it: Ctrl+Shift+V, Cmd+V, and the middle
// and right mouse buttons.
//
// The terminal is one for everybody who types into it, so its line and modifiers are shared
// (guacTerm): a viewer in control has a gate of its own on the same terminal (another).
type guacCmdGate struct {
	*guacTerm
	swallowUp map[int]bool // key-ups owed for a swallowed key-down
	dropped   map[string]bool
}

type guacTerm struct {
	mu                     sync.Mutex
	g                      *cmdGate
	ctrl, alt, meta, shift bool // as guacd has them

	keyAt   time.Time   // when a key last went on
	shell   ranLine     // the prompt of the line being typed; its mu holds the next three too
	asks    string      // that prompt, when it asks for a password and is this line's
	began   time.Time   // when it was told of: the line's first key
	old     bool        // a line was dropped (Ctrl-C): a question still on the screen may be over
	answer  chan string // guacd's answers to ksAskLine: the line as it is shown
	unheard int         // questions in a row guacd did not answer: it is an older one
}

const pasteOff = "pasting is off while this resource has a command list"

func newGuacCmdGate(p *CommandPolicy) *guacCmdGate {
	return (&guacCmdGate{guacTerm: &guacTerm{g: newCmdGate(p), answer: make(chan string, 1)}}).another()
}

// another is the gate of one more connection that types into the same terminal.
func (k *guacCmdGate) another() *guacCmdGate {
	return &guacCmdGate{guacTerm: k.guacTerm, swallowUp: map[int]bool{}, dropped: map[string]bool{}}
}

// setAlt follows a full-screen program (guacd's captivo-altscreen), whose keys are not shell lines.
func (k *guacCmdGate) setAlt(on bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if on {
		k.g.shown([]byte("\x1b[?1049h"))
	} else {
		k.g.shown([]byte("\x1b[?1049l"))
	}
}

const (
	ksControlL = 0xffe3
	ksReturn   = 0xff0d
	ksKPEnter  = 0xff8d
)

// Keys that send a sequence of their own.
var ksSequence = map[int]string{
	0xff1b: "\x1b", 0xff09: "\t", 0xff89: "\t", ksReturn: "\r", ksKPEnter: "\r", 0xff08: "\x7f",
	0xff50: "\x1b[1~", 0xff95: "\x1b[1~", 0xff57: "\x1b[4~", 0xff9c: "\x1b[4~", // Home, End
	0xff51: "\x1b[D", 0xff96: "\x1b[D", 0xff52: "\x1b[A", 0xff97: "\x1b[A", // Left, Up
	0xff53: "\x1b[C", 0xff98: "\x1b[C", 0xff54: "\x1b[B", 0xff99: "\x1b[B", // Right, Down
	0xff55: "\x1b[5~", 0xff9a: "\x1b[5~", 0xff56: "\x1b[6~", 0xff9b: "\x1b[6~", // Page up, down
	0xff63: "\x1b[2~", 0xff9e: "\x1b[2~", 0xffff: "\x1b[3~", 0xff9f: "\x1b[3~", // Insert, Delete
}

// modifier notes a modifier key; false for any other key.
func (k *guacCmdGate) modifier(keysym int, down bool) bool {
	switch keysym {
	case 0xffe3, 0xffe4:
		k.ctrl = down
	case 0xffe7, 0xffe8:
		k.meta = down
	case 0xffe9, 0xffea:
		k.alt = down
	case 0xffe1, 0xffe2:
		k.shift = down
	default:
		return false
	}
	return true
}

// sendsSequence: cursor and editing keys, F keys and Tab, whose bytes depend on the modifiers.
func sendsSequence(keysym int) bool {
	switch {
	case keysym >= 0xff50 && keysym <= 0xff57, keysym >= 0xff95 && keysym <= 0xff9c, // Home..End, and on the number pad
		keysym >= 0xffbe && keysym <= 0xffc9, keysym >= 0xff91 && keysym <= 0xff94, // F keys
		keysym == 0xff63, keysym == 0xff9e, keysym == 0xffff, keysym == 0xff9f, // Insert, Delete
		keysym == 0xff09, keysym == 0xff89: // Tab
		return true
	}
	return false
}

// unknown: a key whose effect on the shell's line cannot be told.
func (k *guacCmdGate) unknown() {
	if !k.g.alt.on {
		k.g.esc = 0
		k.g.lost()
	}
}

// press is what guacd sends to the shell for a key-down, nil for nothing. paste: it would paste.
func (k *guacCmdGate) press(keysym int) (b []byte, paste bool) {
	switch {
	case (keysym == 'V' && k.ctrl) || (keysym == 'v' && k.meta):
		return nil, true
	case (keysym == 'C' && k.ctrl) || (keysym == 'c' && k.meta):
		return nil, false
	case k.shift && (keysym == 0xff55 || keysym == 0xff56): // scrolls the terminal
		return nil, false
	}
	if (k.ctrl || k.alt || k.shift) && sendsSequence(keysym) {
		// As an xterm guacd sends these with the modifier in the sequence (guacd/xterm-keys.patch), as a
		// Linux console it does not. Either way the cursor may be anywhere in the line now.
		k.unknown()
		return nil, false
	}
	if k.alt {
		b = append(b, 0x1b)
	}
	if k.ctrl {
		switch {
		case keysym >= '@' && keysym <= '_':
			return append(b, byte(keysym-'@')), false
		case keysym >= 'a' && keysym <= 'z':
			return append(b, byte(keysym-'a'+1)), false
		case keysym == '?':
			return append(b, 0x7f), false
		case keysym == '2':
			return append(b, 0), false
		case keysym >= '3' && keysym <= '7':
			return append(b, byte(keysym-'3'+0x1b)), false
		}
		return b, false
	}
	switch {
	case keysym&0xfffff800 == 0x0100d800: // half a character: guacd sends its three bytes as they are
		c := keysym & 0xffff
		return append(b, byte(0xe0|c>>12), byte(0x80|c>>6&0x3f), byte(0x80|c&0x3f)), false
	case keysym <= 0xff || keysym&0xffff0000 == 0x01000000:
		return utf8.AppendRune(b, rune(keysym&0xffff)), false
	case keysym >= 0xffaa && keysym <= 0xffb9: // number pad
		return append(b, byte(keysym-0xff80)), false
	case keysym >= 0xffbe && keysym <= 0xffc9, keysym >= 0xff91 && keysym <= 0xff94:
		// F keys. What a shell makes of them is its own affair: the line can no longer be told.
		k.unknown()
		return b, false
	}
	return append(b, ksSequence[keysym]...), false
}

func ctrlC() []byte {
	return bytes.Join([][]byte{
		encodeInstruction("key", strconv.Itoa(ksControlL), "1"),
		encodeInstruction("key", "99", "1"),
		encodeInstruction("key", "99", "0"),
		encodeInstruction("key", strconv.Itoa(ksControlL), "0"),
	}, nil)
}

// ksAskLine is a key no keyboard has: the patched guacd sends nothing to the shell for it and
// tells the line the cursor is on (guacd/command-line-notice.patch). An older one ignores it.
const ksAskLine = 0xfdf0

const (
	askAfter = 150 * time.Millisecond // since the last key: what it did must show first
	askMost  = 400 * time.Millisecond
)

// line takes guacd's notice of the terminal's line (lineInstruction).
func (k *guacTerm) line(phase, before, after string) {
	k.shell.mu.Lock()
	defer k.shell.mu.Unlock()
	switch phase {
	case "p":
		k.shell.prompted(before+after, len(before))
		k.asks = ""
		if !passwordPromptTail.MatchString(before) {
			k.old = false
		} else if !k.old {
			k.asks, k.began = strings.TrimRight(before+after, " "), time.Now()
		}
	case "q":
		select {
		case k.answer <- before + after:
		default:
		}
	}
}

// ended: the line is over, and its prompt is not the next line's.
func (k *guacTerm) ended(dropped bool) {
	k.shell.mu.Lock()
	defer k.shell.mu.Unlock()
	k.old = k.old || dropped
	k.asks = ""
}

// runs: this key-down makes the shell run its line.
func (k *guacCmdGate) runs(in guacInst) bool {
	if in.op != "key" || len(in.args) < 2 || in.args[1] != "1" {
		return false
	}
	switch keysym, _ := strconv.Atoi(in.args[0]); keysym {
	case ksReturn, ksKPEnter:
		return true
	case 'j', 'm', 'o', 'J', 'M', 'O':
		return k.ctrl
	}
	return false
}

// parts cuts a message before each Enter, so that what comes before it can show first.
func (k *guacCmdGate) parts(raw []byte) [][]byte {
	insts, err := splitInstructions(raw)
	if err != nil || len(insts) < 2 {
		return [][]byte{raw}
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	var out [][]byte
	var cur []byte
	for _, in := range insts {
		if len(cur) > 0 && k.runs(in) {
			out, cur = append(out, cur), nil
		}
		cur = append(cur, in.raw...)
	}
	return append(out, cur)
}

// look asks guacd, before an Enter goes on, for the line the terminal shows, where a deny list
// needs it, and whether it answers a question for a password. Not with k.mu held: the answer comes with what guacd sends.
func (k *guacCmdGate) look(part []byte, write func([]byte) error) {
	insts, err := splitInstructions(part)
	if err != nil || len(insts) == 0 {
		return
	}
	k.mu.Lock()
	k.shell.mu.Lock()
	asks, began := k.asks, k.began
	k.shell.mu.Unlock()
	ask := k.runs(insts[0]) && !k.alt && k.unheard < 2 && (asks != "" || k.g.needsLook())
	wait := askAfter - time.Since(k.keyAt)
	k.mu.Unlock()
	if !ask {
		return
	}
	time.Sleep(wait)
	select {
	case <-k.answer:
	default:
	}
	key := strconv.Itoa(ksAskLine)
	if write(append(encodeInstruction("key", key, "1"), encodeInstruction("key", key, "0")...)) != nil {
		return
	}
	select {
	case line := <-k.answer:
		k.mu.Lock()
		k.shell.mu.Lock()
		k.g.onScreen = k.shell.command(line)
		k.shell.mu.Unlock()
		// As in a native session (answersSecret): nothing of it was shown, though there was time to.
		k.g.hidden = asks != "" && time.Since(began) >= humanLine && strings.TrimRight(line, "* ") == asks
		k.unheard = 0
		k.mu.Unlock()
	case <-time.After(askMost):
		k.mu.Lock()
		k.unheard++
		k.mu.Unlock()
	}
}

// process takes one browser message and returns what to forward to guacd, and the notices to show.
func (k *guacCmdGate) process(raw []byte) ([]byte, []string) {
	insts, err := splitInstructions(raw)
	if err != nil {
		return nil, nil
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	var out bytes.Buffer
	var notices []string
	for _, in := range insts {
		op, args := in.op, in.args
		switch {
		case (op == "clipboard" || op == "pipe") && len(args) >= 1:
			k.dropped[args[0]] = true
			notices = append(notices, pasteOff)
			continue
		case (op == "blob" || op == "end") && len(args) >= 1 && k.dropped[args[0]]:
			if op == "end" {
				delete(k.dropped, args[0])
			}
			continue
		case op == "mouse" && len(args) >= 3:
			mask, ok := plainInt(args[2])
			if !ok {
				continue
			}
			if mask&(mouseMiddle|mouseRight) != 0 {
				moved := append([]string{"mouse"}, args...)
				moved[3] = strconv.Itoa(mask &^ (mouseMiddle | mouseRight))
				out.Write(encodeInstruction(moved...))
				continue
			}
			out.Write(in.raw)
			continue
		case op != "key":
			out.Write(in.raw)
			continue
		}
		keysym, _ := strconv.Atoi(args[0])
		if keysym == ksAskLine {
			continue // ours
		}
		down := args[1] == "1"
		if k.modifier(keysym, down) {
			out.Write(in.raw)
			continue
		}
		if !down {
			if k.swallowUp[keysym] {
				delete(k.swallowUp, keysym)
				continue
			}
			out.Write(in.raw)
			continue
		}
		b, paste := k.press(keysym)
		if paste {
			k.swallowUp[keysym] = true
			notices = append(notices, pasteOff)
			continue
		}
		if len(b) == 0 {
			out.Write(in.raw)
			continue
		}
		_, refused := k.g.filter(b)
		k.keyAt = time.Now()
		if c := b[len(b)-1]; c == '\r' || c == '\n' || c == 0x0f || c == 0x03 {
			k.ended(c == 0x03 || len(refused) > 0)
		}
		if len(refused) == 0 {
			out.Write(in.raw)
			continue
		}
		// The Enter is replaced by Ctrl-C: the shell drops the line and shows a fresh prompt.
		k.swallowUp[keysym] = true
		out.Write(ctrlC())
		k.ctrl = false // its last key-up
		for _, why := range refused {
			notices = append(notices, "Command refused ("+why+")")
		}
	}
	return out.Bytes(), notices
}

const (
	mouseMiddle = 2
	mouseRight  = 4
)
