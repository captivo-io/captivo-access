package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"
)

const (
	testViewer  = "https://view.access.example.test"
	testConsole = "https://manager.access.example.test"
)

type viewerSessions map[string]string // sign-in token -> user

func (s viewerSessions) ResolveSession(token string) (string, string, error) {
	if token == "outage" {
		return "", "", errors.New("manager down")
	}
	return s[token], "", nil
}

type viewerFixture struct {
	t        *testing.T
	store    *viewerStore
	sessions viewerSessions
	now      time.Time
	h        http.Handler
	reached  []string // what KasmVNC was asked for
	viewerOf string
	askErr   error
	limit    int // requests let through where the limit applies; 0: all
	limited  int
}

func newViewerFixture(t *testing.T) *viewerFixture {
	f := &viewerFixture{t: t, store: newViewerStore(), sessions: viewerSessions{"tok": "u1"}, now: time.Now(), viewerOf: testConsole}
	f.store.now = func() time.Time { return f.now }
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.reached = append(f.reached, r.URL.Path)
		if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
			t.Errorf("KasmVNC received the browser's %v", r.Header)
		}
		w.Header().Set("Set-Cookie", "x=1")
		_, _ = w.Write([]byte("client"))
	}))
	t.Cleanup(hub.Close)
	addr := hub.Listener.Addr().String()
	v := newViewerHosts(f.store, f.sessions, func(string) (string, error) { return f.viewerOf, f.askErr },
		func(w http.ResponseWriter, r *http.Request, p *viewerPage) {
			at := kasmMount{prefix: "/v/" + p.id + "/c", framedBy: "'self' " + p.Console}
			r.URL.Path = at.path(r)
			setKasmVNCAuth(r, false, "")
			newKasmProxy(addr, at.framedBy, func() (net.Conn, error) { return net.Dial("tcp", addr) }).ServeHTTP(w, r)
		})
	f.h = v.wrap(func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if f.limited++; f.limit > 0 && f.limited > f.limit {
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			h(w, r)
		}
	}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) }))
	return f
}

func (f *viewerFixture) ticket(n int) string {
	code := fmt.Sprintf("%040d", n)
	if !f.store.add(code, viewerGrant{Origin: testViewer, Console: testConsole, UserID: "u1", Token: "tok", SiteID: "s1"}) {
		f.t.Fatal("ticket refused")
	}
	return code
}

func (f *viewerFixture) get(path string, with ...func(*http.Request)) *http.Response {
	r := httptest.NewRequest("GET", testViewer+path, nil)
	for _, w := range with {
		w(r)
	}
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	return w.Result()
}

// open uses a ticket and returns the page's address and its cookie.
func (f *viewerFixture) open(n int) (string, *http.Cookie) {
	res := f.get("/open?ticket=" + f.ticket(n) + "&w=1200&h=800&resize=scale&host=elsewhere.test")
	if res.StatusCode != http.StatusSeeOther || len(res.Cookies()) != 1 {
		f.t.Fatalf("open: %d %v", res.StatusCode, res.Cookies())
	}
	return res.Header.Get("Location"), res.Cookies()[0]
}

func with(c *http.Cookie) func(*http.Request) { return func(r *http.Request) { r.AddCookie(c) } }

func TestViewerTicketOpensOnePageOnce(t *testing.T) {
	f := newViewerFixture(t)
	page, c := f.open(1)
	if !regexp.MustCompile(`^/v/[0-9a-f]{32}/$`).MatchString(page) {
		t.Errorf("page %q", page) // and so without the ticket
	}
	if !strings.HasPrefix(c.Name, "__Host-") || c.Domain != "" || c.Path != "/" || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode {
		t.Errorf("cookie %+v", c)
	}
	if res := f.get("/open?ticket=" + fmt.Sprintf("%040d", 1)); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("a used ticket: %d", res.StatusCode)
	}
	late := f.ticket(2)
	f.now = f.now.Add(viewerTicketAge)
	if res := f.get("/open?ticket=" + late); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("a late ticket: %d", res.StatusCode)
	}
	other := f.ticket(3)
	if res := f.get("/open?ticket="+other, func(r *http.Request) { r.Header.Set("X-Forwarded-Host", "view.other.example.test") }); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("a ticket on another viewer host: %d", res.StatusCode)
	}
}

