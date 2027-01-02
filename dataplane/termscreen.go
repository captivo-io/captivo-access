package main

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// termScreen follows what a terminal shows, as far as needed to read the line the cursor is
// on: a shell's own editing (history, completion, search) is only visible there. It is no
// full emulator: colours, character sets and modes that do not move text are ignored.
//
// onLine is called when the program ends the line the cursor is on, before the cursor
// moves, outside full-screen programs; line gives it.
type termScreen struct {
	cols, rows  int
	cells       [][]rune // 0 is a cell nothing was written to, or the second half of a wide character
	wrapped     []bool   // the row goes on in the next one
	row, col    int
	full        bool // the cursor is behind the last column: the next character wraps
	top, bottom int
	savedRow    int
	savedCol    int
	alt         bool

	state byte // parser: 0 text, 'e' after ESC, '[' CSI, ']' a string up to ST, '(' one more byte
	seq   []byte
	part  []byte // the start of a character cut across two reads

	onLine func()
	onDown func() // the cursor moves down without ending the line
}

const (
	termMaxCols = 1000
	termMaxRows = 500
	// What a CSI sequence or a line may take; more is no terminal talking.
	termMaxSeq  = 256
	termMaxLine = 4096
)

func newTermScreen(cols, rows int) *termScreen {
	s := &termScreen{}
	s.resize(cols, rows)
	return s
}

func clampSize(v, def, most int) int {
	if v <= 0 {
		return def
	}
	return min(v, most)
}

// resize keeps the rows around the cursor. Programs redraw their line after it.
func (s *termScreen) resize(cols, rows int) {
	cols, rows = clampSize(cols, 80, termMaxCols), clampSize(rows, 24, termMaxRows)
	if cols == s.cols && rows == s.rows {
		return
	}
	cells, wrapped := make([][]rune, rows), make([]bool, rows)
	from := max(0, s.row-rows+1)
	for i := range cells {
		cells[i] = make([]rune, cols)
		if i+from < len(s.cells) {
			copy(cells[i], s.cells[i+from])
			wrapped[i] = s.wrapped[i+from] && cols == s.cols
		}
	}
	s.cells, s.wrapped, s.cols, s.rows = cells, wrapped, cols, rows
	s.row, s.col, s.full = s.row-from, min(s.col, cols-1), false
	s.top, s.bottom = 0, rows-1
}

// line is the line the cursor is on (rows the terminal wrapped are one), and where in it the cursor is.
func (s *termScreen) line() (text string, cursor int) {
	first, last := s.row, s.row
	for first > 0 && s.wrapped[first-1] {
		first--
	}
	for last < s.rows-1 && s.wrapped[last] {
		last++
	}
	var b strings.Builder
	for r := first; r <= last && b.Len() < termMaxLine; r++ {
		if r == s.row {
			cursor = b.Len() + len(cellText(s.cells[r][:s.cursorCol()], false))
		}
		b.WriteString(cellText(s.cells[r], r == last))
	}
	return b.String(), min(cursor, b.Len())
}

func (s *termScreen) cursorCol() int {
	if s.full {
		return s.cols
	}
	return s.col
}

// cellText is the cells as text. Cells nothing was written to are spaces, except at the end.
func cellText(cells []rune, trim bool) string {
	var b strings.Builder
	for i, r := range cells {
		switch {
		case r != 0:
			b.WriteRune(r)
		case i > 0 && cells[i-1] != 0 && runeWidth(cells[i-1]) == 2:
		default:
			b.WriteByte(' ')
		}
	}
	if trim {
		return strings.TrimRight(b.String(), " ")
	}
	return b.String()
}

func (s *termScreen) write(b []byte) {
	if len(s.part) > 0 {
		b = append(s.part, b...)
		s.part = nil
	}
	for len(b) > 0 {
		if c := b[0]; c < 0x80 || s.state != 0 {
			s.byte(c)
			b = b[1:]
			continue
		}
		if !utf8.FullRune(b) {
			s.part = append([]byte(nil), b...)
			return
		}
		r, n := utf8.DecodeRune(b)
		s.put(r)
		b = b[n:]
	}
}

