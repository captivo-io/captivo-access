package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// openKasmSession asks the in-container broker to start an isolated KasmVNC
// session at url and returns the assigned per-session port. It writes an HTTP/1.0
// POST /session and reads the response over the same relay stream. status is the
// HTTP status (so the caller can surface 503 capacity); err is set only on
// transport/parse failure. This is deliberately self-contained (not shared with
// the former transport A, now removed).
func parseKasmDim(s string) int {
	if s == "" {
		return 0
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

func splitKasmSize(s string) (int, int, bool) {
	i := strings.IndexByte(s, 'x')
	if i <= 0 {
		return 0, 0, false
	}
	w, e1 := strconv.Atoi(s[:i])
	h, e2 := strconv.Atoi(s[i+1:])
	if e1 != nil || e2 != nil {
		return 0, 0, false
	}
	return w, h, true
}

func clampKasmDim(v, lo, hi, def int) int {
	if v <= 0 {
		return def
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// kasmWatermark is what the broker draws over an isolated session. Text is the
// UTC form ("who  %Y-%m-%d %H:%M UTC"); Zoned, when set, is the same in the
// workspace's zone, drawn by KasmVNC as UTC plus OffsetMinutes. A broker that
// predates the zoned form ignores those keys and draws Text.
type kasmWatermark struct {
	Text          string
	Zoned         string
	OffsetMinutes int
}

func openKasmSession(rw io.ReadWriter, host, auth, target string, copyOut, pasteIn bool, w, h int, wm kasmWatermark, insecure, keys bool, proxy, proxyToken string) (id string, port, status int, vncAuth string, err error) {
	zoned := ""
	if wm.Zoned != "" && wm.OffsetMinutes >= -24*60 && wm.OffsetMinutes <= 24*60 {
		zoned = `,"watermarkTextZoned":` + jsonQuoteKasm(wm.Zoned) + `,"watermarkOffsetMinutes":` + strconv.Itoa(wm.OffsetMinutes)
	}
	body := `{"url":` + jsonQuoteKasm(target) +
		`,"copyOut":` + strconv.FormatBool(copyOut) +
		`,"pasteIn":` + strconv.FormatBool(pasteIn) +
		`,"w":` + strconv.Itoa(w) +
		`,"h":` + strconv.Itoa(h) +
		`,"watermarkText":` + jsonQuoteKasm(wm.Text) + zoned +
		`,"insecure":` + strconv.FormatBool(insecure) +
		`,"keys":` + strconv.FormatBool(keys) +
		`,"proxy":` + jsonQuoteKasm(proxy) +
		`,"proxyToken":` + jsonQuoteKasm(proxyToken) + `}`
	req := "POST /session HTTP/1.0\r\n" +
		"Host: " + host + "\r\n" + auth +
		"Content-Type: application/json\r\n" +
		"Content-Length: " + strconv.Itoa(len(body)) + "\r\n" +
		"Connection: close\r\n\r\n" + body
	if _, err = io.WriteString(rw, req); err != nil {
		return "", 0, 0, "", err
	}
	resp, rerr := http.ReadResponse(bufio.NewReader(rw), nil)
	if rerr != nil {
		return "", 0, 0, "", rerr
	}
	defer resp.Body.Close()
	status = resp.StatusCode
	if status/100 != 2 {
		return "", 0, status, "", nil
	}
	var out struct {
		ID      string `json:"id"`
		Port    int    `json:"port"`
		VNCAuth string `json:"vncAuth"`
	}
	if derr := json.NewDecoder(resp.Body).Decode(&out); derr != nil {
		return "", 0, status, "", derr
	}
	return out.ID, out.Port, status, out.VNCAuth, nil
}

// pullKasmKeys reads the typed-input events the broker gathered for a session.
// Anything malformed yields nothing: the timeline is an extra, never a reason
// to fail the teardown.
func pullKasmKeys(rw io.ReadWriter, host, auth, id string) []keyEvent {
	if _, err := io.WriteString(rw, "GET /session/"+id+"/keys HTTP/1.0\r\nHost: "+host+"\r\n"+auth+"Connection: close\r\n\r\n"); err != nil {
		return nil
	}
	resp, err := http.ReadResponse(bufio.NewReader(rw), nil)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var events []keyEvent
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&events); err != nil {
		return nil
	}
	out := events[:0]
	for _, e := range events {
		if e.AtMs < 0 || len(e.Text) > 4096 {
			continue
		}
		e.Kind = "text"
		if e.Masked {
			e.Text = "••••"
		}
		out = append(out, e)
	}
	return out
}

// buildKasmCloseRequest formats the broker POST /session/<id>/close call.
func buildKasmCloseRequest(host, auth, id string) string {
	return "POST /session/" + id + "/close HTTP/1.0\r\nHost: " + host + "\r\n" + auth +
		"Content-Length: 0\r\nConnection: close\r\n\r\n"
}

// kasmSessionAddr keeps the host of kasmAddr (host[:port]) and swaps in the
// per-session port, so the reverse-proxy dials the right per-session backend.
func kasmSessionAddr(kasmAddr string, port int) string {
	host := kasmAddr
	if i := strings.LastIndex(kasmAddr, ":"); i >= 0 {
		host = kasmAddr[:i]
	}
	return host + ":" + strconv.Itoa(port)
}

// jsonQuoteKasm JSON-quotes a string (safe against embedded quotes/backslashes).
func jsonQuoteKasm(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// clipboardToKasm maps the site clipboardMode (allow|no_copy|no_paste|none) to the
// KasmVNC DLP booleans: copyOut = server_to_client (isolated -> vendor), pasteIn =
// client_to_server (vendor -> isolated). Unknown/empty defaults to allow (no B1
// regression); the restrictive values are the ones that must be explicit.
func clipboardToKasm(mode string) (copyOut, pasteIn bool) {
	switch mode {
	case "no_copy":
		return false, true
	case "no_paste":
		return true, false
	case "none":
		return false, false
	default: // "allow" and any unknown value
		return true, true
	}
}

// kasmDesc is the ISOLATED-hi-fi connection descriptor from the control plane.
type kasmDesc struct {
	Transport       string           `json:"transport"`
	NavigateUrl     string           `json:"navigateUrl"`
	KasmAddr        string           `json:"kasmAddr"`
	KasmControlAddr string           `json:"kasmControlAddr"`
	ConnectorID     string           `json:"connectorId"`
	Connectors      []routeCandidate `json:"connectors"`
	TenantID        string           `json:"tenantId"`
	ClipboardMode   string           `json:"clipboardMode"`
	Record          bool             `json:"record"`
	WatermarkText   string           `json:"watermarkText"`
	// The watermark in the workspace's zone and that zone's offset at session
	// start; empty from a manager that predates it, or a workspace with no zone.
	WatermarkTextZoned     string `json:"watermarkTextZoned"`
	WatermarkOffsetMinutes int    `json:"watermarkOffsetMinutes"`
	FileTransferMode       string `json:"fileTransferMode"`
	InsecureSkipVerify     bool   `json:"insecureSkipVerify"`
	// Typed input in the isolated browser (the broker loads its keys extension);
	// only ever acted on while Record is true.
	KeystrokeLogging bool `json:"keystrokeLogging"`
	// The session's network rule; nil from a manager that predates it.
	Egress *kasmEgress `json:"egress"`
}

// serveKasmTunnel reverse-proxies the vendor's HTTP/WebSocket request to a KasmVNC
// backend (web client + RFB-over-WS) THROUGH the connector. The web client
// (HTML/assets) is static and served by an always-on hub; each WebSocket upgrade
// opens a fresh per-session browser via the in-container broker and is proxied to
// that session's port, closed when the WebSocket ends. The credential/target never
// leaves the customer network — the data-plane only relays.
func serveKasmTunnel(ctrl *ControlClient, reg *Registry, hub *SessionHub, audit *AuditQueue, w http.ResponseWriter, r *http.Request) {
	sessionToken, userID, _, err := resolveSessionCookie(ctrl, r)
	if err != nil || userID == "" {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	siteID := r.URL.Query().Get("site")
	if siteID == "" {
		if c, e := r.Cookie("ca_kasm_site"); e == nil {
			siteID = c.Value
		}
	}
	// The phone's page says that it is there. Answered before any cookie is set:
	// another tab's frame goes by those.
	if r.URL.Path == "/kasm-tunnel/here" {
		if r.Method != http.MethodPost {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		keep := parseKasmKeep(r.URL.Query().Get("keep"))
		k := keptBrowsers.get(keptKasmKey(kasmCaller{userID: userID, siteID: siteID, keep: keep}))
		if keep == "" || k == nil {
			http.Error(w, "no such session", http.StatusNotFound)
			return
		}
		k.here()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	d, ok := kasmDescriptor(ctrl, userID, siteID)
	if !ok {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	// Pin the site for the follow-up asset/WS requests (the iframe loads /kasm-tunnel/
	// without ?site on its sub-requests).
	if r.URL.Query().Get("site") != "" {
		http.SetCookie(w, &http.Cookie{Name: "ca_kasm_site", Value: siteID, Path: "/kasm-tunnel", HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode})
	}
	// Client-reported screen size for a full-screen desktop: query on the HTML load,
	// cookie for the query-less websockify upgrade (same pattern as ca_kasm_site).
	kasmW := parseKasmDim(r.URL.Query().Get("w"))
	kasmH := parseKasmDim(r.URL.Query().Get("h"))
	if kasmW == 0 || kasmH == 0 {
		if c, e := r.Cookie("ca_kasm_size"); e == nil {
			if cw, ch, ok := splitKasmSize(c.Value); ok {
				if kasmW == 0 {
					kasmW = cw
				}
				if kasmH == 0 {
					kasmH = ch
				}
			}
		}
	}
	if r.URL.Query().Get("w") != "" && r.URL.Query().Get("h") != "" {
		http.SetCookie(w, &http.Cookie{Name: "ca_kasm_size", Value: strconv.Itoa(kasmW) + "x" + strconv.Itoa(kasmH), Path: "/kasm-tunnel", HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode})
	}
	// A phone's page names the session it can come back to (kasmkeep.go), the same way.
	const keepCookie = "ca_kasm_keep"
	keep := parseKasmKeep(r.URL.Query().Get("keep"))
	if c, e := r.Cookie(keepCookie); keep != "" {
		http.SetCookie(w, &http.Cookie{Name: keepCookie, Value: keep, Path: "/kasm-tunnel", HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode})
	} else if e == nil && r.URL.Query().Get("site") != "" {
		http.SetCookie(w, &http.Cookie{Name: keepCookie, Path: "/kasm-tunnel", MaxAge: -1, HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode})
	} else if e == nil {
		keep = parseKasmKeep(c.Value)
	}
	by := kasmCaller{token: sessionToken, userID: userID, siteID: siteID, w: kasmW, h: kasmH, keep: keep}
	if r.URL.Path == "/kasm-tunnel/leave" {
		if r.Method != http.MethodPost {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		if k := keptBrowsers.get(keptKasmKey(by)); keep != "" && k != nil {
			k.end()
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	relayKasmSession(ctrl, reg, hub, audit, by, d, kasmMount{prefix: "/kasm-tunnel", framedBy: "'self'"}, w, r)
}

// kasmDescriptor asks the manager for the isolated session a user may open on a
// resource; false when they may not.
func kasmDescriptor(ctrl *ControlClient, userID, siteID string) (kasmDesc, bool) {
	var d kasmDesc
	err := ctrl.post("/api/internal/gateway/descriptor", map[string]string{"userId": userID, "siteId": siteID}, &d)
	if err == nil {
		siteTenants.note(siteID, d.TenantID)
	}
	return d, err == nil && d.Transport == "kasm"
}

// relayKasmSession relays one request of a user's page: KasmVNC's files, or the
// WebSocket that is the session.
func relayKasmSession(ctrl *ControlClient, reg *Registry, hub *SessionHub, audit *AuditQueue, by kasmCaller, d kasmDesc, at kasmMount, w http.ResponseWriter, r *http.Request) {
	userID, siteID := by.userID, by.siteID
	// Captured relay conn for the (WS) isolated session, so the terminate closer can
	// close it. Populated on the reverse proxy's first dial (below); read under the
	// mutex by the closer running on another goroutine.
	var connMu sync.Mutex
	var backendConn net.Conn
	// A connector group: a new browser goes to the least loaded member; the
	// web client's static files come from the user's usual one.
	cands := candidatesOr(d.Connectors, d.ConnectorID)
	if isWebSocketUpgrade(r) {
		if c, ok := pickLeastLoaded(reg, hub, cands); ok {
			d.ConnectorID = c.ID
		}
	} else if c, ok := pickSticky(reg, cands, userID+"\x00"+siteID); ok {
		d.ConnectorID = c.ID
	}
	sess := reg.Get(d.ConnectorID)
	if sess == nil {
		http.Error(w, "connector offline", http.StatusBadGateway)
		return
	}

	// Non-WebSocket requests (the KasmVNC web client HTML + assets) are static and
	// identical for every session, so they go to the always-on hub. Only the live
	// RFB-over-WebSocket needs a per-session Xvnc.
	backendAddr := d.KasmAddr
	var kept *keptKasm  // a phone's session, which waits for it (kasmkeep.go)
	opened := func() {} // its browser can be found by the next request
	var vncAuth string  // this session's VNC websocket password (kasm-browser/control.py)
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		// A WebSocket upgrade IS the session boundary. Open a fresh per-session
		// browser via the broker and proxy this WS to its port; close it when the
		// WS ends. Concurrency is capped by the broker (503 capacity).
		// The vendor IP allowlist, as for web apps; the descriptor checked the grant.
		clientIP := trustedClientIP(r)
		if by.keep != "" {
			done, ok := keptBrowsers.begin(r.Context(), keptKasmKey(by))
			if !ok {
				return
			}
			opened = done
			defer opened()
		}
		if allow, why, err := ctrl.CheckAccess(userID, siteID, clientIP); err != nil || !allow {
			log.Printf("kasm-tunnel site=%s user=%s: access refused (%s) err=%v", siteID, userID, why, err)
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if by.keep != "" {
			if keptBrowsers.refused(keptKasmKey(by)) {
				http.Error(w, "session ended", http.StatusGone)
				return
			}
			if k := keptBrowsers.get(keptKasmKey(by)); k != nil && k.back(by.token, clientIP) {
				opened()
				if k.show(at, w, r) {
					return // the request that opened it closes it
				}
			}
		}
		var id string
		var port, status int
		// The session's network rule goes to the connector first; its browser
		// then reaches the network only through the connector's egress proxy.
		var egressTok, egressProxy string
		if d.Egress != nil {
			if er, e := egressCall(sess, tunnel.EgressRequest{Op: "register", Mode: d.Egress.Mode, Hosts: d.Egress.Hosts, ReportOnly: d.Egress.ReportOnly}); e == nil && er.Token != "" {
				egressTok, egressProxy = er.Token, er.Proxy
				defer func() {
					if rel, e := egressCall(sess, tunnel.EgressRequest{Op: "release", Token: egressTok}); e == nil {
						for _, ev := range egressAudit(rel.Events, userID, siteID, r) {
							audit.Enqueue(ev)
						}
					}
				}()
			} else if d.Egress.Mode != "open" && !d.Egress.ReportOnly {
				log.Printf("kasm-tunnel site=%s: refused, the connector did not take the resource's network rule: %v", siteID, e)
				audit.Enqueue(auditEvent("DENY", "isolated_network_rule_unavailable", userID, siteID, d.NavigateUrl, r, http.StatusBadGateway, 0))
				http.Error(w, "isolated browser unavailable", http.StatusBadGateway)
				return
			} else {
				log.Printf("kasm-tunnel site=%s: no egress proxy on this connector (%v)", siteID, e)
			}
		}
		co, pi := clipboardToKasm(d.ClipboardMode)
		if st, e := dialGuacd(sess, d.KasmControlAddr); e == nil {
			cw := clampKasmDim(by.w, 360, 2560, 1280)
			ch := clampKasmDim(by.h, 480, 1600, 800)
			id, port, status, vncAuth, e = openKasmSession(st, d.KasmControlAddr, kasmAuth(sess), d.NavigateUrl, co, pi, cw, ch, kasmWatermark{Text: d.WatermarkText, Zoned: d.WatermarkTextZoned, OffsetMinutes: d.WatermarkOffsetMinutes}, d.InsecureSkipVerify, d.Record && d.KeystrokeLogging, egressProxy, egressTok)
			st.Close()
			if e != nil {
				http.Error(w, "isolated browser unavailable", http.StatusBadGateway)
				return
			}
		} else {
			http.Error(w, "isolated browser unavailable", http.StatusBadGateway)
			return
		}
		if status == 503 {
			http.Error(w, "isolated browser at capacity", http.StatusServiceUnavailable)
			return
		}
		if status/100 != 2 || port == 0 {
			http.Error(w, "isolated browser unavailable", http.StatusBadGateway)
			return
		}
		backendAddr = kasmSessionAddr(d.KasmAddr, port)
		log.Printf("kasm-tunnel site=%s: hi-fi session %s started on port %d", siteID, id, port)
		var recCleanup func()
		if d.Record {
			// Live-stream the session video to the manager (the video analog of
			// transport A's recWriter): read the broker's ffmpeg WebM output through
			// the connector and forward it in chunks. Closing recConn (on WS end)
			// stops ffmpeg and flushes the tail. The session waits for the first bytes:
			// they are what says that there is a recording.
			recConn, e := dialGuacd(sess, d.KasmControlAddr)
			var video io.Reader
			if e == nil {
				if video, e = startKasmRecording(recConn, "GET /session/"+id+"/rec HTTP/1.0\r\nHost: "+d.KasmControlAddr+"\r\n"+kasmAuth(sess)+"Connection: close\r\n\r\n"); e != nil {
					recConn.Close()
				}
			}
			if e == nil {
				// Chunks go to the connector already carrying this session, so the
				// video never leaves the customer's network.
				recSend := func(req tunnel.RecWriteRequest) (int, error) { return writeRecChunk(sess, req) }
				kidx := &recIndexReporter{send: ctrl.SendRecording, userID: userID, siteID: siteID, host: d.NavigateUrl, format: "video", connectorID: d.ConnectorID}
				rw := newKasmRecWriter(recSend, kidx, d.TenantID,
					newRecordingKey(siteID, userID), siteID, userID, d.NavigateUrl, recordingMaxBytes())
				var recEnding atomic.Bool
				recDone := make(chan struct{})
				go func() {
					defer close(recDone)
					defer recConn.Close()
					buf := make([]byte, 65536)
					for {
						n, er := video.Read(buf)
						if n > 0 {
							rw.Write(buf[:n])
						}
						if er != nil {
							break
						}
					}
					rw.Close()
					if !recEnding.Load() {
						log.Printf("kasm-tunnel site=%s: the recording %s stopped while the session goes on", siteID, rw.key)
						audit.Enqueue(auditEvent("ALLOW", "isolated_recording_stopped", userID, siteID, d.NavigateUrl, r, http.StatusOK, 0))
					}
				}()
				recCleanup = func() {
					recEnding.Store(true)
					// Stop the live relay -> broker SIGINTs ffmpeg -> /rec/<id>.webm is
					// finalized; wait for the interim chunks to fully drain, then pull
					// the seekable file and replace them.
					recConn.Close()
					<-recDone
					if fc, fe := dialGuacd(sess, d.KasmControlAddr); fe == nil {
						_, _ = io.WriteString(fc, "GET /session/"+id+"/recording HTTP/1.0\r\nHost: "+d.KasmControlAddr+"\r\n"+kasmAuth(sess)+"Connection: close\r\n\r\n")
						if fresp, fre := http.ReadResponse(bufio.NewReader(fc), nil); fre == nil && fresp.StatusCode == 200 {
							seq := 0
							fbuf := make([]byte, 262144)
							for {
								n, er := fresp.Body.Read(fbuf)
								if n > 0 {
									sendFinalizedVideo(recSend, d.TenantID, rw.key, seq, fbuf[:n])
									seq++
								}
								if er != nil {
									break
								}
							}
							fresp.Body.Close()
							// The interim chunks were smaller (64 KiB live relay) and
							// numbered from 0 too; the finalized file overwrote the
							// first `seq` of them. Any beyond that are stale bytes of
							// the live relay that would follow the finished file on
							// replay, so they are blanked (an empty chunk adds nothing
							// to the concatenation, on old connectors as on new).
							blankStaleVideoChunks(recSend, d.TenantID, rw.key, seq, rw.seq)
						}
						fc.Close()
					}
					// Typed input, gathered in the isolated browser by the broker's
					// keys extension (already masked for credential fields and timed
					// from the start of this capture), lands next to the video as the
					// same "keys" stream the gateway writes.
					if d.KeystrokeLogging {
						if kc, ke := dialGuacd(sess, d.KasmControlAddr); ke == nil {
							if events := pullKasmKeys(kc, d.KasmControlAddr, kasmAuth(sess), id); len(events) > 0 {
								newKeyWriter(recSend, d.TenantID, rw.key).post(events)
							}
							kc.Close()
						}
					}
					// Video finalized and keystrokes written: the recording is complete.
					notifyRecDone(sess, d.TenantID, rw.key)
				}
				log.Printf("kasm-tunnel site=%s: recording enabled key=%s", siteID, rw.key)
			} else {
				// A session that must be recorded does not run unrecorded.
				log.Printf("kasm-tunnel site=%s: refused, the recording could not start: %v", siteID, e)
				if st, ce := dialGuacd(sess, d.KasmControlAddr); ce == nil {
					_, _ = st.Write([]byte(buildKasmCloseRequest(d.KasmControlAddr, kasmAuth(sess), id)))
					_ = st.Close()
				}
				audit.Enqueue(auditEvent("DENY", "isolated_recording_unavailable", userID, siteID, d.NavigateUrl, r, http.StatusBadGateway, 0))
				http.Error(w, "isolated browser unavailable", http.StatusBadGateway)
				return
			}
		}
		defer func() {
			// Finalize the seekable recording (drain live relay + pull file) BEFORE
			// tearing the session down, so the file still exists on the broker.
			if recCleanup != nil {
				recCleanup()
			}
			if st, e := dialGuacd(sess, d.KasmControlAddr); e == nil {
				_, _ = st.Write([]byte(buildKasmCloseRequest(d.KasmControlAddr, kasmAuth(sess), id)))
				_ = st.Close()
			}
			log.Printf("kasm-tunnel site=%s: hi-fi session %s closed", siteID, id)
		}()

		// Make this isolated session visible + terminable in the console. The closer
		// closes the captured relay conn, which ends proxy.ServeHTTP below and unwinds
		// the deferred broker close above (killing Xvnc/Chromium) — terminate reuses
		// the normal teardown path.
		sessionID := newSessionID()
		kls := hub.RegisterIsolated(sessionID, siteID, userID, d.NavigateUrl, time.Now(), d.ConnectorID, d.KasmAddr, port, id, d.KasmControlAddr, d.FileTransferMode, vncAuth)
		kls.SetAuth(by.token, clientIP)
		// Typed input reaches the recording only when the session ends (the broker
		// keeps it), so the live feed of an isolated session has no keystrokes.
		kls.SetCapture(d.Record, false)
		hub.clearEnded(userID, siteID)
		if by.keep != "" {
			kept = &keptKasm{
				turns:       1, // this request
				backendAddr: backendAddr, vncAuth: vncAuth, usual: backendAddr == d.KasmAddr, left: time.Now(), auth: kls.SetAuth, away: &kls.away,
				dial: func() (net.Conn, error) { return dialGuacd(sess, backendAddr) },
			}
		}
		hub.SetCloser(sessionID, func() {
			if kept != nil {
				keptBrowsers.refuse(keptKasmKey(by))
				kept.end()
				return
			}
			connMu.Lock()
			c := backendConn
			connMu.Unlock()
			if c != nil {
				_ = c.Close()
			}
		})
		defer hub.Remove(sessionID)

		kStart := time.Now()
		audit.Enqueue(auditEvent("ALLOW", "session_open", userID, siteID, d.NavigateUrl, r, http.StatusSwitchingProtocols, 0))
		defer func() {
			audit.Enqueue(auditEvent("ALLOW", "session_close "+compactDur(time.Since(kStart)), userID, siteID, d.NavigateUrl, r, http.StatusSwitchingProtocols, 0))
		}()
	}

	if kept != nil {
		defer keptBrowsers.put(keptKasmKey(by), kept)()
		opened()
		over := make(chan struct{})
		go func() { defer close(over); kept.wait() }()
		kept.showTurn(1, at, w, r)
		log.Printf("kasm-tunnel site=%s user=%s: user away, waiting for them", siteID, userID)
		<-over
		return
	}
	proxy := newKasmProxy(backendAddr, at.framedBy, func() (net.Conn, error) {
		c, e := dialGuacd(sess, backendAddr) // relay to KasmVNC through the connector
		if e == nil {
			connMu.Lock()
			backendConn = c
			connMu.Unlock()
		}
		return c, e
	})
	r.URL.Path = at.path(r)
	setKasmVNCAuth(r, backendAddr != d.KasmAddr, vncAuth)
	proxy.ServeHTTP(w, r)
}

// kasmRecordingStart is how long the capture may take to send its first bytes;
// it takes a third of a second on a quiet machine.
var kasmRecordingStart = 15 * time.Second

// startKasmRecording asks the browser host for a session's video and returns it
// from the first byte. An answer of 200 is not enough: the host gives it before
// it knows whether the capture runs, and a capture that failed is an empty body.
func startKasmRecording(conn net.Conn, request string) (io.Reader, error) {
	_ = conn.SetDeadline(time.Now().Add(kasmRecordingStart))
	if _, err := io.WriteString(conn, request); err != nil {
		return nil, err
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("the browser host answered %d", resp.StatusCode)
	}
	first := make([]byte, 4096)
	n, err := resp.Body.Read(first)
	if n == 0 {
		return nil, fmt.Errorf("no video came: %w", err)
	}
	_ = conn.SetDeadline(time.Time{})
	return io.MultiReader(bytes.NewReader(first[:n]), resp.Body), nil
}

// setKasmVNCAuth prepares a request for KasmVNC. Whatever Authorization and
// cookies the browser sent are dropped: they are the console's; a request for a session's own display (its RFB
// websocket) carries that session's password, which only the broker and this
// data-plane know -- neither the vendor nor a page in another isolated session
// can attach to it. The hub's static web client needs none.
func setKasmVNCAuth(r *http.Request, toSession bool, vncAuth string) {
	r.Header.Del("Authorization")
	r.Header.Del("Cookie")
	if toSession && vncAuth != "" {
		r.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(vncAuth)))
	}
}
