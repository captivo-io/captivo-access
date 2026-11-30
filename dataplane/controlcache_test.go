package main

import (
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// countingControl answers like the manager and counts what it was asked.
type countingControl struct {
	proxyControl
	sessions, sites, checks atomic.Int32
	gate                    chan struct{} // when set, every answer waits for it
	allow                   bool
	reason                  string
	err                     error
}

func (c *countingControl) wait() {
	if c.gate != nil {
		<-c.gate
	}
}

func (c *countingControl) ResolveSession(token string) (string, string, error) {
	c.sessions.Add(1)
	c.wait()
	if token == "bad" {
		return "", "", nil
	}
	return "u1", "u1@acme.test", c.err
}

func (c *countingControl) SiteByHost(host string) (siteRoute, error) {
	c.sites.Add(1)
	c.wait()
	if host == "nope" {
		return siteRoute{}, ErrNoSite
	}
	return siteRoute{SiteID: "s1", Upstream: "https://app.lab"}, c.err
}

func (c *countingControl) CheckAccess(userID, siteID, clientIP string) (bool, string, error) {
	c.checks.Add(1)
	c.wait()
	return c.allow, c.reason, c.err
}

func TestCachedControlAsksOnceForABurst(t *testing.T) {
	inner := &countingControl{allow: true, gate: make(chan struct{})}
	c := newCachedControl(inner, time.Minute)

	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if u, _, _ := c.ResolveSession("tok"); u != "u1" {
				t.Errorf("session = %q", u)
			}
			if s, _ := c.SiteByHost("app.acme.test"); s.SiteID != "s1" {
				t.Errorf("site = %+v", s)
			}
			if ok, _, _ := c.CheckAccess("u1", "s1", "1.2.3.4"); !ok {
				t.Error("denied")
			}
		}()
	}
	time.Sleep(50 * time.Millisecond)
	close(inner.gate)
	wg.Wait()
	if inner.sessions.Load() != 1 || inner.sites.Load() != 1 || inner.checks.Load() != 1 {
		t.Fatalf("asked sessions=%d sites=%d checks=%d, want 1 each", inner.sessions.Load(), inner.sites.Load(), inner.checks.Load())
	}
}

func TestCachedControlForgetsAfterTheTTL(t *testing.T) {
	inner := &countingControl{allow: true}
	c := newCachedControl(inner, 5*time.Second)
	now := time.Unix(1000, 0)
	c.now = func() time.Time { return now }

	c.CheckAccess("u1", "s1", "ip")
	c.CheckAccess("u1", "s1", "ip")
	now = now.Add(4 * time.Second)
	c.CheckAccess("u1", "s1", "ip")
	if inner.checks.Load() != 1 {
		t.Fatalf("within the TTL: asked %d times", inner.checks.Load())
	}
	now = now.Add(2 * time.Second)
	c.CheckAccess("u1", "s1", "ip")
	if inner.checks.Load() != 2 {
		t.Fatalf("after the TTL: asked %d times, want 2", inner.checks.Load())
	}
	// Another address, site or person is its own question.
	c.CheckAccess("u1", "s1", "other-ip")
	c.CheckAccess("u2", "s1", "ip")
	if inner.checks.Load() != 4 {
		t.Fatalf("distinct keys: asked %d times, want 4", inner.checks.Load())
	}
}

// A refusal, an unknown host, a dead session or an error is asked again
// every time: nothing is ever denied (or allowed) from memory of a failure.
func TestCachedControlNeverRemembersANo(t *testing.T) {
	inner := &countingControl{allow: false, reason: "outside_schedule"}
	c := newCachedControl(inner, time.Minute)
	for i := 0; i < 3; i++ {
		ok, reason, _ := c.CheckAccess("u1", "s1", "ip")
		if ok || reason != "outside_schedule" {
			t.Fatalf("check = %v %q", ok, reason)
		}
		if u, _, _ := c.ResolveSession("bad"); u != "" {
			t.Fatalf("dead session resolved to %q", u)
		}
		if _, err := c.SiteByHost("nope"); !errors.Is(err, ErrNoSite) {
			t.Fatalf("unknown host: %v", err)
		}
	}
	if inner.checks.Load() != 3 || inner.sessions.Load() != 3 || inner.sites.Load() != 3 {
		t.Fatalf("asked checks=%d sessions=%d sites=%d, want 3 each", inner.checks.Load(), inner.sessions.Load(), inner.sites.Load())
	}

	failing := &countingControl{allow: true, err: errors.New("manager down")}
	c = newCachedControl(failing, time.Minute)
	c.CheckAccess("u1", "s1", "ip")
	c.CheckAccess("u1", "s1", "ip")
	if failing.checks.Load() != 2 {
		t.Fatalf("an error was remembered: asked %d times", failing.checks.Load())
	}

	// An error never reads as an allow.
	if ok, _, err := c.CheckAccess("u9", "s1", "ip"); ok || err == nil {
		t.Fatalf("error answer: allow=%v err=%v", ok, err)
	}
}