func (s *termScreen) byte(c byte) {
	switch s.state {
	case 'e':
		s.escape(c)
		return
	case '(':
		s.state = 0
		return
	case ']':
		if c == 0x07 || c == 0x18 || c == 0x1a {
			s.state = 0
		} else if c == 0x1b {
			s.state = 'e' // ESC \ ends it; any other sequence does too
		}
		return
	case '[':
		switch {
		case c == 0x1b:
			s.state = 'e'
		case c == 0x18 || c == 0x1a:
			s.state = 0
		case c < 0x20: // acts in the middle of a sequence
			s.control(c)
		case c >= 0x40 && c <= 0x7e:
			s.state = 0
			s.csi(c)
		case len(s.seq) < termMaxSeq:
			s.seq = append(s.seq, c)
		}
		return
	}
	if c == 0x1b {
		s.state = 'e'
	} else if c < 0x20 {
		s.control(c)
	} else if c != 0x7f {
		s.put(rune(c))
	}
}

func (s *termScreen) control(c byte) {
	switch c {
	case '\r':
		s.col, s.full = 0, false
	case '\n', 0x0b, 0x0c:
		if s.onLine != nil && !s.alt {
			s.onLine()
		}
		s.wrapped[s.row] = false
		s.down()
	case 0x08:
		if s.full {
			s.full = false
		} else if s.col > 0 {
			s.col--
		}
	case '\t':
		s.col = min(s.cols-1, (s.col/8+1)*8)
	}
}

func (s *termScreen) escape(c byte) {
	s.state = 0
	switch c {
	case '[':
		s.state, s.seq = '[', s.seq[:0]
	case ']', 'P', 'X', '^', '_':
		s.state = ']'
	case '(', ')', '*', '+', '#', '%', ' ':
		s.state = '('
	case 0x1b:
		s.state = 'e'
	case '7':
		s.savedRow, s.savedCol = s.row, s.col
	case '8':
		s.move(s.savedRow, s.savedCol)
	case 'D':
		s.down()
	case 'E':
		s.col, s.full = 0, false
		s.down()
	case 'M':
		if s.row == s.top {
			s.scroll(s.top, -1)
		} else if s.row > 0 {
			s.row--
		}
	case 'c':
		s.erase(0, 0, s.rows-1, s.cols)
		s.row, s.col, s.full, s.alt = 0, 0, false, false
		s.top, s.bottom = 0, s.rows-1
	}
}

func (s *termScreen) leave() {
	if s.onDown != nil && !s.alt {
		s.onDown()
	}
}

func (s *termScreen) down() {
	if s.row == s.bottom {
		s.scroll(s.top, 1)
	} else if s.row < s.rows-1 {
		s.row++
	}
}

// scroll moves the rows from `from` to the bottom of the scrolling region up by n (down when negative).
func (s *termScreen) scroll(from, n int) {
	if from > s.bottom {
		return
	}
	size := s.bottom - from + 1
	for range min(max(n, -n), size) {
		if n > 0 {
			spare := s.cells[from]
			copy(s.cells[from:s.bottom], s.cells[from+1:s.bottom+1])
			copy(s.wrapped[from:s.bottom], s.wrapped[from+1:s.bottom+1])
			clear(spare)
			s.cells[s.bottom], s.wrapped[s.bottom] = spare, false
		} else {
			spare := s.cells[s.bottom]
			copy(s.cells[from+1:s.bottom+1], s.cells[from:s.bottom])
			copy(s.wrapped[from+1:s.bottom+1], s.wrapped[from:s.bottom])
			clear(spare)
			s.cells[from], s.wrapped[from] = spare, false
		}
	}
}

func (s *termScreen) move(row, col int) {
	s.row, s.col, s.full = max(0, min(row, s.rows-1)), max(0, min(col, s.cols-1)), false
}

// erase clears from (r0, c0) up to, and without, column c1 of row r1.
func (s *termScreen) erase(r0, c0, r1, c1 int) {
	for r := r0; r <= r1; r++ {
		a, z := 0, s.cols
		if r == r0 {
			a = c0
		}
		if r == r1 {
			z = c1
		}
		clear(s.cells[r][min(a, z):z])
		if z == s.cols {
			s.wrapped[r] = false
		}
	}
}

func (s *termScreen) put(r rune) {
	w := runeWidth(r)
	if w == 0 || r == utf8.RuneError {
		return
	}
	if s.full || s.col+w > s.cols {
		s.wrapped[s.row] = true
		s.down()
		s.col, s.full = 0, false
	}
	s.cells[s.row][s.col] = r
	if w == 2 && s.col+1 < s.cols {
		s.cells[s.row][s.col+1] = 0
	}
	if s.col += w; s.col >= s.cols {
		s.col, s.full = s.cols-1, true
	}
}

