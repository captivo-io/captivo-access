package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kurtserdar/captivo-access/tunnel"
)

func TestRewriteSameOriginPointsOwnPagesAtTheInternalAddress(t *testing.T) {
	h := map[string][]string{
		"Origin":  {"https://cyberark.acme.cloud.captivo.io"},
		"Referer": {"https://cyberark.acme.cloud.captivo.io/PasswordVault/v10/Discovery?x=1"},
	}
	rewriteSameOrigin(h, "cyberark.acme.cloud.captivo.io", "https://pam.css.lab/PasswordVault/v10/")
	if got := h["Origin"][0]; got != "https://pam.css.lab" {
		t.Fatalf("Origin = %q", got)
	}
	if got := h["Referer"][0]; got != "https://pam.css.lab/PasswordVault/v10/Discovery?x=1" {
		t.Fatalf("Referer = %q", got)
	}
}

func TestRewriteSameOriginLeavesOtherSitesAlone(t *testing.T) {
	h := map[string][]string{
		"Origin":  {"https://evil.example"},
		"Referer": {"https://evil.example/page"},
	}
	rewriteSameOrigin(h, "cyberark.acme.cloud.captivo.io", "https://pam.css.lab/")
	if h["Origin"][0] != "https://evil.example" || h["Referer"][0] != "https://evil.example/page" {
		t.Fatalf("a foreign Origin/Referer was rewritten: %v", h)
	}
}

func TestRewriteSameOriginKeepsThePort(t *testing.T) {
	h := map[string][]string{"Origin": {"https://app.acme.cloud.captivo.io"}}
	rewriteSameOrigin(h, "app.acme.cloud.captivo.io", "http://10.0.0.5:8080/")
	if h["Origin"][0] != "http://10.0.0.5:8080" {
		t.Fatalf("Origin = %q", h["Origin"][0])
	}
}

func TestBasePathRedirect(t *testing.T) {
	cases := []struct {
		method, target, upstream, want string
	}{
		{"GET", "/", "https://pam.css.lab/PasswordVault/v10/", "/PasswordVault/v10/"},
		{"GET", "/?lang=en", "https://pam.css.lab/PasswordVault/v10/", "/PasswordVault/v10/?lang=en"},
		{"GET", "/", "https://pam.css.lab/", ""},
		{"GET", "/", "https://pam.css.lab", ""},
		{"GET", "/PasswordVault/", "https://pam.css.lab/PasswordVault/v10/", ""},
		{"POST", "/", "https://pam.css.lab/PasswordVault/v10/", ""},
	}
	for _, c := range cases {
		r := httptest.NewRequest(c.method, c.target, nil)
		if got := basePathRedirect(r, c.upstream); got != c.want {
			t.Errorf("%s %s with %s: got %q, want %q", c.method, c.target, c.upstream, got, c.want)
		}
	}
}

func TestPlatformCookiesNeverReachTheApp(t *testing.T) {
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Cookie", "CA11111=app; __Secure-next-auth.session-token=portal; __Host-next-auth.csrf-token=x; __Secure-next-auth.callback-url=y; ca_session=z; PreferredCulture=en")
	got := filteredCookieHeader(r)
	if got != "CA11111=app; PreferredCulture=en" {
		t.Fatalf("cookies forwarded: %q", got)
	}
}

func TestRewriteRespLocationsKeepsTheBrowserOnTheProxy(t *testing.T) {
	cases := []struct{ upstream, loc, want string }{
		{"https://pam.css.lab/PasswordVault/v10/", "https://pam.css.lab/PasswordVault/v10/", "https://cyberark.acme.cloud.captivo.io/PasswordVault/v10/"},
		{"https://pam.css.lab/PasswordVault/v10/", "https://PAM.css.lab:443/PasswordVault/v10/logon/cyberark?x=1", "https://cyberark.acme.cloud.captivo.io/PasswordVault/v10/logon/cyberark?x=1"},
		{"http://10.0.0.5:8080/", "http://10.0.0.5:8080/login", "https://cyberark.acme.cloud.captivo.io/login"},
		{"https://pam.css.lab/", "/relative/path", "/relative/path"},
		{"https://pam.css.lab/", "https://login.microsoftonline.com/x", "https://login.microsoftonline.com/x"},
		{"https://pam.css.lab/", "https://pam.css.lab:8443/other", "https://pam.css.lab:8443/other"},
	}
	for _, c := range cases {
		h := http.Header{}
		h.Set("Location", c.loc)
		rewriteRespLocations(h, "cyberark.acme.cloud.captivo.io", c.upstream)
		if got := h.Get("Location"); got != c.want {
			t.Errorf("%s via %s: got %q, want %q", c.loc, c.upstream, got, c.want)
		}
	}
}

func TestRelaxReplayCORP(t *testing.T) {
	h := http.Header{}
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	relaxReplayCORP(h)
	if got := h.Get("Cross-Origin-Resource-Policy"); got != "same-site" {
		t.Fatalf("got %q", got)
	}
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	relaxReplayCORP(h)
	if got := h.Get("Cross-Origin-Resource-Policy"); got != "cross-origin" {
		t.Fatalf("a looser policy was changed: %q", got)
	}
}

func TestPageRequestOnlyForPagesAndFrames(t *testing.T) {
	for dest, want := range map[string]bool{"": true, "document": true, "iframe": true, "Frame": true, "empty": false, "script": false, "style": false, "image": false} {
		r := httptest.NewRequest("GET", "https://app.example/x", nil)
		if dest != "" {
			r.Header.Set("Sec-Fetch-Dest", dest)
		}
		if got := pageRequest(r); got != want {
			t.Errorf("Sec-Fetch-Dest %q: pageRequest = %v, want %v", dest, got, want)
		}
	}
}

