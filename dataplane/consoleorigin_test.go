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
	o := newConsoleOrigins(func(host string) (consoleHost, error) {
		asked++
		if down {
			return consoleHost{}, errors.New("manager down")
		}
		if host == "acme.cloud.example.com" {
			return consoleHost{Origin: "https://acme.cloud.example.com"}, nil
		}
		return consoleHost{}, nil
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

// Once the isolated browser's page has its own host, no other host serves it.
func TestKasmPagesAreServedInOnePlace(t *testing.T) {
	var says consoleHost
	var down error
	call := func() int {
		o := newConsoleOrigins(func(string) (consoleHost, error) { return says, down })
		w := httptest.NewRecorder()
		o.guard(o.kasm(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))(w, httptest.NewRequest("GET", "https://manager.example.test/kasm-tunnel/?site=s1", nil))
		return w.Code
	}
	says = consoleHost{Origin: "https://manager.example.test"}
	if got := call(); got != http.StatusOK {
		t.Errorf("no host of its own: %d", got)
	}
	says.ViewerElsewhere = true
	if got := call(); got != http.StatusNotFound {
		t.Errorf("a host of its own: %d", got)
	}
	says, down = consoleHost{}, errors.New("manager down")
	if got := call(); got != http.StatusNotFound {
		t.Errorf("no answer: %d", got)
	}
}

// The console's page says "here" and "leaving" on its own host, wherever the
// browser's page is served; nothing else of it is.
func TestKasmPageCallsStayOnTheConsole(t *testing.T) {
	const host = "https://manager.example.test"
	o := newConsoleOrigins(func(string) (consoleHost, error) {
		return consoleHost{Origin: host, ViewerElsewhere: true}, nil
	})
	for _, c := range []struct {
		method, path, origin string
		want                 int
	}{
		{"POST", "/kasm-tunnel/here?site=s1", host, 200},
		{"POST", "/kasm-tunnel/leave?site=s1", host, 200},
		{"POST", "/kasm-tunnel/here?site=s1", "https://evil.example.test", 403},
		{"GET", "/kasm-tunnel/here?site=s1", host, 404},
		{"POST", "/kasm-tunnel/?site=s1", host, 404},
		{"POST", "/kasm-tunnel/here/x", host, 404},
	} {
		r := httptest.NewRequest(c.method, host+c.path, nil)
		r.Header.Set("Origin", c.origin)
		w := httptest.NewRecorder()
		o.guard(o.kasm(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))(w, r)
		if w.Code != c.want {
			t.Errorf("%s %s from %s: %d, want %d", c.method, c.path, c.origin, w.Code, c.want)
		}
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
			if !strings.Contains(line, "consoleGuard(") && !strings.Contains(line, "hereGuard(origins.guard(") {
				t.Errorf("not guarded: %s", strings.TrimSpace(line))
			}
			if strings.Contains(line, `("/kasm-`) && !strings.Contains(line, "origins.kasm(") {
				t.Errorf("served beside the viewer host: %s", strings.TrimSpace(line))
			}
		}
	}
	if found != 8 {
		t.Errorf("found %d endpoints, want 8", found)
	}
}
