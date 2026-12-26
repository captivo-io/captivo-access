package main

import (
	"encoding/binary"
	"errors"
	"strings"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// The calls in a SQL Server RPC request (MS-TDS 2.2.6.6), for the query log. One
// request can carry several calls, one after another, so every parameter has to
// be read to its end to find the next call.

var errMsRPC = errors.New("not readable as an RPC request")

const (
	msRPCNext     = 0xFF // another call follows
	msRPCNextSkip = 0xFE // another call follows, and the one before it is not run
	msRPCNextOld  = 0x80 // the same, before TDS 7.2
	msMaxCalls    = 1000 // logged of one request
	msEncrypted   = 0x08 // a parameter's status: Always Encrypted
)

// msRPCTexts names each call of an RPC request for the log: the statement it
// runs when it carries one, else EXEC and its name. cut: the request was longer
// than what was kept of it.
func msRPCTexts(b []byte, cut bool) []string {
	r := &msReader{b: msSkipHeaders(b)}
	r.old = len(r.b) == len(b)
	var out []string
	for calls := 1; len(r.b) > 0; calls++ {
		if calls > msMaxCalls {
			return append(out, "(more calls in the same request than are logged)")
		}
		text, logged := r.call(cut)
		if logged {
			out = append(out, text)
		}
		if r.err != nil {
			if cut {
				return append(out, "(the rest of the request is too long to log)")
			}
			return append(out, "(the rest of the request could not be read)")
		}
	}
	return out
}

// msReader reads a request front to back; after an error it returns zeros.
type msReader struct {
	b   []byte
	old bool // no headers: older than TDS 7.2
	err error
}

func (r *msReader) take(n int) []byte {
	if r.err != nil || n < 0 || n > len(r.b) {
		r.err = errMsRPC
		return nil
	}
	v := r.b[:n]
	r.b = r.b[n:]
	return v
}

func (r *msReader) u8() int {
	if v := r.take(1); v != nil {
		return int(v[0])
	}
	return 0
}

func (r *msReader) u16() int {
	if v := r.take(2); v != nil {
		return int(binary.LittleEndian.Uint16(v))
	}
	return 0
}

func (r *msReader) u32() uint32 {
	if v := r.take(4); v != nil {
		return binary.LittleEndian.Uint32(v)
	}
	return 0
}

func (r *msReader) name() string { return tunnel.FromUCS2(r.take(2 * r.u8())) }

// call reads one call with its parameters, and what separates it from the next.
func (r *msReader) call(cut bool) (text string, logged bool) {
	var id uint16
	name := ""
	if n := r.u16(); n == 0xFFFF {
		id = uint16(r.u16())
		name = msProcNames[id]
	} else {
		name = tunnel.FromUCS2(r.take(2 * n))
	}
	if r.err != nil {
		return "", false
	}
	if name == "" {
		name = "a system procedure"
	}
	text = "EXEC " + name
	if id == 4 || id == 12 {
		text += " (a prepared statement)"
	}
	if id == 0 { // the same procedures, called by name
		for known, n := range msProcNames {
			if _, ok := msTextParam[known]; ok && strings.EqualFold(n, name[strings.LastIndex(name, ".")+1:]) {
				id = known
			}
		}
	}
	want, carries := msTextParam[id]
	r.take(2) // option flags
	found := false
	for i := 0; r.err == nil && len(r.b) > 0; i++ {
		if c := r.b[0]; c == msRPCNext || c == msRPCNextSkip || (r.old && c == msRPCNextOld) {
			r.take(1)
			break
		}
		v := r.param()
		if carries && i == want && r.err == nil && v != nil {
			text, found = strings.TrimSpace(*v), true
		}
	}
	if carries && !found && cut && r.err != nil {
		text += " (statement too long to log)"
	}
	return text, !msHousekeeping[id]
}

// param reads one parameter, and returns its value when that is a string.
func (r *msReader) param() *string {
	r.name()
	status := r.u8()
	t := r.typeInfo()
	v, null := r.value(t)
	if status&msEncrypted != 0 { // the plain type and how the value is encrypted
		r.typeInfo()
		if r.u8() == 0 {
			r.name()
		}
		r.take(1 + 4 + 4 + 4 + 8 + 1)
	}
	if r.err != nil || null {
		return nil
	}
	var s string
	switch t.typ {
	case 0xE7, 0xEF: // NVARCHAR, NCHAR
		s = tunnel.FromUCS2(v[:len(v)&^1])
	case 0xA7, 0xAF, 0x27, 0x2F: // VARCHAR, CHAR and their old forms
		s = string(v)
	default:
		return nil
	}
	return &s
}

// How a type's values give their length.
const (
	msFixed = iota // always size bytes
	msLen8         // one byte; 0 is NULL
	msLen16        // two bytes; 0xFFFF is NULL
	msLen32        // four bytes; 0xFFFFFFFF is NULL
	msPLP          // eight bytes, then chunks
	msTable        // a table: columns, then rows
)

type msType struct {
	typ, form, size int
}

func (r *msReader) typeInfo() msType {
	t := msType{typ: r.u8()}
	switch t.typ {
	case 0x1F: // NULL
	case 0x30, 0x32: // INT1, BIT
		t.size = 1
	case 0x34: // INT2
		t.size = 2
	case 0x38, 0x3A, 0x3B, 0x7A: // INT4, DATETIM4, FLT4, MONEY4
		t.size = 4
	case 0x3C, 0x3D, 0x3E, 0x7F: // MONEY, DATETIME, FLT8, INT8
		t.size = 8
	case 0x24, 0x26, 0x68, 0x6D, 0x6E, 0x6F: // GUID, INTN, BITN, FLTN, MONEYN, DATETIMN
		t.form = msLen8
		r.take(1)
	case 0x37, 0x3F, 0x6A, 0x6C: // DECIMAL, NUMERIC and their nullable forms: size, precision, scale
		t.form = msLen8
		r.take(3)
	case 0x28: // DATE
		t.form = msLen8
	case 0x29, 0x2A, 0x2B: // TIME, DATETIME2, DATETIMEOFFSET: scale
		t.form = msLen8
		r.take(1)
	case 0x25, 0x2D: // the old VARBINARY, BINARY
		t.form = msLen8
		r.take(1)
	case 0x27, 0x2F: // the old VARCHAR, CHAR
		t.form = msLen8
		r.take(1)
		if !r.old {
			r.take(5) // collation
		}
	case 0xA5, 0xAD: // VARBINARY, BINARY
		t.form = msLen16
		if r.u16() == 0xFFFF {
			t.form = msPLP
		}
	case 0xA7, 0xAF, 0xE7, 0xEF: // VARCHAR, CHAR, NVARCHAR, NCHAR
		t.form = msLen16
		if r.u16() == 0xFFFF {
			t.form = msPLP
		}
		r.take(5)
	case 0xF5: // VECTOR: size, element type
		t.form = msLen16
		r.take(3)
	case 0x22, 0x62: // IMAGE, SQL_VARIANT
		t.form = msLen32
		r.take(4)
	case 0x23, 0x63: // TEXT, NTEXT
		t.form = msLen32
		r.take(4 + 5)
	case 0xF1: // XML, perhaps with its schema
		t.form = msPLP
		if r.u8() != 0 {
			r.name()
			r.name()
			r.take(2 * r.u16())
		}
	case 0xF4: // JSON
		t.form = msPLP
	case 0xF0: // a CLR type's three names
		t.form = msPLP
		r.name()
		r.name()
		r.name()
	case 0xF3: // a table type's three names
		t.form = msTable
		r.name()
		r.name()
		r.name()
	default:
		r.err = errMsRPC
	}
	return t
}

func (r *msReader) value(t msType) (v []byte, null bool) {
	switch t.form {
	case msLen8:
		n := r.u8()
		return r.take(n), n == 0 && t.typ != 0x27 && t.typ != 0x2F
	case msLen16:
		n := r.u16()
		if n == 0xFFFF {
			return nil, true
		}
		return r.take(n), false
	case msLen32:
		n := r.u32()
		if n == 0xFFFFFFFF {
			return nil, true
		}
		return r.take(int(n)), false
	case msPLP:
		total := r.take(8)
		if total == nil || binary.LittleEndian.Uint64(total) == ^uint64(0) {
			return nil, true
		}
		for {
			n := r.u32()
			if n == 0 || r.err != nil {
				return v, false
			}
			v = append(v, r.take(int(n))...)
		}
	case msTable:
		r.table()
		return nil, true
	}
	return r.take(t.size), t.size == 0
}

// table steps over a table-valued parameter.
func (r *msReader) table() {
	var cols []msType
	if n := r.u16(); n != 0xFFFF {
		for range n {
			r.take(4) // user type
			flags := r.u16()
			t := r.typeInfo()
			r.name()
			if t.typ == 0x1F { // no column has the NULL type; its values take no bytes, so rows of them cost work without costing size
				r.err = errMsRPC
			}
			if r.err != nil {
				return
			}
			if flags&0x0200 != 0 { // a column left at its default has no values in the rows
				continue
			}
			cols = append(cols, t)
		}
	}
	for r.err == nil {
		switch r.u8() {
		case 0x00: // the end of the metadata, then of the rows
			r.rows(cols)
			return
		case 0x10: // ORDER BY, UNIQUE: a column and a flag each
			r.take(3 * r.u16())
		case 0x11: // the columns' order
			r.take(2 * r.u16())
		default:
			r.err = errMsRPC
		}
	}
}

func (r *msReader) rows(cols []msType) {
	for r.err == nil {
		switch r.u8() {
		case 0x00:
			return
		case 0x01:
			for _, t := range cols {
				r.value(t)
			}
		default:
			r.err = errMsRPC
		}
	}
}
