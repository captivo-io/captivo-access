package main

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func rfbMsg(n int, start ...byte) []byte {
	b := bytes.Repeat([]byte{0xEE}, n)
	copy(b, start)
	return b
}

var rfbHello = append([]byte("RFB 003.008\n"), 1, 1)

// What a viewer's client sends to be shown the picture, and what acts on the
// desktop.
var (
	rfbPictureMsgs = map[string][]byte{
		"pixel format":  rfbMsg(20, 0),
		"encodings":     rfbMsg(12, 2, 0, 0, 2),
		"no encodings":  rfbMsg(4, 2, 0, 0, 0),
		"update":        rfbMsg(10, 3),
		"continuous":    rfbMsg(10, 150),
		"stats":         rfbMsg(4, 178),
		"frame stats":   rfbMsg(12, 179),
		"video formats": rfbMsg(10, 184, 2),
		"keepalive":     {185},
		"fence":         rfbMsg(12, 248, 0, 0, 0, 0, 0, 0, 0, 3),
	}
	rfbInputMsgs = map[string][]byte{
		"key":                rfbMsg(8, 4),
		"pointer":            rfbMsg(11, 5),
		"clipboard":          rfbMsg(13, 6, 0, 0, 0, 0, 0, 0, 5),
		"empty clipboard":    rfbMsg(8, 6, 0, 0, 0, 0, 0, 0, 0),
		"extended clipboard": rfbMsg(12, 6, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFC),
		"binary clipboard": append(append([]byte{180, 2}, 3, 'a', '/', 'b', 0, 0, 0, 2, 4, 4),
			0, 0, 0, 0, 1, 4),
		"relay subscribe": rfbMsg(5, 182, 3),
		"relay":           append([]byte{183, 2, 'x', 'y', 0, 0, 0, 3}, 4, 4, 4),
		"direct mouse":    rfbMsg(10, 188),
		"desktop size":    rfbMsg(24, 251, 0, 4, 0, 3, 0, 1, 0),
		"max resolution":  rfbMsg(5, 252),
		"extended key":    rfbMsg(12, 255, 0),
	}
)

func TestKasmViewerInputNeedsControl(t *testing.T) {
	control := false
	f := &rfbViewFilter{mayAct: func() bool { return control }}
	feed := func(b []byte, chunk int) []byte {
		t.Helper()
		var out []byte
		for len(b) > 0 {
			n := min(chunk, len(b))
			o, err := f.feed(b[:n])
			if err != nil {
				t.Fatal(err)
			}
			out, b = append(out, o...), b[n:]
		}
		return out
	}
	// The display answers each step of the handshake before the client's next.
	for _, step := range [][]byte{rfbHello[:12], rfbHello[12:13], rfbHello[13:]} {
		if got := feed(step, 5); !bytes.Equal(got, step) {
			t.Fatalf("handshake step %q: %q", step, got)
		}
	}
	update := rfbPictureMsgs["update"]
	for _, control = range []bool{false, true, false} {
		for _, chunk := range []int{1, 3, 1000} {
			for name, m := range rfbPictureMsgs {
				if got := feed(m, chunk); !bytes.Equal(got, m) {
					t.Errorf("%s (control %v, by %d): %x", name, control, chunk, got)
				}
			}
			for name, m := range rfbInputMsgs {
				want := append([]byte(nil), update...)
				if control {
					want = append(append([]byte(nil), m...), update...)
				}
				if got := feed(append(append([]byte(nil), m...), update...), chunk); !bytes.Equal(got, want) {
					t.Errorf("%s (control %v, by %d): %x, want %x", name, control, chunk, got, want)
				}
			}
			if got := feed([]byte{181, 0, 2, 'h', 'i'}, chunk); len(got) != 0 {
				t.Errorf("another transport asked for: %x", got)
			}
		}
	}
	// Control given back halfway: the message begun goes on whole, the next does not.
	control = true
	key := rfbInputMsgs["key"]
	got := feed(key[:4], 4)
	control = false
	got = append(got, feed(append(append([]byte(nil), key[4:]...), key...), 100)...)
	if !bytes.Equal(got, key) {
		t.Errorf("control given back: %x", got)
	}
}

func TestKasmViewerFilterRefusesWhatItCantRead(t *testing.T) {
	for name, b := range map[string][]byte{
		"an older protocol":     append([]byte("RFB 003.003\n"), 1, 1, 3),
		"another security type": append([]byte("RFB 003.008\n"), 2, 1),
		"an unknown message":    append(append([]byte(nil), rfbHello...), 99, 0),
		"an unknown extension":  append(append([]byte(nil), rfbHello...), 255, 1),
	} {
		f := &rfbViewFilter{mayAct: func() bool { return true }}
		if _, err := f.feed(b); err == nil {
			t.Errorf("%s was let through", name)
		}
	}
}

// The whole way: a viewer's websocket, the relay, the session's display.
func TestKasmViewRelay(t *testing.T) {
	got := make(chan []byte, 10)
	display := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, _ := r.BasicAuth(); u != "captivo" || p != "pw" || r.URL.Path != "/websockify" || r.Header.Get("Origin") == "" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{"binary"}})
		if err != nil {
			return
		}
		defer c.CloseNow()
		_ = c.Write(r.Context(), websocket.MessageBinary, []byte("RFB 003.008\n"))
		for {
			_, b, err := c.Read(r.Context())
			if err != nil {
				return
			}
			got <- b
		}
	}))
	defer display.Close()
	addr := display.Listener.Addr().String()
	hub := NewSessionHub()
	ls := hub.RegisterIsolated("s1", "site1", "vendor", "https://x.test", time.Now(), "c1", addr, 1, "b1", "", "", "captivo:pw")
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setKasmVNCAuth(r, true, "captivo:pw")
		relayKasmView(ls, watcher{id: "admin1"}, addr, func() (net.Conn, error) { return net.Dial("tcp", addr) }, w, r)
	}))
	defer front.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+front.URL[4:]+"/kasm-view/websockify", &websocket.DialOptions{Subprotocols: []string{"binary"}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if c.Subprotocol() != "binary" {
		t.Errorf("subprotocol = %q", c.Subprotocol())
	}
	if _, b, err := c.Read(ctx); err != nil || string(b) != "RFB 003.008\n" {
		t.Fatalf("display's greeting: %q %v", b, err)
	}
	send := func(b []byte) { _ = c.Write(ctx, websocket.MessageBinary, b) }
	next := func(want []byte) {
		t.Helper()
		select {
		case b := <-got:
			if !bytes.Equal(b, want) {
				t.Fatalf("the display got %x, want %x", b, want)
			}
		case <-ctx.Done():
			t.Fatal("nothing reached the display")
		}
	}
	key, update := rfbInputMsgs["key"], rfbPictureMsgs["update"]
	for _, step := range [][]byte{rfbHello[:12], rfbHello[12:13], rfbHello[13:]} {
		send(step)
		next(step)
	}
	send(key)
	send(update)
	next(update)
	if err := hub.SetControl("s1", "admin1"); err != nil {
		t.Fatal(err)
	}
	send(key)
	next(key)
	hub.ReleaseControl("s1", "admin1")
	send(key)
	send(update)
	next(update)
	if n := hub.List()[0].ViewerCount; n != 1 {
		t.Errorf("viewers = %d", n)
	}
	if err := hub.SetControl("s1", "admin1"); err != nil {
		t.Fatal(err)
	}
	_ = c.CloseNow()
	waitFor(t, func() bool { return hub.List()[0].ControlOwner == "" }) // leaving gives control back
}
