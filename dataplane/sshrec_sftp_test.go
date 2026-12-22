package main

import (
	"bytes"
	"encoding/binary"
	"strconv"
	"testing"
)

func sftpPkt(typ byte, id uint32, fields ...any) []byte {
	body := []byte{typ}
	body = binary.BigEndian.AppendUint32(body, id)
	for _, f := range fields {
		switch v := f.(type) {
		case string:
			body = binary.BigEndian.AppendUint32(body, uint32(len(v)))
			body = append(body, v...)
		case uint32:
			body = binary.BigEndian.AppendUint32(body, v)
		case uint64:
			body = binary.BigEndian.AppendUint64(body, v)
		}
	}
	return append(binary.BigEndian.AppendUint32(nil, uint32(len(body))), body...)
}

type sftpLog struct {
	toClient [][]byte
	done     []string
	changes  []string
}

func newTestGate(mode string) (*sftpGate, *sftpLog) {
	l := &sftpLog{}
	g := newSftpGate(mode,
		func(p []byte) error { l.toClient = append(l.toClient, p); return nil },
		func(t sftpTransfer, partial bool) {
			dir := "down"
			if t.upload {
				dir = "up"
			}
			s := dir + " " + t.path
			if partial {
				s += " partial"
			}
			l.done = append(l.done, s+" "+itoa64(t.bytes))
		},
		func(op, path string, refused bool) {
			if refused {
				op += " refused"
			}
			l.changes = append(l.changes, op+" "+path)
		})
	return g, l
}

func itoa64(n int64) string { return strconv.FormatInt(n, 10) }

func TestSftpGateCountsATransferAndReportsItOnClose(t *testing.T) {
	g, l := newTestGate("allow")
	if fwd, _ := g.fromClient(sftpPkt(sftpOpen, 1, "/etc/hosts", uint32(0x01), uint32(0))); !fwd {
		t.Fatal("read refused")
	}
	g.fromServer(sftpPkt(sftpHandle, 1, "h1"))
	g.fromClient(sftpPkt(sftpRead, 2, "h1", uint64(0), uint32(4096)))
	g.fromServer(sftpPkt(sftpData, 2, "abc"))
	g.fromClient(sftpPkt(sftpClose, 3, "h1"))
	if len(l.done) != 1 || l.done[0] != "down /etc/hosts "+itoa64(3) {
		t.Fatalf("done %q", l.done)
	}
	// An upload left open when the channel ends is reported as partial.
	g.fromClient(sftpPkt(sftpOpen, 4, "/tmp/x", uint32(0x02|0x08), uint32(0)))
	g.fromServer(sftpPkt(sftpHandle, 4, "h2"))
	g.fromClient(sftpPkt(sftpWrite, 5, "h2", uint64(0), "hello"))
	g.finish()
	if len(l.done) != 2 || l.done[1] != "up /tmp/x partial "+itoa64(5) {
		t.Fatalf("done %q", l.done)
	}
}

func TestSftpGateRefusesWhatTheRuleForbids(t *testing.T) {
	g, l := newTestGate("no_upload")
	fwd, err := g.fromClient(sftpPkt(sftpOpen, 7, "/srv/app.conf", uint32(0x02|0x10), uint32(0)))
	if fwd || err != nil || len(l.toClient) != 1 {
		t.Fatalf("upload not refused: %v %v", fwd, err)
	}
	reply := l.toClient[0]
	if reply[4] != sftpStatus || binary.BigEndian.Uint32(reply[5:]) != 7 || binary.BigEndian.Uint32(reply[9:]) != sftpFxPermissionDenied {
		t.Fatalf("reply % x", reply)
	}
	if !bytes.Contains(reply, []byte("Uploads are off")) {
		t.Fatal("no reason in the reply")
	}
	if fwd, _ := g.fromClient(sftpPkt(sftpRemove, 8, "/srv/old")); fwd {
		t.Fatal("remove allowed with uploads off")
	}
	if fwd, _ := g.fromClient(sftpPkt(sftpOpen, 9, "/srv/app.conf", uint32(0x01), uint32(0))); !fwd {
		t.Fatal("download refused under no_upload")
	}
	if len(l.changes) != 2 || l.changes[0] != "upload refused /srv/app.conf" || l.changes[1] != "remove refused /srv/old" {
		t.Fatalf("changes %q", l.changes)
	}

	g2, _ := newTestGate("no_download")
	if fwd, _ := g2.fromClient(sftpPkt(sftpOpen, 1, "/etc/shadow", uint32(0x01), uint32(0))); fwd {
		t.Fatal("download allowed under no_download")
	}
	if fwd, _ := g2.fromClient(sftpPkt(sftpRename, 2, "/a", "/b")); !fwd {
		t.Fatal("rename refused under no_download")
	}
}

