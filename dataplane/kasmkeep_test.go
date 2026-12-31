package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestAnIsolatedBrowserWaitsForItsPhone(t *testing.T) {
	setTimes(t, 300*time.Millisecond, time.Second)
	// A screen that answers an upgrade and then stays connected.
	screen, _ := net.Listen("tcp", "127.0.0.1:0")
	defer screen.Close()
	go func() {
		for {
			c, err := screen.Accept()
			if err != nil {
				return
			}
			go func() {
				buf := make([]byte, 4096)
				_, _ = c.Read(buf)
				_, _ = c.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello"))
				for { // as Xvnc does, until the other side closes
					if _, err := c.Read(buf); err != nil {
						_ = c.Close()
						return
					}
				}
			}()
		}
	}()
	addr := screen.Addr().String()
	k := &keptKasm{backendAddr: addr, dial: func() (net.Conn, error) { return net.Dial("tcp", addr) }, left: time.Now()}
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !k.show(kasmMount{prefix: "/kasm-tunnel", framedBy: "'self'"}, w, r) {
			http.Error(w, "gone", http.StatusGone)
		}
	}))
	defer web.Close()
	connect := func() net.Conn {
		t.Helper()
		c, err := net.Dial("tcp", web.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		_, _ = c.Write([]byte("GET /kasm-tunnel/websockify HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"))
		buf := make([]byte, 4096)
		if n, _ := c.Read(buf); string(buf[9:min(n, 12)]) != "101" {
			t.Fatalf("not connected: %q", buf[:n])
		}
		return c
	}
	done := make(chan struct{})
	first := connect()
	go func() { k.wait(); close(done) }()
	_ = first.Close()
	time.Sleep(100 * time.Millisecond)
	second := connect() // back in time
	time.Sleep(600 * time.Millisecond)
	select {
	case <-done:
		t.Fatal("ended while its user was there")
	default:
	}
	third := connect() // the second is dead without saying so
	_ = third.Close()
	_ = second.Close()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("still waiting for a user who did not come back")
	}
	if k.show(kasmMount{}, httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil)) {
		t.Error("shown after it ended")
	}
}

func TestKeepNames(t *testing.T) {
	for in, want := range map[string]string{"": "", "short": "", "0b0a7c1e-6a53-4a0e-9d8e-1f2a3b4c5d6e": "0b0a7c1e-6a53-4a0e-9d8e-1f2a3b4c5d6e", "0123456789abcdef;x=1": ""} {
		if got := parseKasmKeep(in); got != want {
			t.Errorf("parseKasmKeep(%q) = %q", in, got)
		}
	}
}

func TestAnEndedNameOpensNoOtherBrowser(t *testing.T) {
	s := keptKasms{m: map[string]*keptKasm{}, ended: map[string]time.Time{}}
	if s.refused("a") {
		t.Fatal("refused before anything ended")
	}
	s.refuse("a")
	if !s.refused("a") || s.refused("b") {
		t.Fatal("the ended name must be refused, and no other")
	}
	s.ended["a"] = time.Now().Add(-endedNameFor - time.Second)
	if s.refused("a") {
		t.Fatal("refused for ever")
	}
	s.refuse("b")
	if len(s.ended) != 1 {
		t.Fatalf("old names are kept: %v", s.ended)
	}
}
