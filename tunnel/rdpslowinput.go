package tunnel

import "encoding/binary"

// A client's input can also come the older way, as a slow-path Input PDU
// (MS-RDPBCGR 2.2.8.1.1.3), whatever the server offers; some clients can be
// told to use only that. RdpSlowPathInput reads one and returns its events as
// fast-path input PDUs, so what follows the user's input (taking over a
// session, the typed-text log, the recorded pointer) reads one format.

const (
	mcsSendDataRequest = 25
	mcsGlobalChannel   = 1003 // the I/O channel: everything that is not a virtual channel
	rdpDataPDU         = 0x7
	rdpInputPDU2       = 28
	rdpCompressedPDU   = 0x20
	fastEventsPerPDU   = 255
)

// RdpSlowPathInput says whether a client PDU carries slow-path input, and the
// events it read in it. An input PDU it can't read (compressed, cut short) is
// still one, with the events before that point.
func RdpSlowPathInput(pdu []byte) (fast [][]byte, ok bool) {
	// TPKT (4), X.224 Data (02 F0 80), MCS Send Data Request: type, initiator
	// (2), channel (2), priority, length.
	if len(pdu) < 15 || pdu[0] != 3 || pdu[4] != 2 || pdu[5] != 0xF0 || pdu[7]>>2 != mcsSendDataRequest {
		return nil, false
	}
	if binary.BigEndian.Uint16(pdu[10:]) != mcsGlobalChannel {
		return nil, false
	}
	b := pdu[14:]
	if pdu[13]&0x80 != 0 {
		b = pdu[15:]
	}
	var events [][]byte
	// One share PDU after the other: Share Control Header (6), Share Data Header (12), body.
	for len(b) >= 18 {
		total := int(binary.LittleEndian.Uint16(b))
		one := b
		if total >= 18 && total <= len(b) {
			one = b[:total]
		}
		if binary.LittleEndian.Uint16(b[2:])&0x0F == rdpDataPDU && b[14] == rdpInputPDU2 {
			ok = true
			if b[15]&rdpCompressedPDU == 0 {
				events = append(events, slowInputEvents(one[18:])...)
			}
		}
		if total < 6 || total >= len(b) {
			break
		}
		b = b[total:]
	}
	for len(events) > 0 {
		n := min(len(events), fastEventsPerPDU)
		fast = append(fast, fastInputPDU(events[:n]))
		events = events[n:]
	}
	return fast, ok
}

// slowInputEvents turns TS_INPUT_PDU_DATA's events into fast-path ones.
func slowInputEvents(b []byte) [][]byte {
	if len(b) < 4 {
		return nil
	}
	count := int(binary.LittleEndian.Uint16(b))
	var out [][]byte
	for b = b[4:]; count > 0 && len(b) >= 12; count, b = count-1, b[12:] {
		typ, d := binary.LittleEndian.Uint16(b[4:]), b[6:12]
		flags := binary.LittleEndian.Uint16(d)
		var f byte
		if flags&0x8000 != 0 { // released
			f |= 1
		}
		switch typ {
		case 0x0000: // lock keys: pad (2), toggleFlags (4)
			out = append(out, []byte{3<<5 | d[2]&0x1F})
		case 0x0004: // key: flags, code, pad
			if flags&0x0100 != 0 {
				f |= 2
			}
			if flags&0x0200 != 0 {
				f |= 4
			}
			out = append(out, []byte{f, d[2]})
		case 0x0005: // character: flags, UTF-16 unit, pad
			out = append(out, []byte{4<<5 | f, d[2], d[3]})
		case 0x8001: // mouse, extended mouse, relative mouse: flags, x, y
			out = append(out, append([]byte{1 << 5}, d...))
		case 0x8002:
			out = append(out, append([]byte{2 << 5}, d...))
		case 0x8004:
			out = append(out, append([]byte{5 << 5}, d...))
		}
	}
	return out
}

// fastInputPDU: header with no count in it, a two-byte length, the count, the events.
func fastInputPDU(events [][]byte) []byte {
	b := []byte{0, 0, 0, byte(len(events))}
	for _, e := range events {
		b = append(b, e...)
	}
	b[1], b[2] = 0x80|byte(len(b)>>8), byte(len(b))
	return b
}
