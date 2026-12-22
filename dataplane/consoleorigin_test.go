package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
)

func TestSessionEndpointsAreForTheConsolesOwnPages(t *testing.T) {
	down := false
	asked := 0
	o := newConsoleOrigins(func(host string) (string, error) {
		asked++
		if down {
			return "", errors.New("manager down")
		}
		if host == "acme.cloud.example.com" {
			return "https://acme.cloud.example.com", nil
		}
		return "", nil
	})
	call := func(method, host, origin string, ws bool) int {
		r := httptest.NewRequest(method, "http://dataplane:3103/guac-tunnel", nil)
		r.Header.Set("X-Forwarded-Host", host)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if ws {
			r.Header.Set("Connection", "Upgrade")
			r.Header.Set("Upgrade", "websocket")
		}
		w := httptest.NewRecorder()
		o.guard(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })(w, r)
		return w.Code
	}
	const console = "acme.cloud.example.com"
	for _, c := range []struct {
		name, method, host, origin string
		ws                         bool
		want                       int
	}{
		{"the console's page", "GET", console, "https://" + console, true, 200},
		{"an app of the same workspace", "GET", console, "https://wiki." + console, true, 403},
		{"another workspace", "GET", console, "https://other.cloud.example.com", true, 403},
		{"the right host over http", "GET", console, "http://" + console, true, 403},
		{"no origin", "GET", console, "", true, 403},
		{"an opaque origin", "GET", console, "null", true, 403},
		{"on an app host, from that app", "GET", "wiki." + console, "https://wiki." + console, true, 403},
		{"a plain read (the viewer's files)", "GET", console, "", false, 200},
		{"a write from an app", "POST", console, "https://wiki." + console, false, 403},
	} {
		if got := call(c.method, c.host, c.origin, c.ws); got != c.want {
			t.Errorf("%s: %d, want %d", c.name, got, c.want)
		}
	}
	before := asked
	call("GET", console, "https://"+console, true)
	if asked != before {
		t.Error("the manager's answer was not remembered")
	}
	down = true
	if got := call("GET", "platform.cloud.example.com", "https://platform.cloud.example.com", true); got != 403 {
		t.Errorf("no answer from the manager: %d, want 403", got)
	}
}

// Every endpoint that acts with the console's cookie is registered behind the check.
func TestConsoleEndpointsAreGuarded(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	found := 0
	for _, line := range strings.Split(string(src), "\n") {
		if regexp.MustCompile(`mux\.HandleFunc\("/(guac|kasm|web)-(tunnel|view)`).MatchString(line) {
			found++
			if !strings.Contains(line, "consoleGuard(") {
				t.Errorf("not guarded: %s", strings.TrimSpace(line))
			}
		}
	}
	if found != 7 {
		t.Errorf("found %d endpoints, want 7", found)
	}
}
