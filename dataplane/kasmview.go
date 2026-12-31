package main

import (
	"net"
	"net/http"
	"strings"
)

// serveKasmView attaches an admin viewer to an active ISOLATED (KasmVNC) session by
// opening a SECOND shared client to the same per-session Xvnc (the vendor stays
// connected thanks to Xvnc -AlwaysShared). A viewer watches; their input goes on
// only while they hold control (kasmviewfilter.go). The page's view_only setting
// just keeps the client from sending any.
// It mirrors the vendor tunnel's reverse-proxy shape but attaches to an existing hub
// session instead of opening a new one.
func serveKasmView(hub *SessionHub, ctrl *ControlClient, reg *Registry, w http.ResponseWriter, r *http.Request) {
	token, viewerUserID, _, err := resolveSessionCookie(ctrl, r)
	if err != nil || viewerUserID == "" {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	// The KasmVNC client's follow-up asset/WS requests carry no ?session, so pin it
	// in a cookie the way the vendor tunnel pins ca_kasm_site.
	sessionID := r.URL.Query().Get("session")
	if sessionID == "" {
		if c, e := r.Cookie("ca_kasm_view"); e == nil {
			sessionID = c.Value
		}
	}
	if r.URL.Query().Get("session") != "" {
		http.SetCookie(w, &http.Cookie{Name: "ca_kasm_view", Value: sessionID, Path: "/kasm-view", HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode})
	}
	relayKasmWatch(hub, ctrl, reg, watcher{id: viewerUserID, token: token}, sessionID, kasmMount{prefix: "/kasm-view", framedBy: "'self'"}, w, r)
}

// relayKasmWatch relays one request of a viewer's page to the session's display.
func relayKasmWatch(hub *SessionHub, ctrl *ControlClient, reg *Registry, viewer watcher, sessionID string, at kasmMount, w http.ResponseWriter, r *http.Request) {
	ls := hub.Get(sessionID)
	if ls == nil {
		http.Error(w, "session not found", http.StatusNotFound)
		return
	}
	if allow, e := ctrl.ViewAuthz(viewer.id, ls.siteID); e != nil || !allow {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	connectorID, kasmAddr, kasmPort, vncAuth := ls.kasmAttach()
	if kasmAddr == "" {
		http.Error(w, "not an isolated session", http.StatusConflict)
		return
	}
	sess := reg.Get(connectorID)
	if sess == nil {
		http.Error(w, "connector offline", http.StatusBadGateway)
		return
	}

	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") { // live RFB on the vendor's display
		addr := kasmSessionAddr(kasmAddr, kasmPort)
		setKasmVNCAuth(r, true, vncAuth)
		relayKasmView(ls, viewer, addr, func() (net.Conn, error) { return dialGuacd(sess, addr) }, w, r)
		return
	}
	// The static web client, from the always-on hub, through the connector.
	proxy := newKasmProxy(kasmAddr, at.framedBy, func() (net.Conn, error) { return dialGuacd(sess, kasmAddr) })
	r.URL.Path = at.path(r)
	setKasmVNCAuth(r, false, "")
	proxy.ServeHTTP(w, r)
}
