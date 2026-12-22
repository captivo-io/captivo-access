package main

import (
	"fmt"
	"io"
	"net"
	"testing"
	"time"
)

func TestPendingGateSharesPlacesBetweenAddresses(t *testing.T) {
	g := newPendingGate()
	addr := func(s string) net.Addr { a, _ := net.ResolveTCPAddr("tcp", s); return a }
	var done []func()
	enter := func(s string) bool {
		d, ok := g.enter(addr(s))
		if ok {
			done = append(done, d)
		}
		return ok
	}
	for i := range pendingMaxPerAddr {
		if !enter(fmt.Sprintf("198.51.100.7:%d", 1000+i)) {
			t.Fatalf("connection %d refused", i)
		}
		if !enter(fmt.Sprintf("[2001:db8:1:1::%x]:9", i+1)) {
			t.Fatalf("IPv6 connection %d refused", i)
		}
	}
	if enter("198.51.100.7:9") || enter("[::ffff:198.51.100.7]:9") || enter("[2001:db8:1:1::ffff]:9") {
		t.Fatal("an address went over its share")
	}
	if !enter("198.51.100.8:9") || !enter("[2001:db8:1:2::1]:9") {
		t.Fatal("another address was kept out")
	}
	done[0]()
	done[0]() // giving a place back twice counts once
	if !enter("198.51.100.7:9") || enter("198.51.100.7:10") {
		t.Fatal("exactly one place was free")
	}
	for i := 0; g.total < pendingMax; i++ {
		enter(fmt.Sprintf("10.0.%d.%d:1", i/250, i%250))
	}
	if enter("203.0.113.1:1") {
		t.Fatal("over the total")
	}
	for _, d := range done {
		d()
	}
	if g.total != 0 || len(g.by) != 0 {
		t.Fatalf("left over: %d, %v", g.total, g.by)
	}
}

// fakeListener hands out connections from the addresses it is given.
type fakeListener struct{ conns chan net.Conn }

func (l fakeListener) Accept() (net.Conn, error) {
	c, ok := <-l.conns
	if !ok {
		return nil, net.ErrClosed
	}
	return c, nil
}
func (l fakeListener) Close() error   { return nil }
func (l fakeListener) Addr() net.Addr { return &net.TCPAddr{} }

type fromAddr struct {
	net.Conn
	a net.Addr
}

func (c fromAddr) RemoteAddr() net.Addr { return c.a }

// Both listeners' accept loops: idle connections from one address don't keep another out.
func TestListenersServeOthersWhileOneAddressIdles(t *testing.T) {
	key := testSigner()
	d := sshJumpDeps{tickets: newTicketStore(), now: time.Now}
	for name, serve := range map[string]func(net.Listener){
		"ssh": func(ln net.Listener) { serveSSHJump(ln, d, sshServerConfig(d, key)) },
		"database": func(ln net.Listener) {
			(&pgProxy{}).serve(ln, func(c net.Conn, started func()) {
				_, _ = c.Write([]byte("S"))
				_, _ = c.Read(make([]byte, 1))
				started()
			})
		},
	} {
		t.Run(name, func(t *testing.T) {
			ln := fakeListener{make(chan net.Conn)}
			go serve(ln)
			defer close(ln.conns)
			dial := func(ip string) net.Conn {
				a, b := net.Pipe()
				t.Cleanup(func() { a.Close() })
				ln.conns <- fromAddr{b, &net.TCPAddr{IP: net.ParseIP(ip), Port: 1}}
				return a
			}
			for range pendingMaxPerAddr + 5 {
				dial("198.51.100.7")
			}
			c := dial("198.51.100.8")
			_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
			if _, err := io.ReadFull(c, make([]byte, 1)); err != nil {
				t.Fatalf("another address was not served: %v", err)
			}
		})
	}
}
