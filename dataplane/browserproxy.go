package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"html/template"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/kurtserdar/captivo-access/tunnel"
)

// sessionCookieName is the browser cookie set by the control plane's login
// flow (src/lib/auth/cookies.ts) after an authenticated user is redirected
// back from /login.
const sessionCookieName = "ca_session"

// The header an agent sends its API token in to use a web application through the proxy.
const agentTokenHeader = "X-Captivo-Agent-Token"

// reservedAuthCookies are the proxy's own identity cookies (set by the
// control plane: src/lib/auth/session.ts, challenge.ts, recover-token.ts).
// Because the session cookie is shared across *.access.<domain> subdomains
// (COOKIE_DOMAIN), an upstream app must never be allowed to set or overwrite
// one of these via its own Set-Cookie response headers — otherwise a
// compromised/malicious internal app could fixate or hijack the identity
// cookie proxy-wide. copyRespHeaders drops any Set-Cookie whose name matches
// one of these (case-insensitively).
var reservedAuthCookies = map[string]bool{
	"ca_session":   true,
	"ca_challenge": true,
	"ca_recover":   true,
}

// hopByHopHeaders are stripped in both directions across the proxy boundary,
// per RFC 7230 §6.1 — they describe the state of a single hop's connection
// and must never be blindly forwarded across it.
var hopByHopHeaders = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
}

// denyReasonText maps a DecisionReason (control-plane's evaluateAccess) to a
// short, human-readable message shown on the 403 deny page.
var denyReasonText = map[string]string{
	"no_grant":           "You don't have access to this application.",
	"expired":            "Your access has expired.",
	"not_yet":            "Your access hasn't started yet.",
	"revoked":            "Your access was revoked.",
	"pending_approval":   "Your access is awaiting approval.",
	"user_disabled":      "Your account is disabled.",
	"workspace_inactive": "This workspace is not active.",
	"off_schedule":       "Your access isn't available at this time.",
	"denied":             "Your access request was declined.",
	"ip_not_allowed":     "Access from your network isn't allowed.",
}

// errPageTmpl renders the browser-facing proxy error page: a neutral,
// self-contained "Captivo Access" card, light unless the person chose dark
// (pageDark), no external assets or JS. Dynamic fields are auto-HTML-escaped
// by html/template.
var errPageTmpl = template.Must(template.New("errpage").Parse(`<!doctype html>
<html lang="en"{{if .Dark}} data-theme="dark"{{end}}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{.Title}} · Captivo Access</title>
<style>
:root { --bg:#f6f7f9; --card:#fff; --fg:#1a1d21; --muted:#6b7280; --border:#e5e7eb; }
:root[data-theme="dark"] { --bg:#0f1115; --card:#171a1f; --fg:#e6e8eb; --muted:#9aa1ab; --border:#262a30; }
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;padding:1.5rem}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;max-width:30rem;width:100%;padding:2.25rem 2rem;box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px rgba(0,0,0,.06)}
.brand{font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);font-weight:600;margin:0 0 1.25rem}
.status{font-size:.8rem;color:var(--muted);font-weight:600;margin:0 0 .35rem}
h1{font-size:1.4rem;line-height:1.25;margin:0 0 .6rem;font-weight:650}
.detail{margin:0 0 1rem}
.hint{margin:0;color:var(--muted);font-size:.92rem}
</style>
</head>
<body>
<main class="card">
<p class="brand">Captivo Access</p>
<p class="status">{{.Status}}</p>
<h1>{{.Title}}</h1>
<p class="detail">{{.Detail}}</p>
<p class="hint">{{.Hint}}</p>
</main>
</body>
</html>
`))

type errPageData struct {
	Dark   bool
	Status int
	Title  string
	Detail string
	Hint   string
}

// errorPage writes a styled HTML error page. Used for all browser-facing proxy
// failures so a vendor never sees a bare plain-text error. Title, Detail, and
// Hint all go through html/template's default contextual auto-escaping (each
// is rendered into a text/RCDATA position: <title>, <h1>, <p>). The escaper
// rewrites &, <, >, and apostrophes as needed (an apostrophe becomes an HTML
// entity that browsers render back as a literal apostrophe) -- expected and
// safe, not a bug.
func errorPage(w http.ResponseWriter, r *http.Request, status int, title, detail, hint string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_ = errPageTmpl.Execute(w, errPageData{Dark: pageDark(r), Status: status, Title: title, Detail: detail, Hint: hint})
}

// themeCookieName is the Captivo family's theme choice, set by the console,
// Portal and Captivo ID (on .captivo.io where the host is under it).
const themeCookieName = "captivo-theme"

// pageDark reports whether the person chose the dark theme. Without a choice
// these pages are light, like the console; the OS preference is not a choice.
func pageDark(r *http.Request) bool {
	if r == nil {
		return false
	}
	c, err := r.Cookie(themeCookieName)
	return err == nil && c.Value == "dark"
}

// gatewayUserHeader carries the authenticated vendor's identity to a gateway
// Site's Guacamole (header-auth). It is TRUSTED by Guacamole, so it is stripped
// from all client input and set only from the server-resolved session, only for
// gateway Sites (see setGatewayIdentity). Guacamole must never be reachable
// except through this proxy.
const gatewayUserHeader = "X-Captivo-User"

// setGatewayIdentity injects the vendor's email as the trusted gateway header,
// only for gateway Sites with a resolved email.
func setGatewayIdentity(h map[string][]string, gateway bool, email string) {
	if gateway && email != "" {
		h[gatewayUserHeader] = []string{email}
	}
}

// --- Recording consent gate (opt-in) ---

const consentCookieName = "ca_rec_consent"
const consentPath = "/__captivo/consent"

// setConsentCookie marks that the vendor acknowledged recording. Session-scoped
// (no expiry -> cleared on browser close -> fresh consent each session) and
// host-only (-> per recorded Site).
func setConsentCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     consentCookieName,
		Value:    "1",
		Path:     "/",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

// consentReturnTo returns a safe same-site path to resume after consent: the
// ?returnTo query if it is a site-relative path, else "/". Guards open redirects.
func consentReturnTo(r *http.Request) string {
	rt := r.URL.Query().Get("returnTo")
	if !strings.HasPrefix(rt, "/") || strings.HasPrefix(rt, "//") {
		return "/"
	}
	// Browsers read a backslash in the path as a slash ("/\\host" leaves the
	// site); url.Parse refuses the control characters they drop.
	path, _, _ := strings.Cut(rt, "?")
	if u, err := url.Parse(rt); err != nil || u.Scheme != "" || u.Host != "" || strings.Contains(path, "\\") {
		return "/"
	}
	return rt
}

type consentData struct {
	Dark         bool
	ContinueHref template.URL
	BackHref     template.URL
}

