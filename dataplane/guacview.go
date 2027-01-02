package main

import (
	"context"
	"log"
	"net/http"

	"github.com/coder/websocket"
)

// serveGuacView attaches a viewer to an active gateway session by JOINING guacd's
// shared connection (select <connID>). guacd sends the joining user the current
// display keyframe, then live updates — so an idle screen is shown immediately.
// The viewer is read-only unless it holds control, in which case its input is
// forwarded to guacd (which routes it to the target, shared with the vendor).
func serveGuacView(hub *SessionHub, ctrl *ControlClient, reg *Registry, w http.ResponseWriter, r *http.Request) {
	sessionID := r.URL.Query().Get("session")
	if sessionID == "" {
		http.Error(w, "missing session", http.StatusBadRequest)
		return
	}
	ls := hub.Get(sessionID)
	if ls == nil {
		if len(sessionCookies(r)) == 0 {
			if _, e := r.Cookie(guestCookie); e != nil {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
		}
		http.Error(w, "session not found", http.StatusNotFound)
		return
	}
	v, status := viewerOf(ctrl, r, ls)
	if status != 0 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	viewerUserID := v.id
	// A recorded native SSH session: its terminal is streamed from here.
	if live, notify := ls.termHooks(); live != nil {
		serveTermView(ls, live, notify, v, w, r)
		return
	}
	// A recorded native RDP session: its connector decodes the picture.
	if connectorID, watchID := ls.rdpWatchHook(); watchID != "" {
		serveRdpView(ls, reg.Get(connectorID), watchID, v, w, r)
		return
	}
	connID, connectorID, guacdAddr := ls.shareInfo()
	if connID == "" {
		http.Error(w, "session not ready", http.StatusConflict)
		return
	}
	sess := reg.Get(connectorID)
	if sess == nil {
		http.Error(w, "connector offline", http.StatusBadGateway)
		return
	}
	// Join the existing connection by its ID: guacd streams the current picture,
	// then live updates.
	guac, br, readyArgs, err := joinGuacd(sess, guacdAddr, connID, r)
	if err != nil {
		log.Printf("guac-view session=%s: join on %s failed err=%v", sessionID, guacdAddr, err)
		http.Error(w, "guacd unreachable", http.StatusBadGateway)
		return
	}
	defer guac.Close()
	log.Printf("guac-view session=%s viewer=%s: joined connID=%s", sessionID, viewerUserID, connID)

	vctx, done := ls.watch(context.Background(), v)
	defer done()
	// Control the viewer holds goes back to the user when it leaves.
	defer ls.releaseControl(viewerUserID)

	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
		Subprotocols:       []string{"guacamole"},
	})
	if err != nil {
		log.Printf("guac-view session=%s: ws accept failed err=%v", sessionID, err)
		return
	}
	c.SetReadLimit(32 << 20) // 32 MiB bound: a live-view spectator sends little input; an unbounded read would let one frame OOM the shared data-plane.
	defer c.CloseNow()
	ctx := context.Background()

	if err := c.Write(ctx, websocket.MessageText, encodeInstruction(append([]string{"ready"}, readyArgs...)...)); err != nil {
		return
	}

	input := newControllerInput(ls, v,
		func(b []byte) error { _, err := guac.Write(b); return err },
		func(n string) { _ = c.Write(ctx, websocket.MessageText, encodeInstruction("captivo-notice", n)) })
	defer input.leave()

	errc := make(chan error, 2)
	// guacd -> viewer browser (keyframe first, then live).
	go func() {
		for {
			inst, rerr := readRawInstruction(br)
			if rerr != nil {
				errc <- rerr
				return
			}
			if captivoNotice(inst) {
				continue
			}
			if werr := c.Write(ctx, websocket.MessageText, inst); werr != nil {
				errc <- werr
				return
			}
		}
	}()
	// viewer browser -> guacd. Input only while this viewer holds control, but
	// protocol liveness always: see viewerMayForward -- guacd disconnects a user it
	// hears nothing from, and a watching viewer's only traffic is its sync echo.
	go func() {
		for {
			_, data, rerr := c.Read(ctx)
			if rerr != nil {
				errc <- rerr
				return
			}
			if werr := input.message(data); werr != nil {
				errc <- werr
				return
			}
		}
	}()
	// Log why the view ended. Without this a dropped viewer was indistinguishable
	// from a finished session in the log, and the browser shows the same sentence
	// for both.
	select {
	case err := <-errc:
		if err != nil {
			log.Printf("guac-view session=%s viewer=%s: view ended err=%v", sessionID, viewerUserID, err)
		}
	case <-vctx.Done():
		// A guest an admin removed or whose invite ran out, or a console user who may no longer watch.
		why := "the invite ended"
		if !v.guest {
			why = "you may no longer watch this session"
		}
		log.Printf("guac-view session=%s viewer=%s: view closed: %s", sessionID, viewerUserID, why)
		_ = c.Close(websocket.StatusPolicyViolation, why)
	}
}