func TestCachedControlKeepsNoSessionToken(t *testing.T) {
	c := newCachedControl(&countingControl{}, time.Minute)
	c.ResolveSession("secret-session-token")
	c.session.mu.Lock()
	defer c.session.mu.Unlock()
	for k := range c.session.entries {
		if strings.Contains(k, "secret-session-token") {
			t.Fatal("the cache holds the raw token")
		}
	}
	if len(c.session.entries) != 1 {
		t.Fatalf("entries = %d", len(c.session.entries))
	}
}

func gz(t *testing.T, s string) []byte {
	t.Helper()
	var b bytes.Buffer
	zw := gzip.NewWriter(&b)
	_, _ = zw.Write([]byte(s))
	_ = zw.Close()
	return b.Bytes()
}

func gunzip(t *testing.T, b []byte) string {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatalf("not gzip: %v", err)
	}
	out, _ := io.ReadAll(zr)
	return string(out)
}

// A recorded app now answers gzip: a page still gets its recorder and goes to
// the browser compressed, and a script the proxy leaves alone passes through
// compressed, byte for byte.
func TestRecordedPagesAndScriptsStayCompressed(t *testing.T) {
	p := &BrowserProxy{}
	inj := injections{record: true, upload: true, download: true, page: true, clientGzip: true,
		origin: newOriginRewriter("https://app.lab", "app.acme.test")}

	page := "<!doctype html><html><head></head><body>" + strings.Repeat("x", 4000) + "</body></html>"
	hdr := map[string][]string{"Content-Type": {"text/html"}, "Content-Encoding": {"gzip"}}
	w := httptest.NewRecorder()
	w.Header()["Content-Encoding"] = []string{"gzip"}
	p.writeProxyResponse(w, tunnel.DialResponse{Status: 200, Header: hdr}, bytes.NewReader(gz(t, page)), inj)
	if w.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("page headers %v", w.Header())
	}
	if got := gunzip(t, w.Body.Bytes()); !strings.Contains(got, "/__captivo/rec.js") {
		t.Fatalf("page lost its recorder: %.80q", got)
	}

	script := gz(t, "console.log('"+strings.Repeat("y", 4000)+"')")
	js := map[string][]string{"Content-Type": {"application/javascript"}, "Content-Encoding": {"gzip"}}
	sub := inj
	sub.page = false
	w = httptest.NewRecorder()
	p.writeProxyResponse(w, tunnel.DialResponse{Status: 200, Header: js}, bytes.NewReader(script), sub)
	if !bytes.Equal(w.Body.Bytes(), script) {
		t.Fatal("an untouched script was re-encoded")
	}

	// A browser that does not take gzip gets the changed page plain.
	plain := inj
	plain.clientGzip = false
	w = httptest.NewRecorder()
	p.writeProxyResponse(w, tunnel.DialResponse{Status: 200, Header: hdr}, bytes.NewReader(gz(t, page)), plain)
	if w.Header().Get("Content-Encoding") != "" || !strings.Contains(w.Body.String(), "/__captivo/rec.js") {
		t.Fatalf("plain page: %v %.60q", w.Header(), w.Body.String())
	}
}

func TestAcceptsGzip(t *testing.T) {
	for in, want := range map[string]bool{
		"gzip, deflate, br, zstd": true,
		"GZIP":                    true,
		"br;q=1, gzip;q=0.5":      true,
		"gzip;q=0":                false,
		"br, deflate":             false,
		"":                        false,
	} {
		if got := acceptsGzip(in); got != want {
			t.Errorf("acceptsGzip(%q) = %v", in, got)
		}
	}
}

func TestTunnelGrantsALargerStreamWindow(t *testing.T) {
	if c := dataplaneSessionConfig(); c.MaxStreamWindowSize != tunnelStreamWindow || tunnelStreamWindow <= 256<<10 {
		t.Fatalf("window = %d", c.MaxStreamWindowSize)
	}
}