// consentTmpl is the self-contained recording-consent interstitial (inline CSS,
// light unless the person chose dark, no JS). The hrefs are server-built and marked template.URL; there
// is no free dynamic text.
var consentTmpl = template.Must(template.New("consent").Parse(`<!doctype html>
<html lang="en"{{if .Dark}} data-theme="dark"{{end}}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>This session is recorded · Captivo Access</title>
<style>
:root { --bg:#f6f7f9; --card:#fff; --fg:#1a1d21; --muted:#6b7280; --border:#e5e7eb; --accent:#3358d4; }
:root[data-theme="dark"]{ --bg:#0f1115; --card:#171a1f; --fg:#e6e8eb; --muted:#9aa1ab; --border:#262a30; --accent:#5b8cff; }
*{box-sizing:border-box} html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;padding:1.5rem}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;max-width:31rem;width:100%;padding:2.25rem 2rem;box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px rgba(0,0,0,.06)}
.brand{font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);font-weight:600;margin:0 0 1.1rem}
.rec{display:inline-flex;align-items:center;gap:.4rem;font-size:.75rem;font-weight:600;color:var(--muted);margin:0 0 .5rem}
.rec .dot{width:8px;height:8px;border-radius:50%;background:#ef4444}
h1{font-size:1.4rem;line-height:1.25;margin:0 0 .6rem;font-weight:650}
.detail{margin:0 0 1.4rem;color:var(--fg)}
.actions{display:flex;flex-wrap:wrap;gap:.6rem}
.btn{display:inline-flex;align-items:center;justify-content:center;padding:.6rem 1rem;border-radius:8px;border:1px solid var(--border);text-decoration:none;color:var(--fg);font-weight:600;font-size:.9rem}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
</style>
</head>
<body>
<main class="card">
<p class="brand">Captivo Access</p>
<p class="rec"><span class="dot"></span> Recording notice</p>
<h1>This session will be recorded</h1>
<p class="detail">Your activity in this application will be recorded for security and compliance for the duration of your session. Continue only if you agree.</p>
<div class="actions">
<a class="btn primary" href="{{.ContinueHref}}">I understand — continue</a>
<a class="btn" href="{{.BackHref}}">Not now</a>
</div>
</main>
</body>
</html>
`))

