package main

import (
	"net"
	"net/netip"
	"sync"
)

// Connections that have not signed in yet are capped, in all and per address,
// so one address can't keep the others out. An office behind one address
// counts as one: its share is far above what people opening connections at the
// same moment need, since a sign-in takes well under a second.
const (
	pendingMax        = 1024
	pendingMaxPerAddr = 128
)

type pendingGate struct {
	mu    sync.Mutex
	total int
	by    map[string]int
}

func newPendingGate() *pendingGate { return &pendingGate{by: map[string]int{}} }

// enter takes a place for a new connection; done gives it back, once.
func (g *pendingGate) enter(remote net.Addr) (done func(), ok bool) {
	key := addrKey(remote)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.total >= pendingMax || g.by[key] >= pendingMaxPerAddr {
		return nil, false
	}
	g.total++
	g.by[key]++
	return sync.OnceFunc(func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.total--
		if g.by[key]--; g.by[key] == 0 {
			delete(g.by, key)
		}
	}), true
}

// addrKey is who an address belongs to: IPv6 hands every customer a /64.
func addrKey(a net.Addr) string {
	ap, err := netip.ParseAddrPort(a.String())
	if err != nil {
		return a.String()
	}
	ip := ap.Addr().Unmap().WithZone("")
	if ip.Is6() {
		p, _ := ip.Prefix(64)
		return p.String()
	}
	return ip.String()
}
