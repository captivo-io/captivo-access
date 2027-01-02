package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// fakeScreen answers an upgrade and then stays connected, as Xvnc does.
func fakeScreen(t *testing.T) net.Listener {
	screen, _ := net.Listen("tcp", "127.0.0.1:0")
	t.Cleanup(func() { screen.Close() })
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
	return screen
}

func TestAnIsolatedBrowserWaitsForItsPhone(t *testing.T) {
	setTimes(t, 300*time.Millisecond, time.Second)
	screen := fakeScreen(t)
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

// A phone that sleeps leaves its connection open; only its page falls silent.
func TestASleepingPhoneIsAway(t *testing.T) {
	setTimes(t, 600*time.Millisecond, time.Second)
	was := kasmSilent
	kasmSilent = 200 * time.Millisecond
	t.Cleanup(func() { time.Sleep(50 * time.Millisecond); kasmSilent = was })
	addr := fakeScreen(t).Addr().String()
	var away atomic.Bool
	k := &keptKasm{backendAddr: addr, dial: func() (net.Conn, error) { return net.Dial("tcp", addr) }, left: time.Now(), away: &away}
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		k.show(kasmMount{prefix: "/kasm-tunnel", framedBy: "'self'"}, w, r)
	}))
	defer web.Close()
	phone, err := net.Dial("tcp", web.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer phone.Close()
	_, _ = phone.Write([]byte("GET /kasm-tunnel/websockify HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"))
	buf := make([]byte, 4096)
	if n, _ := phone.Read(buf); n < 12 || string(buf[9:12]) != "101" {
		t.Fatalf("not connected: %q", buf[:n])
	}
	done := make(chan struct{})
	go func() { k.wait(); close(done) }()
	over := func() bool {
		select {
		case <-done:
			return true
		default:
			return false
		}
	}
	// A page that never spoke (the one before this release) is left alone.
	time.Sleep(900 * time.Millisecond)
	if over() || away.Load() {
		t.Fatal("a page that never spoke counts as away")
	}
	for range 10 { // it speaks: there, well past the time a user may be away
		k.here()
		time.Sleep(90 * time.Millisecond)
	}
	if over() || away.Load() {
		t.Fatal("ended while its page was there")
	}
	time.Sleep(420 * time.Millisecond) // silent
	if over() || !away.Load() {
		t.Fatalf("a silent page: over %v, away %v", over(), away.Load())
	}
	k.here() // the phone woke up in time
	time.Sleep(300 * time.Millisecond)
	if over() {
		t.Fatal("ended although the phone woke up")
	}
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("still there for a phone that sleeps")
	}
	// Its open connection is closed too.
	_ = phone.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		if _, err := phone.Read(buf); err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				t.Fatal("the sleeping phone keeps its connection")
			}
			break
		}
	}
}

func TestAPhoneBackWhileItsBrowserStartsWaitsForIt(t *testing.T) {
	s := &keptKasms{m: map[string]*keptKasm{}, ended: map[string]time.Time{}}
	first, ok := s.begin(context.Background(), "a")
	if !ok {
		t.Fatal("the first was not let in")
	}
	other, ok := s.begin(context.Background(), "b") // another name does not wait
	if !ok {
		t.Fatal("another name had to wait")
	}
	other()
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if _, ok := s.begin(gone, "a"); ok {
		t.Fatal("two open the same browser")
	}
	k := &keptKasm{turns: 1}
	found := make(chan *keptKasm)
	go func() {
		done, _ := s.begin(context.Background(), "a")
		defer done()
		found <- s.get("a")
	}()
	select {
	case <-found:
		t.Fatal("did not wait")
	case <-time.After(50 * time.Millisecond):
	}
	s.put("a", k)
	first()
	first()
	if got := <-found; got != k {
		t.Fatal("was given another browser")
	}
	eventually(t, "nothing is left of it", func() bool { s.mu.Lock(); defer s.mu.Unlock(); return len(s.opening) == 0 })
}

// The connection that opened the browser was cut off meanwhile, and its user is
// back on another: the old one must not take the browser from them.
func TestAnOlderConnectionDoesNotTakeTheBrowser(t *testing.T) {
	screen := fakeScreen(t)
	k := &keptKasm{turns: 1, dial: func() (net.Conn, error) { return net.Dial("tcp", screen.Addr().String()) }}
	k.turns++
	now, err := k.open(2)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := k.open(1); err == nil {
		t.Fatal("the older one got the browser")
	}
	if k.conn != now {
		t.Fatal("the newer one lost it")
	}
	w := httptest.NewRecorder()
	if !k.showTurn(1, kasmMount{}, w, httptest.NewRequest("GET", "/", nil)) || k.conn != now || k.uses != 0 {
		t.Fatal("the older one was shown")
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