// consentPage serves the interstitial for the vendor's original request. The
// Continue link carries the original path so consent can resume it.
func (p *BrowserProxy) consentPage(w http.ResponseWriter, r *http.Request, loginOrigin string) {
	console := p.managerURL
	if loginOrigin != "" {
		console = loginOrigin
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = consentTmpl.Execute(w, consentData{
		Dark:         pageDark(r),
		ContinueHref: template.URL(consentPath + "?returnTo=" + url.QueryEscape(r.URL.RequestURI())),
		BackHref:     template.URL(console + "/access"),
	})
}

// proxyControl is the subset of ControlClient that BrowserProxy depends on.
// Tests inject a fake implementation; *ControlClient satisfies it for
// production use.
type proxyControl interface {
	ResolveSession(token string) (userID, email string, err error)
	// ResolveAgent is who an agent token is on this site (agent API tokens, /api/agent/v1), or "" when it may not use it.
	ResolveAgent(token, siteID string) (userID, email string, err error)
	SiteByHost(host string) (siteRoute, error)
	CheckAccess(userID, siteID, clientIP string) (allow bool, reason string, err error)
	RecorderJS() ([]byte, error)
	SendRecording(userID, siteID, host string, body []byte) error
	// ViewAuthz: may this user watch sessions and recordings of this resource.
	ViewAuthz(userID, siteID string) (bool, error)
}

// siteRoute is what the control plane says about the site published at a host.
type siteRoute struct {
	SiteID, ConnectorID, TenantID, Upstream string
	// LoginOrigin is the workspace's own console (Cloud), where a signed-out
	// visitor signs in: its cookie is set on the workspace's domain, which
	// covers this app host. Empty = MANAGER_PUBLIC_URL (self-hosted).
	LoginOrigin        string
	Candidates         []routeCandidate // every connector that may carry it; ConnectorID is the first
	ClipboardMode      string
	FileTransferMode   string // allow | no_upload | no_download | none
	InsecureSkipVerify bool
	// SendPublicHost: the app is sent the public host as its Host header
	// (the resource's "Send the public address" setting), so it knows itself
	// by the address people use. CyberArk PVWA refuses a return address that
	// is not on its own host, and builds its links from it.
	SendPublicHost  bool
	RecordSessions  bool
	Gateway         bool
	ConsentRequired bool
	Watermark       bool
	Keystrokes      bool
	// TimeZone is the workspace's zone (IANA) the watermark clock reads in;
	// empty means UTC (no zone set, or a manager that predates it).
	TimeZone string
}

// BrowserProxy is the browser-facing identity-aware reverse proxy: it
// resolves the caller's session, the target site for the request's Host,
// and the access decision, then streams the request/response through the
// resolved connector's tunnel (see spec §3).
type BrowserProxy struct {
	reg        *Registry
	ctrl       proxyControl
	managerURL string
	audit      *AuditQueue
	web        *WebActivityTracker
	webIdle    time.Duration
	live       *WebLiveHub // live view of web app tabs; nil disables it
	recKeys    recKeyOwners
}

func (p *BrowserProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	host := forwardedHost(r)
	start := time.Now()

	// 1. Session: a person's cookie, or an agent's token in its own header (an
	// agent calls the app's API through here; the app's Authorization header stays its own).
	var userID, email string
	var auth signIn // what a long-lived socket is checked again with (recheck.go)
	var site siteRoute
	var siteErr error
	siteLoaded := false
	loadSite := func() bool {
		if siteLoaded {
			return siteErr == nil
		}
		siteLoaded = true
		site, siteErr = p.ctrl.SiteByHost(host)
		return siteErr == nil
	}
	siteFailed := func() {
		if errors.Is(siteErr, ErrNoSite) {
			errorPage(w, r, http.StatusNotFound, "No application here", "There's no application published at this address.", "Check the link, or contact your administrator.")
		} else {
			errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The application didn't respond.", "Try again shortly.")
		}
	}
	if agentTok := r.Header.Get(agentTokenHeader); agentTok != "" {
		if !loadSite() {
			siteFailed()
			return
		}
		userID, email, _ = p.ctrl.ResolveAgent(agentTok, site.SiteID)
		auth = signIn{Kind: signInAgent, Token: agentTok}
		if userID == "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
			return
		}
	} else {
		var token string
		token, userID, email, _ = resolveSessionCookie(p.ctrl, r)
		auth = signIn{Kind: signInSession, Token: token}
		if userID == "" {
			// To the console of the workspace that owns this app: a sign-in at
			// the platform console sets no cookie this host receives, so the
			// visitor came straight back here. An unknown host or a manager
			// that cannot answer keeps the configured console.
			console := p.managerURL
			if loadSite() && site.LoginOrigin != "" {
				console = site.LoginOrigin
			}
			orig := absoluteURL(r, host)
			http.Redirect(w, r, console+"/login?returnTo="+url.QueryEscape(orig), http.StatusFound)
			return
		}
	}

	// 2. Site by host.
	if !loadSite() {
		siteFailed()
		return
	}
	siteID, connectorID, tenantID, upstream := site.SiteID, site.ConnectorID, site.TenantID, site.Upstream
	clipboardMode, insecureSkipVerify, recordSessions, gateway := site.ClipboardMode, site.InsecureSkipVerify, site.RecordSessions, site.Gateway
	consentRequired, watermark, keystrokes, timeZone := site.ConsentRequired, site.Watermark, site.Keystrokes, site.TimeZone
	allowUpload, allowDownload := fileTransferAllows(site.FileTransferMode)

	// 3. Access decision.
	allow, reason, err := p.ctrl.CheckAccess(userID, siteID, trustedClientIP(r))
	if err != nil {
		errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The application didn't respond.", "Try again shortly.")
		return
	}
	if !allow {
		p.audit.Enqueue(auditEvent("DENY", reason, userID, siteID, host, r, http.StatusForbidden, 0))
		denyPage(w, r, reason)
		return
	}
	// A resource on a connector group: keep this user on one online member.
	if c, ok := pickSticky(p.reg, site.Candidates, userID); ok {
		connectorID = c.ID
	}

	// Recording consent gate (opt-in via RECORDING_CONSENT_REQUIRED): on a
	// recorded Site, the vendor must acknowledge recording once per browser
	// session before any app content is served, and the acknowledgement is
	// audited. recordSessions is already false unless recording is active
	// (RECORDING_ENABLED + the per-Site toggle). Reserved /__captivo/* paths
	// are exempt (recorder infra).
	if recordSessions && consentRequired {
		if r.URL.Path == consentPath {
			setConsentCookie(w)
			p.audit.Enqueue(auditEvent("ALLOW", "recording_consent", userID, siteID, host, r, http.StatusFound, 0))
			http.Redirect(w, r, consentReturnTo(r), http.StatusFound)
			return
		}
		if !strings.HasPrefix(r.URL.Path, "/__captivo/") && readCookie(r, consentCookieName) == "" {
			p.consentPage(w, r, site.LoginOrigin)
			return
		}
	}

	// Reserved recording endpoints the recorder bundle talks to
	// (src/recorder/record-init.ts): never proxied upstream. Handled here,
	// after session/site/access are resolved, so recording is scoped to an
	// authenticated, allowed user on a recording-enabled site.
	if strings.HasPrefix(r.URL.Path, "/__captivo/") {
		p.serveRecording(w, r, userID, siteID, host, connectorID, tenantID, recordSessions, keystrokes)
		return
	}

	// WebSocket upgrades take a dedicated raw-relay path — they must branch
	// here, before sanitizeReqHeaders strips the Upgrade/Connection headers.
	if isWebSocketUpgrade(r) {
		p.serveWebSocket(w, r, connectorID, siteID, userID, host, upstream, insecureSkipVerify, site.SendPublicHost, gateway, email, auth)
		return
	}

	// The resource's internal address may carry a path (an app that lives at
	// https://pam.example/PasswordVault/v10/). The browser opens the app's own
	// host at "/", which on such a server is some other site's root (an IIS
	// default page); start the person at the address the admin entered.
	if to := basePathRedirect(r, upstream); to != "" {
		http.Redirect(w, r, to, http.StatusFound)
		return
	}

	// Uploads: a multipart body with a file in it never reaches the app when
	// uploads are off (held back until a file part shows or the form ends);
	// otherwise its files are noted on the way through for the audit log.
	var reqBody io.Reader = r.Body
	var uploads func() []webFile
	if !allowUpload && oddMultipart(r) {
		p.audit.Enqueue(webTransferEvent(true, false, webFile{name: "(unreadable form data)"}, userID, siteID, host, r))
		errorPage(w, r, http.StatusForbidden, "Upload not allowed", "File uploads are turned off for this application.", "Contact your administrator if you need to send files.")
		return
	}
	if boundary, ok := multipartBoundary(r); ok {
		if !allowUpload {
			fwd, f := screenUpload(r.Body, boundary)
			if f != nil {
				p.audit.Enqueue(webTransferEvent(true, false, *f, userID, siteID, host, r))
				errorPage(w, r, http.StatusForbidden, "Upload not allowed", "File uploads are turned off for this application.", "Contact your administrator if you need to send files.")
				return
			}
			reqBody = fwd
		} else {
			reqBody, uploads = observeUploads(r.Body, boundary)
		}
	}

	// 4. Stream through the connector.
	checked := time.Now()
	sess := p.reg.Get(connectorID)
	if sess == nil || sess.mux == nil {
		errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The connector for this application is offline.", "Try again shortly, or contact your administrator.")
		return
	}
	st, err := sess.mux.Open()
	if err != nil {
		errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The connector for this application is offline.", "Try again shortly, or contact your administrator.")
		return
	}
	defer st.Close() // also unblocks a still-running WriteBody goroutine below

	reqHeaders := sanitizeReqHeaders(r, host)
	// An app told its public address checks Origin and Referer against that
	// address, so they reach it as the browser sent them.
	if !site.SendPublicHost {
		rewriteSameOrigin(reqHeaders, host, upstream)
		internalForwarded(reqHeaders, upstream)
	}
	setGatewayIdentity(reqHeaders, gateway, email)
	watermarkText := ""
	if watermark && !gateway {
		watermarkText = email
	}
	inj := injections{record: recordSessions, keystrokes: keystrokes, clipboardMode: clipboardMode, watermarkText: watermarkText, watermarkZone: timeZone, upload: allowUpload, download: allowDownload, page: pageRequest(r),
		origin: newOriginRewriter(upstream, host)}
	// Ask the app only for a coding the proxy can open again: a page still gets
	// the recorder and the guards, and a body naming the app's internal address
	// can still be rewritten. Everything the proxy leaves alone then crosses the
	// tunnel and reaches the browser compressed. (Recording used to force
	// identity for every response: an 8.6 MB script crossed uncompressed.)
	reqHeaders["Accept-Encoding"] = []string{upstreamAcceptEncoding(r.Header.Get("Accept-Encoding"))}
	inj.clientGzip = acceptsGzip(r.Header.Get("Accept-Encoding"))
	dr := tunnel.DialRequest{
		UpstreamUrl:        upstream,
		Method:             r.Method,
		Path:               r.URL.RequestURI(),
		Header:             reqHeaders,
		InsecureSkipVerify: insecureSkipVerify,
	}
	if site.SendPublicHost {
		dr.Host = host
	}
	reqBytes, err := json.Marshal(dr)
	if err != nil {
		errorPage(w, r, http.StatusInternalServerError, "Something went wrong", "An unexpected error occurred.", "Try again shortly.")
		return
	}
	if err := tunnel.WriteFrame(st, reqBytes); err != nil {
		errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The application didn't respond.", "Try again shortly.")
		return
	}

	// The connector may reply (or error out) before it has read the whole
	// request body — e.g. a handler that redirects or rejects immediately
	// on a large upload. Writing the body to completion before reading the
	// response would deadlock/head-of-line-block on the yamux stream in
	// that case, so the body is streamed in its own goroutine while this
	// goroutine reads the response concurrently. The deferred st.Close()
	// above guarantees this goroutine unblocks (WriteBody returns an error
	// that's safe to ignore) once the handler returns.
	go func() {
		_ = tunnel.WriteBody(st, reqBody)
	}()

	respBytes, err := tunnel.ReadFrame(st)
	if err != nil {
		errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The application didn't respond.", "Try again shortly.")
		return
	}
	answered := time.Now()
	var resp tunnel.DialResponse
	if err := json.Unmarshal(respBytes, &resp); err != nil {
		errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The application didn't respond.", "Try again shortly.")
		return
	}
	if resp.Error != "" {
		errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The application didn't respond.", "Try again shortly.")
		return
	}

	// Only a final status is an answer to this request. 101 above all: a reverse
	// proxy in front would take the connection for a switched one and pass on
	// whatever the browser writes next without looking at it.
	if resp.Status < 200 || resp.Status > 999 {
		log.Printf("browser-proxy: site=%s answered with status %d, not passed on", siteID, resp.Status)
		errorPage(w, r, http.StatusBadGateway, "Application unavailable", "The application didn't respond.", "Try again shortly.")
		return
	}

	// Downloads: an attachment is not sent when downloads are off.
	var download *webFile
	if resp.Status/100 == 2 && r.Method != http.MethodHead {
		download, _ = attachmentFile(resp.Header, r.URL.Path)
	}
	if download != nil && !allowDownload {
		p.audit.Enqueue(webTransferEvent(false, false, *download, userID, siteID, host, r))
		errorPage(w, r, http.StatusForbidden, "Download not allowed", "File downloads are turned off for this application.", "Contact your administrator if you need this file.")
		return
	}

	copyRespHeaders(w.Header(), resp.Header)
	rewriteRespLocations(w.Header(), host, upstream)
	rewriteRespHeaders(w.Header(), inj.origin)
	// Only someone who may watch recordings here is watching one: the browser's
	// word for it is two headers anyone can send.
	replay := replayAsset(r, host, p.managerURL) && p.mayReplay(userID, siteID)
	if replay {
		relaxReplayCORP(w.Header())
	}
	body := tunnel.NewBodyReader(st)
	written := p.writeProxyResponse(w, resp, body, inj)
	accessLog(userID, siteID, host, r.Method, r.URL.Path, resp.Status, written, requestTimes{
		check: checked.Sub(start), app: answered.Sub(checked), body: time.Since(answered),
	})
	if uploads != nil {
		for _, f := range uploads() {
			p.audit.Enqueue(webTransferEvent(true, true, f, userID, siteID, host, r))
		}
	}
	if download != nil {
		download.size = written
		p.audit.Enqueue(webTransferEvent(false, true, *download, userID, siteID, host, r))
	}
	// Emit a single session_open when a new web span starts (so the activity feed
	// shows one "connected" like gateway/isolated), then the per-request ALLOW —
	// which stays in the audit log for compliance but is collapsed out of the feed.
	// The console's recording player loading a page's images and styles is an
	// admin watching a replay, not someone using the app: no web span, no
	// session_open, and the request is logged as a replay.
	if replay {
		p.audit.Enqueue(auditEvent("ALLOW", "replay", userID, siteID, host, r, resp.Status, written))
		return
	}
	if p.web.Touch(userID, siteID, host, p.webIdle) {
		p.audit.Enqueue(auditEvent("ALLOW", "session_open", userID, siteID, host, r, resp.Status, 0))
	}
	p.audit.Enqueue(auditEvent("ALLOW", "", userID, siteID, host, r, resp.Status, written))
}

