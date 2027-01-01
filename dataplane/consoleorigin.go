package main

import (
	"net/http"
	"time"
)

// consoleOriginTTL is how long the manager's answer for a host is remembered.
// It comes from the manager's configuration and changes only with a restart.
const consoleOriginTTL = time.Minute

// consoleOrigins knows the origin of the console on each host, as the manager
// says it (src/lib/http/console-origin.ts).
//
// The session endpoints act with the console's sign-in cookie, which also goes
// to the app hosts under the console's domain, and browsers put no limit of
// their own on which page may open a WebSocket. So the page's origin has to be
// the console's own.
type consoleOrigins struct {
	ask   func(host string) (consoleHost, error)
	cache *answerCache[consoleHost]
}

// consoleHost is what the manager says about a host.
type consoleHost struct {
	Origin string `json:"origin"` // the console's, "" when the host is not one
	// The isolated browser's page is on a host of its own (viewerhost.go), so
	// it is not served here.
	ViewerElsewhere bool `json:"viewerElsewhere"`
}

func newConsoleOrigins(ask func(host string) (consoleHost, error)) *consoleOrigins {
	return &consoleOrigins{ask: ask, cache: newAnswerCache[consoleHost]()}
}

func (o *consoleOrigins) host(r *http.Request) (consoleHost, error) {
	h := forwardedHost(r)
	return o.cache.get(h, consoleOriginTTL, time.Now, func() (consoleHost, bool, error) {
		v, err := o.ask(h)
		return v, err == nil && (v.Origin != "" || v.ViewerElsewhere), err
	})
}

// allows says whether r may go on. A plain read passes: it changes nothing, and
// CORS keeps another origin from seeing the answer. A WebSocket or a write needs
// an Origin that is the console's. No answer from the manager is a no.
func (o *consoleOrigins) allows(r *http.Request) bool {
	if !isWebSocketUpgrade(r) && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		return true
	}
	origin := r.Header.Get("Origin")
	if origin == "" || origin == "null" {
		return false
	}
	want, err := o.host(r)
	return err == nil && origin == want.Origin
}

// kasm is for the isolated browser's page: it is not served on this host once
// it has one of its own. What the console's page says about its session stays.
func (o *consoleOrigins) kasm(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h, err := o.host(r); err != nil || (h.ViewerElsewhere && !kasmPageCall(r)) {
			http.Error(w, "not served here: open the session from the console", http.StatusNotFound)
			return
		}
		next(w, r)
	}
}

// kasmPageCall tells the console page's own two calls from the browser's page:
// "I am here" and "I am leaving". They show nothing of it.
func kasmPageCall(r *http.Request) bool {
	return r.Method == http.MethodPost && (r.URL.Path == "/kasm-tunnel/here" || r.URL.Path == "/kasm-tunnel/leave")
}

func (o *consoleOrigins) guard(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !o.allows(r) {
			http.Error(w, "refused: open this from the console", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

// ConsoleHost asks the manager about host.
func (c *ControlClient) ConsoleHost(host string) (consoleHost, error) {
	var out consoleHost
	err := c.post("/api/internal/console-origin", map[string]string{"host": host}, &out)
	return out, err
}