func (s *termScreen) csi(final byte) {
	p := string(s.seq)
	private := p != "" && p[0] >= '<' && p[0] <= '?'
	if private {
		if p[0] == '?' && (final == 'h' || final == 'l') {
			for _, m := range strings.Split(p[1:], ";") {
				if m == "1049" || m == "1047" || m == "47" {
					s.setAlt(final == 'h')
				}
			}
		}
		return
	}
	if p != "" && p[len(p)-1] < 0x30 { // an intermediate byte: cursor shapes and the like
		return
	}
	args := strings.Split(p, ";")
	arg := func(i, def int) int {
		if i >= len(args) || args[i] == "" {
			return def
		}
		n := 0
		for _, c := range args[i] {
			if c < '0' || c > '9' || n > 9999 {
				break
			}
			n = n*10 + int(c-'0')
		}
		return n
	}
	n := max(1, arg(0, 1))
	line := s.cells[s.row]
	switch final {
	case 'A':
		s.move(s.row-n, s.col)
	case 'B', 'e':
		s.leave()
		s.move(s.row+n, s.col)
	case 'C', 'a':
		s.move(s.row, s.col+n)
	case 'D':
		s.move(s.row, s.col-n)
	case 'E':
		s.leave()
		s.move(s.row+n, 0)
	case 'F':
		s.move(s.row-n, 0)
	case 'G', '`':
		s.move(s.row, n-1)
	case 'd':
		s.move(n-1, s.col)
	case 'H', 'f':
		s.move(n-1, max(1, arg(1, 1))-1)
	case 'J':
		switch arg(0, 0) {
		case 0:
			s.erase(s.row, s.col, s.rows-1, s.cols)
		case 1:
			s.erase(0, 0, s.row, s.col+1)
		case 2, 3:
			s.erase(0, 0, s.rows-1, s.cols)
		}
	case 'K':
		switch arg(0, 0) {
		case 0:
			s.erase(s.row, s.col, s.row, s.cols)
		case 1:
			s.erase(s.row, 0, s.row, s.col+1)
		case 2:
			s.erase(s.row, 0, s.row, s.cols)
		}
	case 'X':
		clear(line[s.col:min(s.cols, s.col+n)])
	case 'P':
		n = min(n, s.cols-s.col)
		copy(line[s.col:], line[s.col+n:])
		clear(line[s.cols-n:])
	case '@':
		n = min(n, s.cols-s.col)
		copy(line[s.col+n:], line[s.col:])
		clear(line[s.col : s.col+n])
	case 'L', 'M':
		if s.row >= s.top && s.row <= s.bottom {
			if final == 'L' {
				n = -n
			}
			s.scroll(s.row, n)
		}
	case 'S':
		s.scroll(s.top, n)
	case 'T':
		s.scroll(s.top, -n)
	case 'r':
		t, b := n-1, arg(1, s.rows)-1
		if b < 0 || b >= s.rows {
			b = s.rows - 1
		}
		if t < b {
			s.top, s.bottom = t, b
			s.move(0, 0)
		}
	case 's':
		s.savedRow, s.savedCol = s.row, s.col
	case 'u':
		s.move(s.savedRow, s.savedCol)
	}
}

// setAlt: what a full-screen program draws is not read, so its screen need not be kept apart;
// the shell's prompt comes on a line of its own after it.
func (s *termScreen) setAlt(on bool) {
	if s.alt == on {
		return
	}
	s.alt = on
	if on {
		s.savedRow, s.savedCol = s.row, s.col
	} else {
		s.move(s.savedRow, s.savedCol)
	}
	s.erase(0, 0, s.rows-1, s.cols)
	s.top, s.bottom = 0, s.rows-1
}

// runeWidth is how many columns a character takes: none for marks that join the one before.
func runeWidth(r rune) int {
	switch {
	case r < 0x300:
		return 1
	case unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf):
		return 0
	case r >= 0x1100 && r <= 0x115f, r >= 0x2e80 && r <= 0xa4cf && r != 0x303f, r >= 0xac00 && r <= 0xd7a3,
		r >= 0xf900 && r <= 0xfaff, r >= 0xfe30 && r <= 0xfe6f, r >= 0xff00 && r <= 0xff60, r >= 0xffe0 && r <= 0xffe6,
		r >= 0x1f300 && r <= 0x1f64f, r >= 0x1f680 && r <= 0x1f6ff, r >= 0x1f900 && r <= 0x1f9ff, r >= 0x20000 && r <= 0x3fffd:
		return 2
	}
	return 1
}