// replayAssetDests are the Sec-Fetch-Dest values of what a replayed page loads.
// A replay never navigates, runs scripts or calls the app's API, so anything
// else (a document, a fetch, a websocket) is real use whatever its Referer.
var replayAssetDests = map[string]bool{"image": true, "style": true, "font": true, "video": true, "audio": true, "track": true}

func (p *BrowserProxy) mayReplay(userID, siteID string) bool {
	ok, err := p.ctrl.ViewAuthz(userID, siteID)
	return err == nil && ok
}

// replayAsset reports whether r is the console's recording player fetching a
// subresource of a recorded page. The player rebuilds the page inside the
// console, so the browser names the console as the Referer: the manager's own
// host, or a tenant console, which sits one label above its apps
// (captivo.acme.cloud.captivo.io → acme.cloud.captivo.io).
func replayAsset(r *http.Request, host, managerURL string) bool {
	if r.Method != http.MethodGet || !replayAssetDests[r.Header.Get("Sec-Fetch-Dest")] {
		return false
	}
	ref, err := url.Parse(r.Referer())
	if err != nil {
		return false
	}
	rh := strings.ToLower(ref.Hostname())
	if rh == "" || rh == host {
		return false
	}
	if m, err := url.Parse(managerURL); err == nil && strings.EqualFold(m.Hostname(), rh) {
		return true
	}
	i := strings.IndexByte(host, '.')
	return i > 0 && host[i+1:] == rh
}

// writeProxyResponse writes the upstream response (status, already-copied
// headers, and body) to w, returning the number of body bytes written. When
// the site needs something added to its pages (inj) and the response
// Content-Type starts with text/html, it buffers the body (capped at
// maxInjectableBodyBytes), injects the scripts, strips the response's CSP
// headers (which would otherwise block the injected scripts and the
// recorder's own outbound requests), and recomputes Content-Length. Every
// other response — nothing to inject, non-HTML content types, and oversized
// HTML bodies — is streamed exactly as it arrives, unmodified.
func (p *BrowserProxy) writeProxyResponse(w http.ResponseWriter, resp tunnel.DialResponse, body io.Reader, inj injections) int64 {
	// Several independent reasons to buffer + rewrite an HTML body: session
	// recording (inject the rrweb recorder), clipboard restriction, the
	// watermark and file transfer restriction. Any of them needs the same
	// treatment — buffer, inject before </body>, strip CSP so the injected
	// inline script runs. When none applies, stream the body through untouched.
	//
	// isCompressed: an upstream that ignored the Accept-Encoding: identity
	// sent toward it and returned compressed HTML anyway must not have its
	// bytes mangled by injectRecorder, which only understands raw HTML —
	// stream it through unchanged instead, same as the non-HTML path.
	//
	// Only a page the browser opens gets anything added (inj.page), and only
	// when the body is an HTML document: an app's API answering a fetch with
	// text/html (CyberArk PVWA's "Show password" returns the bare secret) must
	// reach the app byte for byte, or the person copies our script tag as part
	// of the password.
	html := inj.any() && inj.page && isHTMLContentType(resp.Header)
	rewrite := inj.origin != nil && isRewritableText(resp.Header)
	coding := contentCoding(resp.Header)
	if (!html && !rewrite) || (coding != "" && coding != "gzip" && coding != "x-gzip" && coding != "deflate") {
		w.WriteHeader(resp.Status)
		written, _ := io.Copy(w, body)
		return written
	}

	// Read up to maxInjectableBodyBytes+1 bytes: if that many are present,
	// the body exceeds the cap and must be streamed unchanged instead of
	// buffered/rewritten. raw below holds at most that many bytes read so
	// far either way -- for the oversize case it's simply written back out
	// verbatim followed by the rest of the stream, so the response the
	// browser receives is identical to the untouched path.
	raw, _ := io.ReadAll(io.LimitReader(body, maxInjectableBodyBytes+1))
	if int64(len(raw)) > maxInjectableBodyBytes {
		w.WriteHeader(resp.Status)
		n1, _ := w.Write(raw)
		n2, _ := io.Copy(w, body)
		return int64(n1) + n2
	}
	// Whatever cannot be rewritten goes out exactly as it came.
	asIs := func() int64 {
		w.WriteHeader(resp.Status)
		n, _ := w.Write(raw)
		return int64(n)
	}
	buf, ok := decodeBody(coding, raw, maxInjectableBodyBytes)
	if !ok {
		return asIs()
	}

	changed := false
	if rewrite {
		if out, n := inj.origin.rewrite(buf); n > 0 {
			buf, changed = out, true
		}
	}
	if html && looksLikeHTMLDocument(buf) {
		buf = injectPage(buf, inj)
		w.Header().Del("Content-Security-Policy")
		w.Header().Del("Content-Security-Policy-Report-Only")
		changed = true
	}
	if !changed {
		return asIs()
	}
	w.Header().Del("Content-Encoding")
	if inj.clientGzip {
		if z, ok := gzipBody(buf); ok {
			buf = z
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Add("Vary", "Accept-Encoding")
		}
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(buf)))
	w.WriteHeader(resp.Status)
	n, _ := w.Write(buf)
	return int64(n)
}