func TestLooksLikeHTMLDocument(t *testing.T) {
	yes := []string{"<!DOCTYPE html><html><body>x</body></html>", "\xef\xbb\xbf\r\n  <html>", "<HEAD><title>t</title>", "<div>x</div><body>"}
	no := []string{`"H*=@2AHVhdtq"`, "secret", `{"a":1}`, "", "   ", "<div>fragment</div>"}
	for _, s := range yes {
		if !looksLikeHTMLDocument([]byte(s)) {
			t.Errorf("%q: want document", s)
		}
	}
	for _, s := range no {
		if looksLikeHTMLDocument([]byte(s)) {
			t.Errorf("%q: want not a document", s)
		}
	}
}

// CyberArk PVWA's "Show password" answers an XHR with the bare secret as
// text/html; it must reach the app byte for byte, with no recorder tag.
func TestWriteProxyResponseLeavesAPIBodiesAlone(t *testing.T) {
	p := &BrowserProxy{}
	secret := `"H*=@2AHVhdtq"`
	hdr := map[string][]string{"Content-Type": {"text/html; charset=utf-8"}}
	rec := injections{record: true, keystrokes: true, upload: true, download: true}

	for name, inj := range map[string]injections{
		"xhr":  func() injections { i := rec; i.page = false; return i }(),
		"page": func() injections { i := rec; i.page = true; return i }(),
	} {
		w := httptest.NewRecorder()
		p.writeProxyResponse(w, tunnel.DialResponse{Status: 200, Header: hdr}, strings.NewReader(secret), inj)
		if got := w.Body.String(); got != secret {
			t.Errorf("%s: body = %q, want the secret unchanged", name, got)
		}
	}

	w := httptest.NewRecorder()
	page := rec
	page.page = true
	p.writeProxyResponse(w, tunnel.DialResponse{Status: 200, Header: hdr}, strings.NewReader("<html><head></head><body></body></html>"), page)
	if !strings.Contains(w.Body.String(), "/__captivo/rec.js") {
		t.Errorf("a real page lost its recorder: %q", w.Body.String())
	}
}

// An app that signs people in with Auth.js (Captivo Portal is one) sets
// "authjs.session-token" itself. The browser keeps it renamed, so captivo.io's
// own cookie of that name is still dropped while the app's comes back to it.
func TestAppAuthCookieSurvivesTheRoundTrip(t *testing.T) {
	set, ok := proxyCookie("authjs.session-token=app-session; Path=/; HttpOnly; Secure; SameSite=Lax")
	if !ok || set != "cxapp-authjs.session-token=app-session; Path=/; HttpOnly; Secure; SameSite=Lax" {
		t.Fatalf("Set-Cookie to the browser = %q, %v", set, ok)
	}
	if set, _ := proxyCookie("__Secure-authjs.callback-url=x; Path=/; Secure"); !strings.HasPrefix(set, "cxapp-__Secure-authjs.callback-url=x") {
		t.Fatalf("prefixed name lost: %q", set)
	}
	r := httptest.NewRequest("GET", "/dashboard", nil)
	r.Header.Set("Cookie", "authjs.session-token=captivo-io-session; cxapp-authjs.session-token=app-session; cxapp-other=keep; sid=1")
	got := filteredCookieHeader(r)
	if got != "authjs.session-token=app-session; cxapp-other=keep; sid=1" {
		t.Fatalf("cookies forwarded: %q", got)
	}
}

// With the public address off, every header the app reads its address from
// names the internal one, so Origin and X-Forwarded-Host agree (Next.js server
// actions refused every form while they did not).
func TestInternalForwardedMatchesTheRewrittenOrigin(t *testing.T) {
	r := httptest.NewRequest("POST", "/login", nil)
	r.Header.Set("Origin", "https://captivo-web-app.acme.cloud.captivo.io")
	r.Header.Set("X-Forwarded-Proto", "https")
	h := sanitizeReqHeaders(r, "captivo-web-app.acme.cloud.captivo.io")
	rewriteSameOrigin(h, "captivo-web-app.acme.cloud.captivo.io", "http://192.168.10.11:3000")
	internalForwarded(h, "http://192.168.10.11:3000")
	hh := http.Header(h)
	if hh.Get("Origin") != "http://192.168.10.11:3000" || hh.Get("X-Forwarded-Host") != "192.168.10.11:3000" || hh.Get("X-Forwarded-Proto") != "http" {
		t.Fatalf("Origin %q, X-Forwarded-Host %q, X-Forwarded-Proto %q", hh.Get("Origin"), hh.Get("X-Forwarded-Host"), hh.Get("X-Forwarded-Proto"))
	}
	if len(hh.Values("X-Forwarded-Proto")) != 1 {
		t.Fatalf("duplicate X-Forwarded-Proto: %q", hh.Values("X-Forwarded-Proto"))
	}
}

// With "Send the public address" on, neither rewrite runs: the app sees the
// public host and the browser's Origin, which also agree.
func TestPublicAddressKeepsEverythingPublic(t *testing.T) {
	r := httptest.NewRequest("POST", "/login", nil)
	r.Header.Set("Origin", "https://captivo-web-app.acme.cloud.captivo.io")
	h := http.Header(sanitizeReqHeaders(r, "captivo-web-app.acme.cloud.captivo.io"))
	if h.Get("Origin") != "https://captivo-web-app.acme.cloud.captivo.io" || h.Get("X-Forwarded-Host") != "captivo-web-app.acme.cloud.captivo.io" {
		t.Fatalf("Origin %q, X-Forwarded-Host %q", h.Get("Origin"), h.Get("X-Forwarded-Host"))
	}
}
