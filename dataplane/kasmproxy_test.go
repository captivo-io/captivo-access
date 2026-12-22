package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// What passes between the console's origin and the isolated browser's web client.
func TestKasmProxyKeepsCookiesOnTheirSide(t *testing.T) {
	var got http.Header
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		w.Header().Set("Set-Cookie", "ca_session=x; Path=/")
		w.Header().Set("Clear-Site-Data", `"cookies"`)
		w.Header().Set("Content-Security-Policy", "default-src *")
		w.Header().Set("Content-Type", "text/html")
		if r.URL.Path == "/away" {
			w.Header().Set("Location", "https://elsewhere.example/")
			w.WriteHeader(302)
			return
		}
		_, _ = w.Write([]byte("<html>client</html>"))
	}))
	defer hub.Close()
	addr := hub.Listener.Addr().String()

	front := func(path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "https://acme.example.test"+path, nil)
		r.Header.Set("Cookie", "ca_session=secret; ca_kasm_site=s1")
		r.Header.Set("Authorization", "Bearer x")
		w := httptest.NewRecorder()
		http.SetCookie(w, &http.Cookie{Name: "ca_kasm_site", Value: "s1"}) // the data plane's own
		setKasmVNCAuth(r, false, "")
		newKasmProxy(addr, "'self'", func() (net.Conn, error) { return net.Dial("tcp", addr) }).ServeHTTP(w, r)
		return w
	}

	w := front("/")
	if got.Get("Cookie") != "" || got.Get("Authorization") != "" {
		t.Errorf("the web client's server received %v", got)
	}
	if c := w.Result().Cookies(); len(c) != 1 || c[0].Name != "ca_kasm_site" {
		t.Errorf("cookies set: %v", c)
	}
	if w.Header().Get("Clear-Site-Data") != "" {
		t.Error("Clear-Site-Data passed")
	}
	csp := w.Header().Values("Content-Security-Policy")
	if len(csp) != 1 || !strings.Contains(csp[0], "connect-src 'self' data: blob: wss://acme.example.test") || !strings.Contains(csp[0], "frame-ancestors 'self'") {
		t.Errorf("policy %q", csp)
	}
	if w.Code != 200 || w.Body.String() != "<html>client</html>" {
		t.Errorf("%d %q", w.Code, w.Body)
	}
	if loc := front("/away").Header().Get("Location"); loc != "" {
		t.Errorf("sent to %s", loc)
	}
	if c := kasmCSP("'self'", "a.test; script-src *", ""); strings.Contains(c, "a.test") {
		t.Errorf("a host that is none reached the policy: %s", c)
	}
}