// injectPage adds what the site needs to an HTML document: the recorder, the
// clipboard guard, the watermark and the file transfer guard.
func injectPage(injected []byte, inj injections) []byte {
	if inj.record && inj.keystrokes {
		injected = injectBeforeBody(injected, []byte(recorderScriptTagKeys))
	} else if inj.record {
		injected = injectRecorder(injected)
	}
	if clipboardRestricted(inj.clipboardMode) {
		injected = injectBeforeBody(injected, []byte(clipboardScript(inj.clipboardMode)))
	}
	if inj.watermarkText != "" {
		injected = injectBeforeBody(injected, []byte(watermarkScript(inj.watermarkText, inj.watermarkZone)))
	}
	if !inj.upload || !inj.download {
		injected = injectBeforeBody(injected, []byte(fileTransferScript(inj.upload, inj.download)))
	}
	return injected
}

// isHTMLContentType reports whether header's Content-Type value(s) start
// with "text/html" (case-insensitively, ignoring leading whitespace — e.g.
// "text/html; charset=utf-8" matches). Header keys are matched
// case-insensitively since they originate from the connector's JSON-encoded
// response, not necessarily Go's canonical form.
func isHTMLContentType(header map[string][]string) bool {
	for k, vs := range header {
		if !strings.EqualFold(k, "Content-Type") {
			continue
		}
		for _, v := range vs {
			if strings.HasPrefix(strings.ToLower(strings.TrimSpace(v)), "text/html") {
				return true
			}
		}
	}
	return false
}

// recorderScriptTag is injected into recorded-Site HTML responses. It loads
// the recorder bundle from the reserved /__captivo/rec.js endpoint (served
// by serveRecording, never proxied upstream) with `defer` so it never blocks
// page rendering.
const recorderScriptTag = `<script src="/__captivo/rec.js" defer></script>`

// injections is what an HTML page of a site gets added to it.
type injections struct {
	record, keystrokes bool
	clipboardMode      string
	watermarkText      string
	watermarkZone      string // IANA zone of the watermark clock; "" = UTC
	upload, download   bool   // file transfer allowed; either false injects fileTransferScript
	page               bool   // the browser is opening a page or frame (pageRequest)
	// origin rewrites the app's internal address in text bodies; nil for none.
	origin *originRewriter
	// clientGzip: the browser takes gzip, so a body the proxy changed goes back compressed.
	clientGzip bool
}

// pageRequest reports whether r is the browser loading a page or a frame, the
// only responses anything is injected into. Browsers name what a request is for
// in Sec-Fetch-Dest; a fetch or XHR is "empty", a script "script". A client
// that sends no Sec-Fetch-Dest (an old browser) is left to the body check
// (looksLikeHTMLDocument).
func pageRequest(r *http.Request) bool {
	switch strings.ToLower(r.Header.Get("Sec-Fetch-Dest")) {
	case "", "document", "iframe", "frame":
		return true
	}
	return false
}

// looksLikeHTMLDocument reports whether body is an HTML document rather than a
// bare value an app labelled text/html: after an optional BOM and whitespace it
// opens with a tag, and somewhere it has a doctype, <html, <head or <body.
func looksLikeHTMLDocument(body []byte) bool {
	b := bytes.TrimPrefix(body, []byte("\xef\xbb\xbf"))
	b = bytes.TrimLeft(b, " \t\r\n")
	if len(b) == 0 || b[0] != '<' {
		return false
	}
	for _, m := range []string{"<!doctype html", "<html", "<head", "<body"} {
		if indexFold(b, []byte(m)) >= 0 {
			return true
		}
	}
	return false
}

func (i injections) any() bool {
	return i.record || clipboardRestricted(i.clipboardMode) || i.watermarkText != "" || !i.upload || !i.download
}

// recorderScriptTagKeys is the same bundle told to log typed input as well
// (record-init.ts reads data-keys from its own script tag). Credential fields
// are masked in the page; the server still refuses keys when the site's
// keystroke logging is off (serveRecording).
const recorderScriptTagKeys = `<script src="/__captivo/rec.js" data-keys="1" defer></script>`

// clipboardRestricted reports whether a site's clipboardMode calls for
// injecting the clipboard guard. "allow" (and any unknown value) means no
// restriction; gateway sites always resolve to "allow" before reaching here.
func clipboardRestricted(mode string) bool {
	return mode == "no_copy" || mode == "no_paste" || mode == "none"
}

// clipboardScript builds an inline <script> that suppresses clipboard copy
// (cut/copy) and/or paste inside the vendor's browser for a restricted site.
// It's a deterrent, not a hard control — a determined vendor can disable
// JavaScript; the hard controls live at the gateway (Guacamole). The
// capture-phase (useCapture=true) listeners on document fire before the
// page's own handlers, so the app can't re-enable the blocked action.
func clipboardScript(mode string) string {
	s := `<script>(function(){function b(e){e.preventDefault();e.stopImmediatePropagation();}`
	if mode == "no_copy" || mode == "none" {
		s += `document.addEventListener('copy',b,true);document.addEventListener('cut',b,true);`
	}
	if mode == "no_paste" || mode == "none" {
		s += `document.addEventListener('paste',b,true);`
	}
	return s + `})();</script>`
}

// watermarkScript builds an inline <script> that overlays a tiled, translucent
// DLP watermark (the vendor's identity + a live clock in the workspace's zone,
// with its offset, "2026-12-03 10:06 GMT+3"; UTC when zone is empty or the
// browser does not know it) on the page — the
// transparent-mode counterpart of KasmVNC's -DLP_WatermarkText. pointer-events:
// none, so it never blocks the app; refreshed every minute so screenshots carry
// the time. Deterrent + attribution, like the clipboard guard (a vendor who
// disables JavaScript loses the overlay, but also the app's own scripts).
// Mid-grey at about a third: black vanished on dark pages (as KasmVNC's white
// did on light ones), grey reads on both. Same look as the remote-desktop
// overlay (src/app/gateway/[siteId]/session/shell/watermark.tsx).
func watermarkScript(text, zone string) string {
	quoted, _ := json.Marshal(text)
	if !validZoneName(zone) {
		zone = ""
	}
	qzone, _ := json.Marshal(zone)
	return `<script>(function(){try{var t=` + string(quoted) + `,z=` + string(qzone) + `;var d=document.createElement('div');d.id='__captivo_wm';d.setAttribute('style','position:fixed;inset:0;z-index:2147483646;pointer-events:none;opacity:.3;');` +
		`function svg(s){return "url(\"data:image/svg+xml;utf8,"+encodeURIComponent('<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'420\' height=\'220\'><text x=\'20\' y=\'120\' transform=\'rotate(-24 210 110)\' font-family=\'system-ui,sans-serif\' font-size=\'18\' font-weight=\'600\' fill=\'#808080\'>'+s.replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</text></svg>')+"\")";}` +
		`function clock(n){if(z){try{var p={};new Intl.DateTimeFormat('en-GB',{timeZone:z,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZoneName:'shortOffset'}).formatToParts(n).forEach(function(x){p[x.type]=x.value;});return p.year+'-'+p.month+'-'+p.day+' '+p.hour+':'+p.minute+' '+p.timeZoneName;}catch(e){}}var hh=('0'+n.getUTCHours()).slice(-2),mm=('0'+n.getUTCMinutes()).slice(-2);return n.toISOString().slice(0,10)+' '+hh+':'+mm+' UTC';}` +
		`function paint(){d.style.backgroundImage=svg(t+'  \u00b7  '+clock(new Date()));}` +
		`paint();setInterval(paint,60000);var m=function(){if(document.body)document.body.appendChild(d);};if(document.body)m();else addEventListener('DOMContentLoaded',m);}catch(e){}})();</script>`
}

