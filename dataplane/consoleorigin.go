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
	ask   func(host string) (string, error)
	cache *answerCache[string]
}

func newConsoleOrigins(ask func(host string) (string, error)) *consoleOrigins {
	return &consoleOrigins{ask: ask, cache: newAnswerCache[string]()}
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
	want, err := o.cache.get(forwardedHost(r), consoleOriginTTL, time.Now, func() (string, bool, error) {
		v, err := o.ask(forwardedHost(r))
		return v, err == nil && v != "", err
	})
	return err == nil && origin == want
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

// ConsoleOrigin asks the manager for the console origin on host; "" when the
// host is not a console.
func (c *ControlClient) ConsoleOrigin(host string) (string, error) {
	var out struct {
		Origin string `json:"origin"`
	}
	err := c.post("/api/internal/console-origin", map[string]string{"host": host}, &out)
	return out.Origin, err
}