func TestViewerPageNeedsItsOwnCookieAndALiveSignIn(t *testing.T) {
	f := newViewerFixture(t)
	page, c := f.open(1)
	_, second := f.open(2)
	console := &http.Cookie{Name: sessionCookieName, Value: "tok"}

	res := f.get(page, with(c))
	body := readAll(t, res)
	if res.StatusCode != 200 || !strings.Contains(body, `src="c/?path=v%2F`) || strings.Contains(body, "elsewhere") {
		t.Fatalf("%d %s", res.StatusCode, body)
	}
	if csp := res.Header.Get("Content-Security-Policy"); !strings.HasSuffix(csp, "frame-ancestors "+testConsole) || !strings.Contains(csp, "default-src 'none'") {
		t.Errorf("policy %q", csp)
	}
	res = f.get(page+"c/app.js", with(c), with(console))
	if res.StatusCode != 200 || len(f.reached) != 1 || f.reached[0] != "/app.js" || len(res.Cookies()) != 0 {
		t.Errorf("client file: %d %v %v", res.StatusCode, f.reached, res.Cookies())
	}
	if csp := res.Header.Get("Content-Security-Policy"); !strings.HasSuffix(csp, "frame-ancestors 'self' "+testConsole) {
		t.Errorf("client policy %q", csp)
	}

	f.reached = nil
	for name, r := range map[string][]func(*http.Request){
		"no cookie":           nil,
		"the console's":       {with(console)},
		"another page's":      {with(second)},
		"its name, not value": {with(&http.Cookie{Name: c.Name, Value: second.Value})},
	} {
		if res := f.get(page+"c/app.js", r...); res.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s: %d", name, res.StatusCode)
		}
	}
	// The console's own paths are nothing here, whoever asks.
	for _, p := range []string{"/", "/kasm-tunnel/?site=s1", "/kasm-view/?session=x", "/guac-tunnel", page + "c/../../x", page + "other"} {
		if res := f.get(p, with(console), with(c)); res.StatusCode != http.StatusNotFound {
			t.Errorf("%s: %d", p, res.StatusCode)
		}
	}
	if len(f.reached) != 0 {
		t.Errorf("reached %v", f.reached)
	}

	delete(f.sessions, "tok")
	if res := f.get(page, with(c)); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("signed out: %d", res.StatusCode)
	}
	f.sessions["tok"] = "u1"
	if res := f.get(page, with(c)); res.StatusCode != http.StatusUnauthorized {
		t.Errorf("the page outlived its sign-in: %d", res.StatusCode)
	}
}

func TestViewerWebSocketIsForItsOwnPage(t *testing.T) {
	f := newViewerFixture(t)
	page, c := f.open(1)
	ws := func(origin string) func(*http.Request) {
		return func(r *http.Request) {
			r.Header.Set("Connection", "Upgrade")
			r.Header.Set("Upgrade", "websocket")
			if origin != "" {
				r.Header.Set("Origin", origin)
			}
		}
	}
	for _, o := range []string{"", "null", testConsole, "https://wiki.access.example.test", "http://view.access.example.test"} {
		if res := f.get(page+"c/websockify", with(c), ws(o)); res.StatusCode != http.StatusForbidden {
			t.Errorf("origin %q: %d", o, res.StatusCode)
		}
	}
	if len(f.reached) != 0 {
		t.Errorf("reached %v", f.reached)
	}
	if res := f.get(page+"c/websockify", with(c), ws(testViewer)); res.StatusCode != 200 || len(f.reached) != 1 {
		t.Errorf("its own page: %d", res.StatusCode)
	}
}

// Without the manager's word, a host named view.* is an app like any other.
func TestViewerHostIsTheManagersToName(t *testing.T) {
	f := newViewerFixture(t)
	f.viewerOf = ""
	if res := f.get("/open?ticket=" + f.ticket(1)); res.StatusCode != http.StatusTeapot {
		t.Errorf("setting off: %d", res.StatusCode)
	}
	f = newViewerFixture(t)
	if res := f.get("/", func(r *http.Request) { r.Header.Set("X-Forwarded-Host", "wiki.access.example.test") }); res.StatusCode != http.StatusTeapot {
		t.Errorf("an app: %d", res.StatusCode)
	}
	f = newViewerFixture(t)
	f.askErr = errors.New("manager down")
	if res := f.get("/"); res.StatusCode != http.StatusBadGateway {
		t.Errorf("no answer: %d", res.StatusCode)
	}
}

// The limit is for requests that show no page's cookie.
func TestViewerLimitsRequestsWithoutAPage(t *testing.T) {
	f := newViewerFixture(t)
	f.limit = 3
	page, c := f.open(1)
	for range 20 {
		if res := f.get(page+"c/app.js", with(c)); res.StatusCode != http.StatusOK {
			t.Fatalf("its own page: %d", res.StatusCode)
		}
	}
	last := 0
	for range 5 {
		last = f.get(page + "c/app.js").StatusCode
	}
	if last != http.StatusTooManyRequests {
		t.Errorf("without the cookie: %d", last)
	}
}

func TestViewerTicketRegistration(t *testing.T) {
	store := newViewerStore()
	h := serveViewerTicket(store, "s3cret")
	post := func(secret, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/viewer-ticket", strings.NewReader(body))
		r.Header.Set("x-dataplane-secret", secret)
		w := httptest.NewRecorder()
		h(w, r)
		return w
	}
	body := func(more string) string {
		return `{"ticket":"` + strings.Repeat("a", 43) + `","origin":"` + testViewer + `","console":"` + testConsole + `","userId":"u1","sessionToken":"tok"` + more + `}`
	}
	if w := post("wrong", body(`,"siteId":"s1"`)); w.Code != http.StatusForbidden {
		t.Errorf("without the secret: %d", w.Code)
	}
	for _, more := range []string{"", `,"siteId":"s1","watch":"x"`, `,"siteId":"s1","console":"https://a.test; script-src *"`, `,"siteId":"s1","console":"` + testViewer + `"`, `,"siteId":"s1","sessionToken":""`} {
		if w := post("s3cret", body(more)); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", more, w.Code)
		}
	}
	if w := post("s3cret", body(`,"siteId":"s1"`)); w.Code != 200 || !strings.Contains(w.Body.String(), `"ok":true`) {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	for i := range 3 * viewerPerUser {
		store.add(fmt.Sprintf("%040d", i), viewerGrant{Origin: testViewer, UserID: "u1"})
	}
	if len(store.tickets) > viewerPerUser {
		t.Errorf("%d tickets kept for one user", len(store.tickets))
	}
}

func readAll(t *testing.T, res *http.Response) string {
	t.Helper()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