// maxInjectableBodyBytes caps how large a recorded-Site HTML response body
// may be for injectRecorder to run against a fully-buffered copy. Above
// this, the response is streamed unchanged (no injection) rather than
// buffering an unbounded body in memory.
const maxInjectableBodyBytes = 8 << 20 // 8 MiB

// injectRecorder inserts recorderScriptTag into an HTML document: before the
// first case-insensitive `</head>` if present, else before the first
// case-insensitive `</body>` if present, else prepended to the whole body.
// The tag is inserted exactly once. Pure function — no I/O.
//
// The search is done directly over the original bytes with an ASCII-only
// case fold (via indexFold/bytes.EqualFold), never through
// strings.ToLower(string(body)): ToLower can change a multi-byte UTF-8
// rune's byte length (e.g. Turkish İ, U+0130, is 2 bytes but lowercases to
// i̇, 3 bytes), which would desync any byte offset found in the lowered
// copy from the original body — corrupting the splice or, for
// length-growing runes before the match, panicking with a
// slice-bounds-out-of-range on body[:i]/body[i:]. `</head>` and `</body>`
// are themselves pure ASCII, so matching case-insensitively per byte against
// the untouched original is both correct and simpler.
func injectRecorder(body []byte) []byte {
	return injectBeforeBody(body, []byte(recorderScriptTag))
}

// injectBeforeBody inserts tag into an HTML document at the same anchor as
// injectRecorder (before </head>, else </body>, else prepended), exactly
// once. Shared by the recorder and clipboard-guard injections. Pure — no I/O.
func injectBeforeBody(body, tag []byte) []byte {
	if i := indexFold(body, []byte("</head>")); i >= 0 {
		return insertAt(body, tag, i)
	}
	if i := indexFold(body, []byte("</body>")); i >= 0 {
		return insertAt(body, tag, i)
	}
	out := make([]byte, 0, len(body)+len(tag))
	out = append(out, tag...)
	out = append(out, body...)
	return out
}

// indexFold returns the index of sub's first ASCII-case-insensitive match
// in b, or -1 if none. Byte-for-byte (not rune-aware) by design: sub is
// always a pure-ASCII marker (`</head>`/`</body>`), so this never needs to
// reason about multi-byte runes in b, unlike strings.ToLower on arbitrary
// UTF-8 content.
func indexFold(b, sub []byte) int {
	for i := 0; i+len(sub) <= len(b); i++ {
		if bytes.EqualFold(b[i:i+len(sub)], sub) {
			return i
		}
	}
	return -1
}

// insertAt splices tag into body immediately before byte offset i.
func insertAt(body, tag []byte, i int) []byte {
	out := make([]byte, 0, len(body)+len(tag))
	out = append(out, body[:i]...)
	out = append(out, tag...)
	out = append(out, body[i:]...)
	return out
}

// maxRecordingBatchBytes caps a single POST /__captivo/rec body. The
// recorder flushes the FullSnapshot as its own batch via a plain (uncapped)
// fetch, so a single batch can be large; 8 MiB is a generous backstop
// against a runaway/malicious client. An oversize body is dropped whole
// (below) rather than forwarded truncated, which would poison the chunk
// with corrupt JSON.
const maxRecordingBatchBytes = 8 << 20 // 8 MiB

