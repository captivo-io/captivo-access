package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
	"github.com/kurtserdar/captivo-access/tunnel"
)

// dialOnce sends one proxied request through a connector stream and returns
// the response head and the body bytes as they crossed the tunnel.
func dialOnce(t *testing.T, dp *yamux.Session, upstream string, header map[string][]string) (tunnel.DialResponse, []byte) {
	t.Helper()
	st, err := dp.Open()
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	b, _ := json.Marshal(tunnel.DialRequest{UpstreamUrl: upstream, Method: "GET", Path: "/x", Header: header})
	if err := tunnel.WriteFrame(st, b); err != nil {
		t.Fatal(err)
	}
	if err := tunnel.WriteBody(st, bytes.NewReader(nil)); err != nil {
		t.Fatal(err)
	}
	rb, err := tunnel.ReadFrame(st)
	if err != nil {
		t.Fatal(err)
	}
	var resp tunnel.DialResponse
	_ = json.Unmarshal(rb, &resp)
	body, err := io.ReadAll(tunnel.NewBodyReader(st))
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

func header(h map[string][]string, k string) string {
	for kk, v := range h {
		if strings.EqualFold(kk, k) && len(v) > 0 {
			return v[0]
		}
	}
	return ""
}

// An app that sends its scripts plain (CyberArk PVWA's IIS) has them gzipped
// for the tunnel when the data plane asks for gzip, and left alone otherwise.
func TestConnectorGzipsPlainTextForTheTunnel(t *testing.T) {
	script := "console.log('" + strings.Repeat("captivo ", 4000) + "')"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Header.Get("X-Kind") {
		case "png":
			w.Header().Set("Content-Type", "image/png")
		case "range":
			w.Header().Set("Content-Type", "application/javascript")
			w.Header().Set("Content-Range", "bytes 0-9/100")
		case "small":
			w.Header().Set("Content-Type", "application/javascript")
			w.Header().Set("Content-Length", "5")
			_, _ = w.Write([]byte("tiny!"))
			return
		default:
			w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		}
		_, _ = w.Write([]byte(script))
	}))
	defer upstream.Close()
	dp, conn := pairedSessions(t)
	go serveStreams(conn, openMatcher(t), testStore(t))

	resp, body := dialOnce(t, dp, upstream.URL, map[string][]string{"Accept-Encoding": {"gzip"}})
	if header(resp.Header, "Content-Encoding") != "gzip" || header(resp.Header, "Content-Length") != "" {
		t.Fatalf("headers: %v", resp.Header)
	}
	zr, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("not gzip: %v", err)
	}
	plain, _ := io.ReadAll(zr)
	if string(plain) != script {
		t.Fatal("the script did not survive the round trip")
	}
	if len(body)*4 > len(script) {
		t.Fatalf("compressed %d -> %d only", len(script), len(body))
	}

	for name, h := range map[string]map[string][]string{
		"identity asked": {"Accept-Encoding": {"identity"}},
		"nothing asked":  {},
		"an image":       {"Accept-Encoding": {"gzip"}, "X-Kind": {"png"}},
		"a range":        {"Accept-Encoding": {"gzip"}, "X-Kind": {"range"}},
	} {
		resp, body := dialOnce(t, dp, upstream.URL, h)
		if header(resp.Header, "Content-Encoding") != "" || string(body) != script {
			t.Errorf("%s: changed (%v, %d bytes)", name, resp.Header, len(body))
		}
	}
	resp, body = dialOnce(t, dp, upstream.URL, map[string][]string{"Accept-Encoding": {"gzip"}, "X-Kind": {"small"}})
	if header(resp.Header, "Content-Encoding") != "" || string(body) != "tiny!" {
		t.Errorf("small body changed: %v %q", resp.Header, body)
	}
}