func TestSftpPacketReaderRejectsOversize(t *testing.T) {
	b := binary.BigEndian.AppendUint32(nil, sftpMaxPacket+1)
	if _, err := readSftpPacket(bytes.NewReader(b)); err != errSftpPacket {
		t.Fatalf("got %v", err)
	}
}

// Reading and writing are judged apart, on the open and on each request.
func TestSftpGateJudgesBothDirections(t *testing.T) {
	flagsOf := func(p []byte) uint32 { r := &sftpReader{b: p[9:]}; r.str(); return r.u32() }

	// no_download: a client that also asks to read what it uploads may only write it.
	g, l := newTestGate("no_download")
	open := sftpPkt(sftpOpen, 1, "/srv/a", uint32(0x01|0x02|0x08), uint32(0))
	if fwd, err := g.fromClient(open); !fwd || err != nil || flagsOf(open) != 0x02|0x08 {
		t.Fatalf("an upload: %v %v, flags %#x", fwd, err, flagsOf(open))
	}
	g.fromServer(sftpPkt(sftpHandle, 1, "h1"))
	if fwd, _ := g.fromClient(sftpPkt(sftpWrite, 2, "h1", uint64(0), "hello")); !fwd {
		t.Fatal("the upload's data was refused")
	}
	for _, p := range [][]byte{sftpPkt(sftpRead, 3, "h1", uint64(0), uint32(4096)), sftpPkt(sftpExtended, 4, "copy-data", "h1"), sftpPkt(33, 5)} {
		if fwd, _ := g.fromClient(p); fwd {
			t.Errorf("% x passed", p)
		}
	}
	g.fromClient(sftpPkt(sftpClose, 6, "h1"))
	if len(l.done) != 1 || l.done[0] != "up /srv/a 5" {
		t.Fatalf("done %q", l.done)
	}

	// no_upload: nothing that changes the server, extensions included.
	g, _ = newTestGate("no_upload")
	for _, p := range [][]byte{
		sftpPkt(sftpWrite, 1, "h", uint64(0), "x"), sftpPkt(sftpExtended, 2, "posix-rename@openssh.com", "/a", "/b"),
		sftpPkt(sftpExtended, 3, "hardlink@openssh.com", "/a", "/b"), sftpPkt(sftpExtended, 4, "lsetstat@openssh.com", "/a"), sftpPkt(sftpExtended, 5, "vendor@example.com"),
	} {
		if fwd, _ := g.fromClient(p); fwd {
			t.Errorf("% x passed", p)
		}
	}
	for _, p := range [][]byte{sftpPkt(sftpExtended, 6, "statvfs@openssh.com", "/"), sftpPkt(sftpExtended, 7, "limits@openssh.com"), sftpPkt(11, 8, "/srv"), sftpPkt(sftpRead, 9, "h", uint64(0), uint32(1))} {
		if fwd, _ := g.fromClient(p); !fwd {
			t.Errorf("% x refused", p)
		}
	}

	// allow: reading back from an upload's handle is reported as the download it is.
	g, l = newTestGate("allow")
	g.fromClient(sftpPkt(sftpOpen, 1, "/srv/a", uint32(0x03), uint32(0)))
	g.fromServer(sftpPkt(sftpHandle, 1, "h1"))
	g.fromClient(sftpPkt(sftpRead, 2, "h1", uint64(0), uint32(4096)))
	g.fromServer(sftpPkt(sftpData, 2, "secret"))
	g.fromClient(sftpPkt(sftpClose, 3, "h1"))
	if len(l.done) != 2 || l.done[1] != "down /srv/a 6" {
		t.Fatalf("done %q", l.done)
	}

	// The gate reads version 3 only, so that is what client and server speak.
	init := sftpPkt(sftpInit, 6)
	if fwd, _ := g.fromClient(init); !fwd || binary.BigEndian.Uint32(init[5:]) != 3 {
		t.Fatalf("INIT % x", init)
	}
}
