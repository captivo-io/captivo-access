package main

import (
	"net/http"
	"testing"
)

func TestOriginRewriterWebSocketAndSchemeRelative(t *testing.T) {
	o := newOriginRewriter("https://pam.css.lab/PasswordVault/", testPublic)
	for in, want := range map[string]string{
		`new WebSocket("wss://pam.css.lab/hub")`: `new WebSocket("wss://` + testPublic + `/hub")`,
		`{"ws":"wss:\/\/pam.css.lab\/hub"}`:      `{"ws":"wss:\/\/` + testPublic + `\/hub"}`,
		`<script src="//pam.css.lab/a.js">`:      `<script src="//` + testPublic + `/a.js">`,
		`url(//pam.css.lab/f.woff)`:              `url(//` + testPublic + `/f.woff)`,
		`{"u":"\/\/pam.css.lab\/x"}`:             `{"u":"\/\/` + testPublic + `\/x"}`,
		// ws:// is not the WebSocket of an https app (another port).
		`ws://pam.css.lab/hub`: `ws://pam.css.lab/hub`,
		// "//" inside a path or after a word is not a scheme-relative URL.
		`a/b//pam.css.lab/c`:    `a/b//pam.css.lab/c`,
		`//pam.css.lab.evil/x`:  `//pam.css.lab.evil/x`,
		`"//pam.css.lab:8443/"`: `"//pam.css.lab:8443/"`,
	} {
		if got, _ := o.rewrite([]byte(in)); string(got) != want {
			t.Errorf("rewrite(%s) = %s, want %s", in, got, want)
		}
	}
	h := newOriginRewriter("http://app.lab:8080", testPublic)
	if got := h.rewriteString(`ws://app.lab:8080/live ws://app.lab/live`); got != `wss://`+testPublic+`/live ws://app.lab/live` {
		t.Errorf("http app websocket: %s", got)
	}
}

func TestRewriteRespHeadersKeepsTheBrowserOnTheProxy(t *testing.T) {
	o := newOriginRewriter("https://pam.css.lab/PasswordVault/", testPublic)
	h := http.Header{}
	h.Set("Refresh", "5; url=https://pam.css.lab/PasswordVault/logon.aspx")
	h.Add("Link", "<https://pam.css.lab/static/app.js>; rel=preload; as=script")
	h.Add("Link", "<https://cdn.example/x.css>; rel=preload")
	h.Set("Access-Control-Allow-Origin", "https://pam.css.lab")
	h.Set("Content-Security-Policy", "default-src 'self' pam.css.lab; connect-src wss://pam.css.lab https://api.other.test; frame-ancestors https://pam.css.lab:443; img-src *.css.lab data:")
	h.Set("Content-Security-Policy-Report-Only", "script-src 'nonce-abc' http://pam.css.lab")
	h.Set("Cache-Control", "no-store https://pam.css.lab")

	rewriteRespHeaders(h, o)

	for k, want := range map[string]string{
		"Refresh":                             "5; url=https://" + testPublic + "/PasswordVault/logon.aspx",
		"Access-Control-Allow-Origin":         "https://" + testPublic,
		"Content-Security-Policy":             "default-src 'self' " + testPublic + "; connect-src wss://" + testPublic + " https://api.other.test; frame-ancestors https://" + testPublic + "; img-src *.css.lab " + testPublic + " data:",
		"Content-Security-Policy-Report-Only": "script-src 'nonce-abc' http://pam.css.lab", // port 80: not the app
		"Cache-Control":                       "no-store https://pam.css.lab",              // not a header that names a URL
	} {
		if got := h.Get(k); got != want {
			t.Errorf("%s = %q, want %q", k, got, want)
		}
	}
	links := h.Values("Link")
	if links[0] != "<https://"+testPublic+"/static/app.js>; rel=preload; as=script" || links[1] != "<https://cdn.example/x.css>; rel=preload" {
		t.Errorf("Link = %q", links)
	}
}

func TestRewriteCSPLeavesOtherPoliciesAlone(t *testing.T) {
	o := newOriginRewriter("https://pam.css.lab", testPublic)
	for _, p := range []string{
		"default-src 'self'; script-src 'unsafe-inline' https://cdn.example",
		"frame-ancestors 'none'",
		"upgrade-insecure-requests",
		"img-src pam.css.lab.evil.test",
	} {
		if got := o.rewriteCSP(p); got != p {
			t.Errorf("rewriteCSP(%q) = %q", p, got)
		}
	}
	if got := o.rewriteCSP("connect-src pam.css.lab:*/api/"); got != "connect-src "+testPublic+"/api/" {
		t.Errorf("any-port source: %q", got)
	}
}

func TestProxyCookieDropsDomainAndOurOwnNames(t *testing.T) {
	for in, want := range map[string]string{
		"ASP.NET_SessionId=abc; Domain=.css.lab; Path=/; HttpOnly":  "ASP.NET_SessionId=abc; Path=/; HttpOnly",
		"sid=1; path=/; domain=kurtserdar.cloud.captivo.io; secure": "sid=1; path=/; secure",
		"sid=1; Path=/PasswordVault; SameSite=Lax":                  "sid=1; Path=/PasswordVault; SameSite=Lax",
		"pref=domain=x; Path=/":                                     "pref=domain=x; Path=/",
	} {
		got, ok := proxyCookie(in)
		if !ok || got != want {
			t.Errorf("proxyCookie(%q) = %q, %v; want %q", in, got, ok, want)
		}
	}
	if _, ok := proxyCookie("ca_session=forged; Path=/"); ok {
		t.Error("an app must not set the proxy's own session cookie")
	}
}

func TestCopyRespHeadersStripsCookieDomain(t *testing.T) {
	dst := http.Header{}
	copyRespHeaders(dst, map[string][]string{"Set-Cookie": {"a=1; Domain=pam.css.lab; Path=/", "ca_session=x"}})
	if got := dst.Values("Set-Cookie"); len(got) != 1 || got[0] != "a=1; Path=/" {
		t.Errorf("Set-Cookie = %q", got)
	}
}