func TestConnectorGzipLeavesAlreadyEncodedAndStreams(t *testing.T) {
	for ct, want := range map[string]bool{
		"text/html; charset=utf-8": true,
		"application/json":         true,
		"application/problem+json": true,
		"image/svg+xml":            true,
		"text/css":                 true,
		"text/event-stream":        false,
		"application/octet-stream": false,
		"image/png":                false,
		"":                         false,
	} {
		if got := compressibleType(ct); got != want {
			t.Errorf("compressibleType(%q) = %v", ct, got)
		}
	}
	req := httptest.NewRequest("GET", "/", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	resp := &http.Response{StatusCode: 200, ContentLength: -1, Header: http.Header{"Content-Type": {"text/css"}, "Content-Encoding": {"br"}}}
	if gzipForTunnel(req, resp) {
		t.Fatal("re-encoded a body the app already compressed")
	}
	resp = &http.Response{StatusCode: 304, ContentLength: -1, Header: http.Header{"Content-Type": {"text/css"}}}
	if gzipForTunnel(req, resp) {
		t.Fatal("gzipped a 304")
	}
	for in, want := range map[string]bool{"gzip, deflate, br": true, "br;q=1, gzip;q=0.5": true, "gzip;q=0": false, "br": false, "": false} {
		if acceptsGzip(in) != want {
			t.Errorf("acceptsGzip(%q) != %v", in, want)
		}
	}
}

// A reader that gives up mid-body must not leave the compressor waiting.
func TestGzipStreamStopsWhenTheReaderLeaves(t *testing.T) {
	pr, pw := io.Pipe()
	go func() {
		for {
			if _, err := pw.Write(bytes.Repeat([]byte("x"), 64<<10)); err != nil {
				return
			}
		}
	}()
	r, stop := gzipStream(pr)
	buf := make([]byte, 1024)
	_, _ = r.Read(buf)
	stop()
	done := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, r)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("reader not released after stop")
	}
	_ = pw.CloseWithError(io.ErrClosedPipe)
}

// Requests to an app reuse its connections, except one carrying Windows
// authentication, which signs a connection in and so never shares one.
func TestConnectorReusesConnectionsButNotWindowsSignIns(t *testing.T) {
	var mu sync.Mutex
	conns := map[string]int{}
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		conns[r.RemoteAddr]++
		mu.Unlock()
		_, _ = w.Write([]byte("ok"))
	}))
	upstream.Start()
	defer upstream.Close()
	dp, conn := pairedSessions(t)
	go serveStreams(conn, openMatcher(t), testStore(t))

	for i := 0; i < 5; i++ {
		dialOnce(t, dp, upstream.URL, nil)
	}
	mu.Lock()
	plain := len(conns)
	mu.Unlock()
	if plain != 1 {
		t.Fatalf("5 plain requests used %d connections, want 1", plain)
	}

	for i := 0; i < 3; i++ {
		dialOnce(t, dp, upstream.URL, map[string][]string{"Authorization": {"NTLM TlRMTVNTUAABAAAA"}})
	}
	dialOnce(t, dp, upstream.URL, nil)
	mu.Lock()
	defer mu.Unlock()
	if len(conns) != 4 {
		t.Fatalf("connections = %d (%v), want the shared one plus one per NTLM request", len(conns), conns)
	}
	if !connectionBoundAuth(http.Header{"Authorization": {"Negotiate YII="}}) || connectionBoundAuth(http.Header{"Authorization": {"Bearer x"}}) {
		t.Fatal("connectionBoundAuth")
	}
}

func TestQuietLogDropsOnlyTheIdleChannelNotice(t *testing.T) {
	var b bytes.Buffer
	q := quietLog{&b}
	_, _ = q.Write([]byte("2026/11/30 Unsolicited response received on idle HTTP channel starting with \"0\\r\\n\"; err=<nil>\n"))
	_, _ = q.Write([]byte("upstream unreachable\n"))
	if b.String() != "upstream unreachable\n" {
		t.Fatalf("log = %q", b.String())
	}
}

// The app gets the Host the data plane asked for, or its internal one; a value
// that is not a plain host[:port] is never sent.
func TestConnectorSendsTheAskedHost(t *testing.T) {
	var got string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got = r.Host }))
	defer upstream.Close()
	dp, conn := pairedSessions(t)
	go serveStreams(conn, openMatcher(t), testStore(t))
	internal := strings.TrimPrefix(upstream.URL, "http://")

	for asked, want := range map[string]string{
		"":                      internal,
		"pvwa.acme.test":        "pvwa.acme.test",
		"pvwa.acme.test:8443":   "pvwa.acme.test:8443",
		"evil\r\nX-Injected: 1": internal,
		"pvwa.acme.test/../x":   internal,
	} {
		st, err := dp.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(tunnel.DialRequest{UpstreamUrl: upstream.URL, Method: "GET", Path: "/", Host: asked})
		_ = tunnel.WriteFrame(st, b)
		_ = tunnel.WriteBody(st, bytes.NewReader(nil))
		_, _ = tunnel.ReadFrame(st)
		_, _ = io.ReadAll(tunnel.NewBodyReader(st))
		st.Close()
		if got != want {
			t.Errorf("asked %q: app saw Host %q, want %q", asked, got, want)
		}
	}
}
