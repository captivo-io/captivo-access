package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func (g *fakeGuacd) fromViewers() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return strings.Join(g.viewed, "|")
}

func (l *linkLab) view(id string) *websocket.Conn {
	l.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, l.url+"/guac-view?session="+id, &websocket.DialOptions{Subprotocols: []string{"guacamole"}, HTTPHeader: http.Header{"Cookie": {"ca_session=token-admin1"}}})
	if err != nil {
		l.t.Fatal(err)
	}
	return c
}

// readAway keeps reading, so that the server never waits for this side.
func readAway(c *websocket.Conn) {
	for {
		if _, _, err := c.Read(context.Background()); err != nil {
			return
		}
	}
}

func typeAt(t *testing.T, c *websocket.Conn, text string) {
	t.Helper()
	for _, r := range text {
		sym := int(r)
		if r == '\r' {
			sym = ksReturn
		}
		send(t, c, string(keyMsg(sym, true))+string(keyMsg(sym, false)))
	}
}

func TestAViewerInControlIsHeldToTheCommandList(t *testing.T) {
	lab := newLinkLab(t)
	lab.cmds = deny("rm")
	user := lab.open("ann", "")
	lab.until(user, "step")
	id := lab.hub.List()[0].SessionID
	ls := lab.hub.Get(id)
	admin := lab.view(id)
	lab.until(admin, "step")

	// The user holds Ctrl when the admin takes control: it does not stay down for them.
	send(t, user, string(keyMsg(ksControlL, true)))
	eventually(t, "the user's Ctrl", func() bool { return lab.guacd.heard("key 65507 1") })
	if err := lab.hub.SetControl(id, "admin1"); err != nil {
		t.Fatal(err)
	}
	send(t, user, "3.nop;")
	eventually(t, "the user's Ctrl is let go", func() bool { return lab.guacd.heard("key 65507 0") })
	go readAway(user)

	typeAt(t, admin, "rm x\r")
	if n := lab.until(admin, "captivo-notice"); !strings.Contains(n[len(n)-1].args[0], "rm is on the deny list") {
		t.Errorf("the admin was told %q", n[len(n)-1].args)
	}
	eventually(t, "Ctrl-C in place of Enter", func() bool { return strings.Contains(lab.guacd.fromViewers(), "key 99 1") })
	if got := lab.guacd.fromViewers(); strings.Contains(got, "key 65293") {
		t.Errorf("the refused Enter went on: %s", got)
	}
	go readAway(admin)
	typeAt(t, admin, "ls\r")
	eventually(t, "an allowed line", func() bool { return strings.Contains(lab.guacd.fromViewers(), "key 65293 1") })

	// A line left half typed, and a key left down, when the admin closes the page.
	typeAt(t, admin, "rm y")
	send(t, admin, string(keyMsg(0xffe1, true)))
	eventually(t, "the admin's Shift", func() bool { return strings.Contains(lab.guacd.fromViewers(), "key 65505 1") })
	_ = admin.Close(websocket.StatusNormalClosure, "")
	eventually(t, "the admin's Shift is let go", func() bool { return strings.Contains(lab.guacd.fromViewers(), "key 65505 0") })
	eventually(t, "control goes back to the user", ls.vendorInputAllowed)
	typeAt(t, user, "\r")
	eventually(t, "the user's Enter is held back too", func() bool { return lab.guacd.heard("key 99 1") })
	if lab.guacd.heard("key 65293 1") {
		t.Error("the user ran the line the admin had typed")
	}
}

func TestWhatAViewerInControlTypesIsLogged(t *testing.T) {
	for _, tc := range []struct {
		viewer watcher
		by     string
	}{{watcher{id: "admin1"}, "admin"}, {watcher{id: "guest:1", name: "Ayşe", guest: true}, "guest"}} {
		ls := NewSessionHub().Register("s1", "site1", "u1", "ssh", "h", time.Now(), "c1", "conn", "guacd")
		var got []keyEvent
		ls.setGuacTyping(&guacTyping{keys: newKeyObserver("ssh", time.Now()), log: func(evs []keyEvent) { got = append(got, evs...) }})
		sent := ""
		in := newControllerInput(ls, tc.viewer, func(b []byte) error { sent += string(b); return nil }, func(string) {})
		press := func(text string) {
			for _, r := range text {
				if r == '\r' {
					r = ksReturn
				}
				if err := in.message(append(keyMsg(int(r), true), keyMsg(int(r), false)...)); err != nil {
					t.Fatal(err)
				}
			}
		}
		press("whoami\r")
		if sent != "" || len(got) != 0 {
			t.Fatalf("watching only: %q went on, %v logged", sent, got)
		}
		if err := ls.setControlAs(tc.viewer.id, tc.viewer.who(), false); err != nil {
			t.Fatal(err)
		}
		press("ls\rcat")
		ls.releaseControl(tc.viewer.id)
		_ = in.message([]byte("3.nop;"))
		if len(got) != 2 || got[0].Text != "ls" || got[1].Text != "cat" || got[0].By != tc.by || got[1].By != tc.by {
			t.Errorf("logged %+v, want ls and cat by %s", got, tc.by)
		}
	}
}

func TestEachTypistHasStreamsOfItsOwn(t *testing.T) {
	user := newGuacCmdGate(deny("rm"))
	admin := user.another()
	if out, notes := admin.process([]byte("9.clipboard,1.0,10.text/plain;")); len(out) != 0 || len(notes) != 1 {
		t.Fatalf("the admin pasted: %q %v", out, notes)
	}
	const blob = "4.blob,1.0,4.AAAA;"
	if out, _ := user.process([]byte(blob)); string(out) != blob {
		t.Errorf("the user's own stream 0 was cut off: %q", out)
	}
	if out, _ := admin.process([]byte(blob)); len(out) != 0 {
		t.Errorf("the admin's paste went on: %q", out)
	}
	// One line, whoever typed the first half of it.
	typeText(admin, "rm ")
	if out, notes := typeText(user, "x\r"); len(notes) != 1 || strings.Contains(out, "5.65293") {
		t.Errorf("the line was not judged as one: %v", notes)
	}
}
