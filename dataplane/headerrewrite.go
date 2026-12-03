package main

import (
	"net/http"
	"strings"
)

// rewriteRespHeaders points what an app's response headers say about its
// internal address at the proxy host, as rewriteRespLocations does for
// redirects and originRewriter for bodies. Each of these would otherwise send
// the browser to, or make it trust, an address it cannot reach:
//
//   - Refresh ("5; url=https://pam.example/next"): the page moves there after
//     a sign-in or a timeout and fails.
//   - Link (preload and preconnect hints): the hinted files never load.
//   - Content-Security-Policy and its Report-Only twin: a policy naming the
//     internal host allows scripts, frames and connections from there only,
//     so the browser blocks the very same files served from the proxy host.
//   - Access-Control-Allow-Origin: the app sees requests as coming from its
//     internal address (rewriteSameOrigin) and answers with that origin,
//     which the browser on the proxy host then refuses.
//   - X-Frame-Options ALLOW-FROM, for the browsers that still read it.
//
// Set-Cookie is handled by proxyCookie (in copyRespHeaders).
func rewriteRespHeaders(h http.Header, o *originRewriter) {
	if o == nil {
		return
	}
	for _, k := range []string{"Refresh", "Link", "Access-Control-Allow-Origin", "X-Frame-Options"} {
		vs := h.Values(k)
		for i, v := range vs {
			vs[i] = o.rewriteString(v)
		}
	}
	for _, k := range []string{"Content-Security-Policy", "Content-Security-Policy-Report-Only"} {
		vs := h.Values(k)
		for i, v := range vs {
			vs[i] = o.rewriteCSP(v)
		}
	}
}

// rewriteCSP points the sources of a Content-Security-Policy that name the
// internal host at the proxy host. CSP sources are often written without a
// scheme ("pam.example", "pam.example:443/api/"), which the URL rewriter does
// not touch, so each source is read on its own: an optional scheme, the host,
// an optional port and path. A source on the internal host becomes the proxy
// host over https (or wss); its port is dropped, since the proxy only listens
// on 443. A wildcard that covers the internal host ("*.example") is kept and
// the proxy host added beside it. Keywords ('self', 'nonce-…') and every other
// host are left as they are.
func (o *originRewriter) rewriteCSP(policy string) string {
	directives := strings.Split(policy, ";")
	changed := false
	for d, dir := range directives {
		fields := strings.Fields(dir)
		if len(fields) < 2 {
			continue
		}
		out := fields[:1:1]
		touched := false
		for _, src := range fields[1:] {
			repl, extra := o.cspSource(src)
			if repl != src || extra != "" {
				touched = true
			}
			out = append(out, repl)
			if extra != "" {
				out = append(out, extra)
			}
		}
		if touched {
			directives[d] = " " + strings.Join(out, " ")
			changed = true
		}
	}
	if !changed {
		return policy
	}
	return strings.TrimSpace(strings.Join(directives, ";"))
}

// cspSource returns what one CSP source becomes, and a source to add beside
// it ("" for none).
func (o *originRewriter) cspSource(src string) (string, string) {
	if strings.HasPrefix(src, "'") {
		return src, ""
	}
	scheme, rest := "", src
	if i := strings.Index(src, "://"); i > 0 {
		scheme, rest = strings.ToLower(src[:i]), src[i+3:]
		switch scheme {
		case "http", "https", "ws", "wss":
		default:
			return src, ""
		}
	}
	hostport, path := rest, ""
	if i := strings.IndexByte(rest, '/'); i >= 0 {
		hostport, path = rest[:i], rest[i:]
	}
	host, port := hostport, ""
	if i := strings.LastIndexByte(hostport, ':'); i >= 0 {
		host, port = hostport[:i], hostport[i+1:]
	}
	host = strings.ToLower(host)
	if host == "" {
		return src, ""
	}

	// Which port the source names: its own, else its scheme's, else (no
	// scheme) the protected page's, which inside the app is the upstream's.
	want := port
	switch {
	case want == "*":
	case want != "":
	case scheme != "":
		want = schemePort(scheme)
	default:
		want = o.port
	}
	if want != "*" && want != o.port {
		return src, ""
	}

	public := o.public + path
	if scheme != "" {
		if scheme == "http" || scheme == "https" {
			public = "https://" + public
		} else {
			public = "wss://" + public
		}
	}
	switch {
	case host == o.host:
		return public, ""
	case strings.HasPrefix(host, "*.") && strings.HasSuffix(o.host, host[1:]) && !strings.HasSuffix(o.public, host[1:]):
		return src, public
	}
	return src, ""
}

// proxyCookie decides what the browser receives of one Set-Cookie the app
// sent: ok is false for a cookie that must not reach it at all (one named
// like the proxy's own identity cookies, a session fixation guard), and the
// value comes back without its Domain attribute.
//
// Domain is dropped for two reasons. An app names its own domain
// ("Domain=.css.lab"), which the browser on the proxy host refuses, so the
// person signs in and lands on the sign-in page again. And a Domain the
// browser would accept is a parent of the proxy host (the tenant's or
// captivo.io itself), which would hand the app's cookie to the console and to
// every other app under it. Without Domain the cookie belongs to this app's
// host alone, which is what the app meant.
func proxyCookie(v string) (string, bool) {
	name := setCookieName(v)
	if reservedAuthCookies[strings.ToLower(name)] {
		return "", false
	}
	// An app's own Auth.js / NextAuth cookie travels under a prefixed name:
	// requests drop those names (captivo.io's sign-in reaches every host under
	// it), so unrenamed the app's session would never come back to it.
	if platformCookie(name) {
		v = appCookiePrefix + strings.TrimLeft(v, " ")
	}
	parts := strings.Split(v, ";")
	out := parts[:1:1]
	dropped := false
	for _, p := range parts[1:] {
		name, _, _ := strings.Cut(p, "=")
		if strings.EqualFold(strings.TrimSpace(name), "domain") {
			dropped = true
			continue
		}
		out = append(out, p)
	}
	if !dropped {
		return v, true
	}
	return strings.Join(out, ";"), true
}
