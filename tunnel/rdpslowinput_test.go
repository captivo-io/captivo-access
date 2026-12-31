package tunnel

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func slowEvent(typ uint16, d ...byte) []byte {
	b := binary.LittleEndian.AppendUint16([]byte{1, 2, 3, 4}, typ)
	return append(b, append(d, make([]byte, 6-len(d))...)...)
}

func sharePDU(typ2, comp byte, body []byte) []byte {
	b := binary.LittleEndian.AppendUint16(nil, uint16(18+len(body)))
	b = append(b, 0x17, 0, 0xEA, 3, 1, 0, 1, 0, 0, 1, 0, 0, typ2, comp, 0, 0)
	return append(b, body...)
}

func inputBody(events ...[]byte) []byte {
	return append(binary.LittleEndian.AppendUint16(nil, uint16(len(events))), append([]byte{0, 0}, bytes.Join(events, nil)...)...)
}

func onChannel(ch uint16, user []byte) []byte {
	b := []byte{3, 0, 0, 0, 2, 0xF0, 0x80, 25 << 2, 0, 6, 0, 0, 0x70, 0x80 | byte(len(user)>>8), byte(len(user))}
	binary.BigEndian.PutUint16(b[10:], ch)
	b = append(b, user...)
	binary.BigEndian.PutUint16(b[2:], uint16(len(b)))
	return b
}

func TestSlowPathInputReadsAsFastPath(t *testing.T) {
	body := inputBody(
		slowEvent(0x0000, 0, 0, 4),               // Caps Lock on
		slowEvent(0x0004, 0, 0x01, 0x1D),         // right Ctrl down (extended)
		slowEvent(0x0004, 0, 0x81, 0x1D),         // and up
		slowEvent(0x0005, 0, 0, 0x1F, 0x01),      // ğ
		slowEvent(0x8001, 0, 0x90, 10, 0, 20, 0), // left button down at 10,20
	)
	fast, ok := RdpSlowPathInput(onChannel(1003, sharePDU(28, 0, body)))
	want := []byte{0, 0x80, 18, 5, 0x64, 0x02, 0x1D, 0x03, 0x1D, 0x80, 0x1F, 0x01, 0x20, 0, 0x90, 10, 0, 20, 0}
	want[2] = byte(len(want))
	if !ok || len(fast) != 1 || !bytes.Equal(fast[0], want) {
		t.Fatalf("%v %x, want %x", ok, fast, want)
	}
	if x, y, ok := RdpFastPathPointer(onChannel(1003, sharePDU(28, 0, body))); !ok || x != 10 || y != 20 {
		t.Fatalf("pointer %d,%d %v", x, y, ok)
	}
}

func TestSlowPathInputIsFoundHoweverItIsSent(t *testing.T) {
	key := inputBody(slowEvent(0x0004, 0, 0, 0x1E))
	// Behind another share PDU in the same packet.
	if fast, ok := RdpSlowPathInput(onChannel(1003, append(sharePDU(33, 0, make([]byte, 8)), sharePDU(28, 0, key)...))); !ok || len(fast) != 1 {
		t.Fatal("input behind another PDU was missed")
	}
	// Marked compressed or cut short: still input, though unread.
	if fast, ok := RdpSlowPathInput(onChannel(1003, sharePDU(28, 0x20, key))); !ok || fast != nil {
		t.Fatal("a compressed input PDU was not taken as input")
	}
	if _, ok := RdpSlowPathInput(onChannel(1003, sharePDU(28, 0, nil))); !ok {
		t.Fatal("an empty input PDU was not taken as input")
	}
	many := make([][]byte, 300)
	for i := range many {
		many[i] = slowEvent(0x0004, 0, 0, 0x1E)
	}
	if fast, _ := RdpSlowPathInput(onChannel(1003, sharePDU(28, 0, inputBody(many...)))); len(fast) != 2 || fast[0][3] != 255 || fast[1][3] != 45 {
		t.Fatal("300 events did not become two PDUs")
	}
}

func TestOtherClientPDUsAreNotInput(t *testing.T) {
	key := sharePDU(28, 0, inputBody(slowEvent(0x0004, 0, 0, 0x1E)))
	for name, pdu := range map[string][]byte{
		"a virtual channel": onChannel(1004, key),
		"another data PDU":  onChannel(1003, sharePDU(35, 0, make([]byte, 12))),
		"a fast-path PDU":   {4, 4, 0, 0x1E},
		"a short one":       {3, 0, 0, 8, 2, 0xf0, 0x80, 0},
		"a connect initial": append([]byte{3, 0, 0, 40, 2, 0xf0, 0x80, 0x7f, 0x65}, make([]byte, 31)...),
	} {
		if _, ok := RdpSlowPathInput(pdu); ok {
			t.Errorf("%s was taken as input", name)
		}
	}
	for i := range key { // cut anywhere: no panic
		RdpSlowPathInput(onChannel(1003, key[:i]))
	}
}