// serveRecording intercepts the two reserved /__captivo/* paths the
// recorder bundle talks to. It never reaches the upstream app. Recording is
// fail-silent throughout: any error is swallowed rather than surfaced to the
// page (a site not recording-enabled yields 404; an oversized batch is dropped
// with 204), since a recording hiccup must never be visible to the user or
// break the app being proxied.
func (p *BrowserProxy) serveRecording(w http.ResponseWriter, r *http.Request, userID, siteID, host, connectorID, tenantID string, recordSessions, keystrokes bool) {
	if !recordSessions {
		http.NotFound(w, r)
		return
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/__captivo/rec.js":
		js, err := p.ctrl.RecorderJS()
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write(js)
	case r.Method == http.MethodPost && r.URL.Path == "/__captivo/rec":
		body, err := io.ReadAll(io.LimitReader(r.Body, maxRecordingBatchBytes+1))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		if len(body) > maxRecordingBatchBytes {
			// Oversize: drop cleanly rather than forward a truncated,
			// corrupt body. Fail-silent — recording must never surface to
			// the page.
			w.WriteHeader(http.StatusNoContent)
			return
		}
		// Recording bytes go to the connector, not the control plane. The index
		// (that a recording exists, and how big) still goes to the manager.
		if p.recKeys.claim(tenantID, userID, siteID, body) {
			p.sendRrwebToConnector(connectorID, tenantID, userID, siteID, host, body) // best-effort
			p.live.Feed(userID, siteID, host, body)
		}
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodGet && r.URL.Path == "/__captivo/watched":
		// The recorder asks whether an admin is watching this tab live, to show
		// the vendor "being monitored" as the gateway and isolated sessions do.
		// Answered for this tab's key only; viewing itself is gated in /web-view.
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		n := 0
		if key := r.URL.Query().Get("key"); key != "" {
			n = p.live.Viewers(key)
		}
		_, _ = io.WriteString(w, `{"watching":`+strconv.Itoa(n)+`}`)
	case r.Method == http.MethodPost && r.URL.Path == "/__captivo/keys":
		// Typed input, already masked in the page. Accepted only while this
		// site's keystroke logging is on: a page that kept an old tag (or a
		// hand-made request) must not be able to turn logging on.
		if !keystrokes {
			http.NotFound(w, r)
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, maxKeyBatchBytes+1))
		if err != nil || len(body) > maxKeyBatchBytes {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if p.recKeys.claim(tenantID, userID, siteID, body) {
			p.sendKeysToConnector(connectorID, tenantID, body) // best-effort
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

// forwardedHost returns the browser-facing hostname for this request: the
// first hop of X-Forwarded-Host if a front proxy set one, otherwise
// r.Host. The result is always lowercased with any port stripped.
func forwardedHost(r *http.Request) string {
	h := r.Header.Get("X-Forwarded-Host")
	if h == "" {
		h = r.Host
	} else if i := strings.IndexByte(h, ','); i >= 0 {
		h = strings.TrimSpace(h[:i])
	}
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	return strings.ToLower(h)
}

// readCookie returns the named cookie's value, or "" if absent.
// sessionCookies are every ca_session value the request carries, in the
// order the browser sent them. A browser can hold more than one: the console
// moved the cookie from the deployment's shared parent domain to each
// workspace's own domain, and until an older cookie on the parent domain is
// replaced it is sent alongside -- and it may be another workspace's.
func sessionCookies(r *http.Request) []string {
	var out []string
	for _, c := range r.Cookies() {
		if c.Name == sessionCookieName && c.Value != "" {
			out = append(out, c.Value)
		}
	}
	return out
}

// sessionResolver is the part of ControlClient that says whose a console token is.
type sessionResolver interface {
	ResolveSession(token string) (userID, email string, err error)
}

// resolveSessionCookie returns the first ca_session value that is a live
// sign-in, with its user. err is set only when no value resolved and the
// manager could not answer for at least one of them.
func resolveSessionCookie(c sessionResolver, r *http.Request) (token, userID, email string, err error) {
	for _, v := range sessionCookies(r) {
		uid, em, e := c.ResolveSession(v)
		if e != nil {
			err = e
			continue
		}
		if uid != "" {
			return v, uid, em, nil
		}
	}
	return "", "", "", err
}

func readCookie(r *http.Request, name string) string {
	c, err := r.Cookie(name)
	if err != nil {
		return ""
	}
	return c.Value
}

// absoluteURL reconstructs the full URL the browser requested, using
// X-Forwarded-Proto (set by the front TLS proxy) for the scheme, defaulting
// to https since browser-facing sites are never served plaintext.
func absoluteURL(r *http.Request, host string) string {
	scheme := r.Header.Get("X-Forwarded-Proto")
	if scheme == "" {
		scheme = "https"
	}
	return scheme + "://" + host + r.URL.RequestURI()
}

// sanitizeReqHeaders builds the header set forwarded to the connector: the
// inbound request's headers minus hop-by-hop ones, the session cookie
// stripped out of Cookie (other cookies pass through to the app), any
// client-supplied gatewayUserHeader dropped (anti-spoofing — see
// setGatewayIdentity), and X-Forwarded-For/X-Forwarded-Host added toward the
// app.
func sanitizeReqHeaders(r *http.Request, host string) map[string][]string {
	out := map[string][]string{}
	for k, vs := range r.Header {
		if hopByHopHeaders[strings.ToLower(k)] || strings.EqualFold(k, "Cookie") || strings.EqualFold(k, gatewayUserHeader) || strings.EqualFold(k, agentTokenHeader) {
			continue
		}
		cp := make([]string, len(vs))
		copy(cp, vs)
		out[k] = cp
	}
	if ck := filteredCookieHeader(r); ck != "" {
		out["Cookie"] = []string{ck}
	}
	ip := remoteIP(r)
	if ip != "" {
		if existing := r.Header.Get("X-Forwarded-For"); existing != "" {
			ip = existing + ", " + ip
		}
		out["X-Forwarded-For"] = []string{ip}
	}
	out["X-Forwarded-Host"] = []string{host}
	return out
}

// filteredCookieHeader rebuilds a Cookie header value from the request's
// parsed cookies, dropping any of the proxy's own reserved auth cookies
// (ca_session, ca_challenge, ca_recover — case-insensitively) so the app
// never sees them. This mirrors the response-side filtering in
// copyRespHeaders: even if ca_challenge/ca_recover become domain-scoped in
// the future, they must not leak upstream either.
func filteredCookieHeader(r *http.Request) string {
	cookies := r.Cookies()
	parts := make([]string, 0, len(cookies))
	for _, c := range cookies {
		if reservedAuthCookies[strings.ToLower(c.Name)] || platformCookie(c.Name) {
			continue
		}
		// The app's own cookie with a platform-like name, renamed on the way
		// out by proxyCookie, goes back to it under the name it set.
		if strings.HasPrefix(strings.ToLower(c.Name), appCookiePrefix) {
			if orig := c.Name[len(appCookiePrefix):]; platformCookie(orig) {
				parts = append(parts, orig+"="+c.Value)
				continue
			}
		}
		parts = append(parts, c.Name+"="+c.Value)
	}
	return strings.Join(parts, "; ")
}

// appCookiePrefix renames an app's own cookie whose name the proxy keeps for
// captivo.io (platformCookie) in the browser: "authjs.session-token" set by
// the app is stored as "cxapp-authjs.session-token" and sent back to the app
// as "authjs.session-token". captivo.io's own cookie arrives unprefixed and
// is still dropped. Without this an app signing people in with Auth.js (Captivo
// Portal among them) lost its session on every request (2.90.1 to 2.92.3).
const appCookiePrefix = "cxapp-"

// remoteIP returns the host part of r.RemoteAddr (falling back to the raw
// value if it has no port to split).
func remoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// trustedClientIP returns the real client IP as recorded by the trusted front
// proxy: the RIGHTMOST entry of X-Forwarded-For — the hop the immediate proxy
// appended (nginx proxy_add_x_forwarded_for / Caddy) — which a client cannot
// forge by sending its own X-Forwarded-For (any client-supplied value stays to
// the left). Falls back to the socket peer when no XFF is present (no front
// proxy). This assumes a single trusted reverse proxy in front of the
// data-plane, which the shipped deploy provides; it is the value the source-IP
// allowlist is evaluated against, so it must be the un-spoofable one.
func trustedClientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		if i := strings.LastIndexByte(xff, ','); i >= 0 {
			return strings.TrimSpace(xff[i+1:])
		}
		return strings.TrimSpace(xff)
	}
	return remoteIP(r)
}

// copyRespHeaders copies the upstream response headers into dst, stripping
// hop-by-hop ones. Set-Cookie is handled specially: it may appear multiple
// times, and any value naming one of our reserved auth cookies (ca_session,
// ca_challenge, ca_recover) is dropped so an upstream app can never set or
// overwrite the proxy's own identity cookies (session fixation guard). The
// app's own cookies are forwarded without their Domain (proxyCookie).
func copyRespHeaders(dst http.Header, src map[string][]string) {
	for k, vs := range src {
		if hopByHopHeaders[strings.ToLower(k)] {
			continue
		}
		if strings.EqualFold(k, "Set-Cookie") {
			for _, v := range vs {
				if c, ok := proxyCookie(v); ok {
					dst.Add(k, c)
				}
			}
			continue
		}
		for _, v := range vs {
			dst.Add(k, v)
		}
	}
}

// setCookieName extracts the cookie name from a Set-Cookie header value —
// the substring before the first '=', trimmed of surrounding whitespace.
func setCookieName(setCookie string) string {
	name := setCookie
	if i := strings.IndexByte(setCookie, '='); i >= 0 {
		name = setCookie[:i]
	}
	return strings.TrimSpace(name)
}

// denyPage writes a 403 response with a short, human-readable message for
// the given access-decision reason.
func denyPage(w http.ResponseWriter, r *http.Request, reason string) {
	msg, ok := denyReasonText[reason]
	if !ok {
		msg = "You don't have access to this application."
	}
	errorPage(w, r, http.StatusForbidden, "Access denied", msg,
		"Contact your administrator if you think this is a mistake.")
}

// auditEvent builds the AuditEvent for one access decision (allow or
// authenticated deny). bytes is the response body size on ALLOW (0 on
// DENY, since the deny page is written after this is constructed).
func auditEvent(decision, reason, userID, siteID, host string, r *http.Request, status int, bytes int64) AuditEvent {
	return AuditEvent{
		Timestamp: time.Now(),
		UserID:    userID,
		SiteID:    siteID,
		Host:      host,
		Method:    r.Method,
		Path:      r.URL.Path,
		Status:    status,
		BytesOut:  bytes,
		Decision:  decision,
		Reason:    reason,
		ClientIP:  trustedClientIP(r),
		UserAgent: r.UserAgent(),
	}
}

// accessLog emits one structured line per proxied request. log's default
// flags prefix it with a date/time, giving lines of the shape:
// "2026/01/02 15:04:05 user=<id> site=<id> host=<h> method=<m> path=<p> status=<s> bytes=<n>".
// requestTimes splits where a proxied request spent its time: check is the
// session, site and access decision; app is from asking the connector to the
// app's response headers (the tunnel both ways and the app's own work); body
// is sending the response on to the browser.
type requestTimes struct{ check, app, body time.Duration }

func accessLog(userID, siteID, host, method, path string, status int, bytes int64, t requestTimes) {
	log.Printf("user=%s site=%s host=%s method=%s path=%s status=%d bytes=%d ms=%d check_ms=%d app_ms=%d body_ms=%d",
		userID, siteID, host, method, path, status, bytes,
		(t.check + t.app + t.body).Milliseconds(), t.check.Milliseconds(), t.app.Milliseconds(), t.body.Milliseconds())
}

// platformCookie reports whether a cookie belongs to the Captivo sites rather
// than to the app. captivo.io's own sign-in (Auth.js) is scoped to the parent
// domain, so a browser sends it to every *.captivo.io host, a tenant's app
// hosts included; forwarding it would hand a person's Captivo session to a
// customer's internal application. The app never set these, so it loses
// nothing.
func platformCookie(name string) bool {
	n := strings.ToLower(name)
	for _, p := range []string{"__secure-next-auth.", "__host-next-auth.", "next-auth.", "__secure-authjs.", "__host-authjs.", "authjs."} {
		if strings.HasPrefix(n, p) {
			return true
		}
	}
	return false
}

// upstreamParts splits a resource's internal address into its origin
// (scheme://host[:port]) and its path ("" when it has none beyond "/").
func upstreamParts(upstream string) (origin, basePath string) {
	u, err := url.Parse(upstream)
	if err != nil || u.Host == "" {
		return "", ""
	}
	p := u.EscapedPath()
	if p == "/" {
		p = ""
	}
	return u.Scheme + "://" + u.Host, p
}

// basePathRedirect returns where to send a top-level GET for "/" when the
// internal address has a path, or "" to proxy the request as it is. Only the
// bare root is redirected: every other path is the app's own and goes through
// untouched, and a query on "/" is kept.
func basePathRedirect(r *http.Request, upstream string) string {
	if r.Method != http.MethodGet || r.URL.Path != "/" {
		return ""
	}
	_, base := upstreamParts(upstream)
	if base == "" {
		return ""
	}
	if r.URL.RawQuery != "" {
		return base + "?" + r.URL.RawQuery
	}
	return base
}

// rewriteSameOrigin points the Origin and Referer headers of a request the
// app's own pages made at the app's internal address instead of its public
// one. Some apps (CyberArk PVWA among them) check these against the address
// they know themselves by, and through the proxy they would otherwise always
// see a foreign host. Only values naming this
// proxy host are rewritten: a request carrying another site's Origin or
// Referer reaches the app as it was sent, so its cross-site defences keep
// working.
// internalForwarded makes X-Forwarded-Host and X-Forwarded-Proto name the
// app's internal address, matching Host and the rewritten Origin. An app
// that checks Origin against X-Forwarded-Host (Next.js server actions, Rails,
// Django with USE_X_FORWARDED_HOST) saw an internal Origin next to the public
// host and refused every form as a cross-site request (2.90.1 to 2.92.3). The
// app builds internal links; the proxy points those back at the public host.
// With "Send the public address" on, all of them stay public instead.
func internalForwarded(h map[string][]string, upstream string) {
	u, err := url.Parse(upstream)
	if err != nil || u.Host == "" {
		return
	}
	for k := range h {
		if strings.EqualFold(k, "X-Forwarded-Host") || strings.EqualFold(k, "X-Forwarded-Proto") {
			delete(h, k)
		}
	}
	h["X-Forwarded-Host"] = []string{u.Host}
	h["X-Forwarded-Proto"] = []string{u.Scheme}
}

func rewriteSameOrigin(h map[string][]string, host, upstream string) {
	origin, _ := upstreamParts(upstream)
	if origin == "" {
		return
	}
	for k, vs := range h {
		lk := strings.ToLower(k)
		if lk != "origin" && lk != "referer" {
			continue
		}
		for i, v := range vs {
			u, err := url.Parse(v)
			if err != nil || u.Host == "" || !strings.EqualFold(u.Hostname(), host) {
				continue
			}
			if lk == "origin" {
				vs[i] = origin
			} else {
				vs[i] = origin + u.RequestURI()
			}
		}
	}
}

// rewriteRespLocations points redirects the app makes to its own internal
// address back at the proxy host. A server that builds absolute URLs from its
// own name (IIS adding a trailing slash answers 301 Location:
// https://pam.example/PasswordVault/v10/) would otherwise send the browser
// straight to the internal host: off the proxy, outside the access decision
// and the recording, and unreachable from outside the network. Only URLs on
// the internal origin are rewritten; redirects to any other site (an identity
// provider, say) are left as they are. The proxy itself is always https.
func rewriteRespLocations(h http.Header, host, upstream string) {
	up, err := url.Parse(upstream)
	if err != nil || up.Host == "" {
		return
	}
	for _, k := range []string{"Location", "Content-Location"} {
		vs := h.Values(k)
		if len(vs) == 0 {
			continue
		}
		out := make([]string, len(vs))
		for i, v := range vs {
			out[i] = v
			u, err := url.Parse(v)
			if err != nil || !u.IsAbs() || !sameHostPort(u, up) {
				continue
			}
			u.Scheme, u.Host = "https", host
			out[i] = u.String()
		}
		h[http.CanonicalHeaderKey(k)] = out
	}
}

// sameHostPort reports whether a and b name the same host and effective port.
func sameHostPort(a, b *url.URL) bool {
	if !strings.EqualFold(a.Hostname(), b.Hostname()) {
		return false
	}
	return effectivePort(a) == effectivePort(b)
}

func effectivePort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if strings.EqualFold(u.Scheme, "http") {
		return "80"
	}
	return "443"
}

// relaxReplayCORP lets the console's recording player load a stylesheet or
// image the app marked Cross-Origin-Resource-Policy: same-origin. The player
// rebuilds the page on the console's host, one label above the app's (both
// under the same site), so the browser refused every such asset and the
// replay lost its styling (CyberArk PVWA: no logo, no layout). Only replay
// subresource requests, already signed in with the person's session cookie,
// get "same-site"; the app itself keeps its header everywhere else.
func relaxReplayCORP(h http.Header) {
	if strings.EqualFold(strings.TrimSpace(h.Get("Cross-Origin-Resource-Policy")), "same-origin") {
		h.Set("Cross-Origin-Resource-Policy", "same-site")
	}
}

// validZoneName accepts an IANA zone name's shape ("Europe/Istanbul",
// "America/Argentina/Buenos_Aires", "Etc/GMT+3", "UTC"); the browser then
// decides whether it knows the zone.
func validZoneName(z string) bool {
	if z == "" || len(z) > 64 {
		return false
	}
	for _, c := range z {
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '/' || c == '_' || c == '-' || c == '+') {
			return false
		}
	}
	return true
}
