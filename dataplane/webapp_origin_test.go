package main

import (
	"net/http/httptest"
	"testing"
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
