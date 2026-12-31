package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"html/template"
	"log"
	"net/http"
	"net/url"
	pathpkg "path"
	"regexp"
	"strings"
	"sync"
	"time"
)

// The isolated browser's page on a host name of its own (view.<domain>), when
// the manager's setting ISOLATED_VIEWER_HOST is on. The page comes from the
// customer's network, so on that host it has nothing of the console within
// reach: another origin, and no console sign-in.
//
//   - The console asks the manager for a ticket and frames /open?ticket=... The
//     manager registers the ticket here first (POST /viewer-ticket): whose
//     sign-in, which resource or session, which console.
//   - A ticket opens one page, once, within seconds: /v/<id>/. Its cookie is for
//     this host only and for that page only. The console's sign-in cookie, which
//     browsers send to every host under the console's domain, is not looked at.
//   - /v/<id>/ is a small page of ours around KasmVNC's (/v/<id>/c/). The console
//     and it exchange messages, each naming the other's origin; the console can
//     no longer look into the frame.
//
// The sign-in is resolved on every request, as for the console's own endpoints,
// and the session itself runs through the same code as on the console's host.

const (
	viewerLabel        = "view"
	viewerCookie       = "__Host-ca_view_" // + the page's id
	viewerTicketAge    = 30 * time.Second
	viewerPageAge      = 12 * time.Hour
	viewerTicketMin    = 32 // characters
	viewerPerUser      = 32 // tickets and pages one user has at a time; the oldest goes
	viewerHostRemember = time.Minute
)

// viewerGrant is what a ticket, and then the page it opened, is for.
type viewerGrant struct {
	Origin  string // the viewer host's own
	Console string // the only page that may frame it
	UserID  string
	Token   string // the sign-in it was asked from; never logged
	SiteID  string // to open an isolated session, or
	Watch   string // to watch this live session
}

type viewerTicketEntry struct {
	viewerGrant
	exp time.Time
}

type viewerPage struct {
	viewerGrant
	id     string
	secret [sha256.Size]byte // of the cookie
	w, h   int
	keep   string     // a phone's name for its session (kasmkeep.go)
	params url.Values // KasmVNC's settings
	exp    time.Time
}

type viewerStore struct {
	mu      sync.Mutex
	tickets map[string]viewerTicketEntry
	pages   map[string]*viewerPage
	now     func() time.Time
}

func newViewerStore() *viewerStore {
	return &viewerStore{tickets: map[string]viewerTicketEntry{}, pages: map[string]*viewerPage{}, now: time.Now}
}

func (s *viewerStore) add(code string, g viewerGrant) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for k, t := range s.tickets {
		if !now.Before(t.exp) {
			delete(s.tickets, k)
		}
	}
	if _, taken := s.tickets[code]; taken {
		return false
	}
	dropOldest(s.tickets, g.UserID, func(t viewerTicketEntry) (string, time.Time) { return t.UserID, t.exp })
	s.tickets[code] = viewerTicketEntry{viewerGrant: g, exp: now.Add(viewerTicketAge)}
	return true
}

// open uses a ticket up and makes its page. The string is the cookie's value.
func (s *viewerStore) open(code, host string, w, h int, params url.Values) (*viewerPage, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	t, ok := s.tickets[code]
	delete(s.tickets, code)
	if !ok || !now.Before(t.exp) || originHost(t.Origin) != host {
		return nil, ""
	}
	for k, p := range s.pages {
		if !now.Before(p.exp) {
			delete(s.pages, k)
		}
	}
	dropOldest(s.pages, t.UserID, func(p *viewerPage) (string, time.Time) { return p.UserID, p.exp })
	secret := randomHex(32)
	p := &viewerPage{viewerGrant: t.viewerGrant, id: randomHex(16), secret: sha256.Sum256([]byte(secret)), w: w, h: h, params: params, exp: now.Add(viewerPageAge)}
	s.pages[p.id] = p
	return p, secret
}

// dropOldest makes room for one more of userID's entries.
func dropOldest[T any](m map[string]T, userID string, of func(T) (string, time.Time)) {
	n, oldest := 0, ""
	var at time.Time
	for k, v := range m {
		if u, exp := of(v); u == userID {
			if n++; oldest == "" || exp.Before(at) {
				oldest, at = k, exp
			}
		}
	}
	if n >= viewerPerUser {
		delete(m, oldest)
	}
}

// page is the page id names, when r carries its cookie and is on its host.
func (s *viewerStore) page(id string, r *http.Request) *viewerPage {
	s.mu.Lock()
	p := s.pages[id]
	s.mu.Unlock()
	if p == nil || !s.now().Before(p.exp) || originHost(p.Origin) != forwardedHost(r) {
		return nil
	}
	sum := sha256.Sum256([]byte(readCookie(r, viewerCookie+id)))
	if subtle.ConstantTimeCompare(sum[:], p.secret[:]) != 1 {
		return nil
	}
	return p
}

func (s *viewerStore) drop(id string) {
	s.mu.Lock()
	delete(s.pages, id)
	s.mu.Unlock()
}

func (s *viewerStore) has(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pages[id] != nil
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func originHost(origin string) string {
	u, err := url.Parse(origin)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

var originRe = regexp.MustCompile(`^https?://[a-z0-9.-]+(:[0-9]{1,5})?$`)

// serveViewerTicket is POST /viewer-ticket on the internal listener.
func serveViewerTicket(store *viewerStore, secret string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !dpAuthorized(r, secret) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var b struct {
			Ticket       string `json:"ticket"`
			Origin       string `json:"origin"`
			Console      string `json:"console"`
			UserID       string `json:"userId"`
			SessionToken string `json:"sessionToken"`
			SiteID       string `json:"siteId"`
			Watch        string `json:"watch"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&b) != nil || len(b.Ticket) < viewerTicketMin ||
			!originRe.MatchString(b.Origin) || !originRe.MatchString(b.Console) || b.Origin == b.Console ||
			b.UserID == "" || b.SessionToken == "" || (b.SiteID == "") == (b.Watch == "") {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "reason": "invalid_body"})
			return
		}
		ok := store.add(b.Ticket, viewerGrant{Origin: b.Origin, Console: b.Console, UserID: b.UserID, Token: b.SessionToken, SiteID: b.SiteID, Watch: b.Watch})
		writeJSON(w, http.StatusOK, map[string]any{"ok": ok})
	}
}

// viewerHosts serves the viewer hosts and leaves every other host to next.
type viewerHosts struct {
	store    *viewerStore
	sessions sessionResolver
	// consoleOf is the console a viewer host belongs to, "" for any other host.
	consoleOf func(host string) (string, error)
	cache     *answerCache[string]
	// kasm relays one request of a page to KasmVNC.
	kasm func(w http.ResponseWriter, r *http.Request, p *viewerPage)
}

func newViewerHosts(store *viewerStore, sessions sessionResolver, consoleOf func(string) (string, error), kasm func(http.ResponseWriter, *http.Request, *viewerPage)) *viewerHosts {
	return &viewerHosts{store: store, sessions: sessions, consoleOf: consoleOf, cache: newAnswerCache[string](), kasm: kasm}
}

// pageOf is the page a request belongs to and what it asks of it: "" for the
// page itself, "c/..." for KasmVNC's. Nil when it carries no page's cookie;
// found is false when the path is none of a page's.
func (v *viewerHosts) pageOf(r *http.Request) (p *viewerPage, path string, found bool) {
	rest, ok := strings.CutPrefix(r.URL.Path, "/v/")
	id, path, slash := strings.Cut(rest, "/")
	if !ok || !slash || pathpkg.Clean(r.URL.Path) != strings.TrimSuffix(r.URL.Path, "/") {
		return nil, "", false
	}
	return v.store.page(id, r), path, true
}

// wrap puts limit before requests that carry no page's cookie. Those that do
// belong to a sign-in, and one opening of KasmVNC is some fifteen of them.
func (v *viewerHosts) wrap(limit func(http.HandlerFunc) http.HandlerFunc, next http.Handler) http.Handler {
	limited := limit(v.serve)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := forwardedHost(r)
		if !strings.HasPrefix(host, viewerLabel+".") {
			next.ServeHTTP(w, r)
			return
		}
		console, err := v.cache.get(host, viewerHostRemember, time.Now, func() (string, bool, error) {
			c, err := v.consoleOf(host)
			return c, err == nil, err
		})
		switch {
		case err != nil:
			errorPage(w, r, http.StatusBadGateway, "Not available", "This address can't be reached right now.", "Try again shortly.")
		case console == "":
			next.ServeHTTP(w, r)
		default:
			if p, _, _ := v.pageOf(r); p != nil {
				v.serve(w, r)
				return
			}
			limited(w, r)
		}
	})
}

func (v *viewerHosts) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	refuse := func(status int) {
		w.Header().Set("Cache-Control", "no-store")
		errorPage(w, r, status, "This page can't be opened here", "Isolated browser sessions open from the console.", "Go back to the console and open the session again.")
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		refuse(http.StatusMethodNotAllowed)
		return
	}
	if r.URL.Path == "/open" {
		v.open(w, r, refuse)
		return
	}
	p, path, found := v.pageOf(r)
	if !found {
		refuse(http.StatusNotFound)
		return
	}
	if p == nil {
		refuse(http.StatusUnauthorized)
		return
	}
	if isWebSocketUpgrade(r) && r.Header.Get("Origin") != p.Origin {
		refuse(http.StatusForbidden)
		return
	}
	// Signed out, or the sign-in ended by an admin: the page ends with it.
	userID, _, err := v.sessions.ResolveSession(p.Token)
	if err != nil || userID != p.UserID {
		if err == nil {
			v.store.drop(p.id)
		}
		refuse(http.StatusUnauthorized)
		return
	}
	switch {
	case path == "":
		p.serveFrame(w)
	case strings.HasPrefix(path, "c/"):
		v.kasm(w, r, p)
	default:
		refuse(http.StatusNotFound)
	}
}

func (v *viewerHosts) open(w http.ResponseWriter, r *http.Request, refuse func(int)) {
	q := r.URL.Query()
	params := url.Values{}
	for _, k := range viewerParams {
		if q.Has(k) {
			params.Set(k, q.Get(k))
		}
	}
	p, secret := v.store.open(q.Get("ticket"), forwardedHost(r), parseKasmDim(q.Get("w")), parseKasmDim(q.Get("h")), params)
	if p == nil {
		refuse(http.StatusUnauthorized)
		return
	}
	p.keep = parseKasmKeep(q.Get("keep"))
	// Cookies of pages that are gone.
	for _, c := range r.Cookies() {
		if id, ok := strings.CutPrefix(c.Name, viewerCookie); ok && !v.store.has(id) {
			http.SetCookie(w, &http.Cookie{Name: c.Name, Path: "/", MaxAge: -1, HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode})
		}
	}
	// No Domain: this host only (the __Host- prefix makes the browser hold us to it).
	http.SetCookie(w, &http.Cookie{Name: viewerCookie + p.id, Value: secret, Path: "/", HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode})
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, "/v/"+p.id+"/", http.StatusSeeOther)
}

// viewerParams are KasmVNC's settings the console chooses.
var viewerParams = []string{"resize", "view_only", "clipboard_seamless", "clipboard_up", "clipboard_down",
	"quality", "dynamic_quality_min", "dynamic_quality_max", "treat_lossless", "video_quality", "enable_webp"}

func (p *viewerPage) serveFrame(w http.ResponseWriter) {
	q := url.Values{"path": {"v/" + p.id + "/c/websockify"}}
	for k, v := range p.params {
		q[k] = v
	}
	nonce := randomHex(16)
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors "+p.Console)
	if err := viewerTmpl.Execute(w, map[string]any{"Nonce": nonce, "Src": "c/?" + q.Encode(), "Console": p.Console}); err != nil {
		log.Printf("viewer: %v", err)
	}
}

// The console hears when KasmVNC is connected and when it no longer is, and how
// far down it was touched (to keep that spot above a phone's keyboard). It can ask for
// focus on the remote screen, a key from its on-screen keyboard ("key"), a key
// from its own text field, which must keep the focus ("type"), and the mouse
// back when a session was ended. src/lib/isolated/viewer.ts is the other side.
//
// KasmVNC's keyboard listens on a hidden input of its page (noVNC_keyboardinput)
// and takes a made-up event when it has key and code.
var viewerTmpl = template.Must(template.New("viewer").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Isolated browser</title>
<style nonce="{{.Nonce}}">html,body{margin:0;height:100%;background:#000;overflow:hidden}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style>
</head>
<body>
<iframe id="v" title="Isolated browser" src="{{.Src}}" allow="clipboard-read; clipboard-write"></iframe>
<script nonce="{{.Nonce}}">
(function () {
  var origin = {{.Console}};
  var frame = document.getElementById("v");
  function doc() { return frame.contentDocument; }
  function input() {
    var d = doc();
    return d && (d.getElementById("noVNC_keyboardinput") || d.getElementById("noVNC_keyboard"));
  }
  var poll = setInterval(function () {
    var d = doc();
    if (!d || !d.documentElement.classList.contains("noVNC_connected")) return;
    clearInterval(poll);
    parent.postMessage({ captivo: "connected" }, origin);
    var watch = setInterval(function () {
      if (doc() === d && d.documentElement.classList.contains("noVNC_connected")) return;
      clearInterval(watch);
      parent.postMessage({ captivo: "lost" }, origin);
    }, 500);
    d.addEventListener("touchstart", function (e) {
      if (e.touches[0] && frame.clientHeight) parent.postMessage({ captivo: "touched", y: e.touches[0].clientY / frame.clientHeight }, origin);
    }, { capture: true, passive: true });
  }, 250);
  addEventListener("message", function (e) {
    if (e.origin !== origin || e.source !== parent || !e.data) return;
    var m = e.data, el = input();
    if (m.captivo === "release") {
      var d = doc();
      if (d && d.pointerLockElement) d.exitPointerLock();
    } else if (m.captivo === "focus" && el) {
      el.focus({ preventScroll: true });
    } else if ((m.captivo === "key" || m.captivo === "type") && el && m.init) {
      if (m.captivo === "key" && doc().activeElement !== el) el.focus({ preventScroll: true });
      el.dispatchEvent(new frame.contentWindow.KeyboardEvent(m.down ? "keydown" : "keyup", {
        key: String(m.init.key), code: String(m.init.code), keyCode: m.init.keyCode | 0, which: m.init.keyCode | 0,
        shiftKey: !!m.init.shiftKey, ctrlKey: !!m.init.ctrlKey, altKey: !!m.init.altKey, metaKey: !!m.init.metaKey,
        bubbles: true, cancelable: true
      }));
    }
  });
})();
</script>
</body>
</html>
`))

// serveViewerKasm relays a page's KasmVNC requests: the user's own session, or
// a live one an admin watches.
func serveViewerKasm(ctrl *ControlClient, reg *Registry, hub *SessionHub, audit *AuditQueue) func(http.ResponseWriter, *http.Request, *viewerPage) {
	return func(w http.ResponseWriter, r *http.Request, p *viewerPage) {
		at := kasmMount{prefix: "/v/" + p.id + "/c", framedBy: "'self' " + p.Console}
		if p.Watch != "" {
			relayKasmWatch(hub, ctrl, reg, watcher{id: p.UserID, token: p.Token}, p.Watch, at, w, r)
			return
		}
		d, ok := kasmDescriptor(ctrl, p.UserID, p.SiteID)
		if !ok {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		relayKasmSession(ctrl, reg, hub, audit, kasmCaller{token: p.Token, userID: p.UserID, siteID: p.SiteID, w: p.w, h: p.h, keep: p.keep}, d, at, w, r)
	}
}

// ViewerConsole asks the manager which console the viewer host belongs to; ""
// when host is no viewer host, or the manager has none.
func (c *ControlClient) ViewerConsole(host string) (string, error) {
	var out struct {
		ViewerOf string `json:"viewerOf"`
	}
	err := c.post("/api/internal/console-origin", map[string]string{"host": host}, &out)
	return out.ViewerOf, err
}

// kasmMount is where KasmVNC's page is served and who may frame it.
type kasmMount struct{ prefix, framedBy string }

// path is r's path as KasmVNC knows it.
func (m kasmMount) path(r *http.Request) string {
	if p := strings.TrimPrefix(r.URL.Path, m.prefix); p != "" {
		return p
	}
	return "/"
}

// kasmCaller is who opens an isolated session on which resource, from a screen
// of w x h (0: not known).
type kasmCaller struct {
	token, userID, siteID string
	w, h                  int
	keep                  string // a phone's name for its session, "" otherwise (kasmkeep.go)
}
