package main

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"io"
	"mime"
	"net/url"
	"strings"
)

// originRewriter points absolute URLs on a web app's internal address, written
// into a response body, at the proxy host instead.
//
// Redirect headers are rewritten already (rewriteRespLocations), but an app
// can also hand the browser its own address in a body. CyberArk PVWA's Classic
// Options answers LoadConfigFile with
// {"d":"https://pam.example/PasswordVault/editor.aspx?Data=..."} and navigates
// there: the browser left the proxy for an address it cannot reach from
// outside and stopped at "Redirecting...". Only the internal origin itself is
// rewritten (same host, same effective port, as rewriteRespLocations decides);
// a longer host that merely starts with it, or any other site, is left alone.
// Both the plain spelling and JSON's escaped one (https:\/\/host) are handled.
type originRewriter struct {
	scheme string // the upstream's scheme, lower case
	host   string // the upstream's host name, lower case
	port   string // the upstream's effective port
	public string // the proxy host
}

func newOriginRewriter(upstream, publicHost string) *originRewriter {
	u, err := url.Parse(upstream)
	if err != nil || u.Host == "" || publicHost == "" {
		return nil
	}
	return &originRewriter{
		scheme: strings.ToLower(u.Scheme),
		host:   strings.ToLower(u.Hostname()),
		port:   effectivePort(u),
		public: publicHost,
	}
}

// rewrite returns body with every internal-origin URL pointed at the proxy
// host, and how many it rewrote. With none, body comes back unchanged.
func (o *originRewriter) rewrite(body []byte) ([]byte, int) {
	if o == nil || len(body) == 0 {
		return body, 0
	}
	lower := asciiLower(body)
	if !bytes.Contains(lower, []byte(o.host)) {
		return body, 0
	}
	var out bytes.Buffer
	last, n := 0, 0
	for i := 0; i < len(lower); {
		m, sepLen, ok := o.matchAt(lower, i)
		if !ok {
			i++
			continue
		}
		sep := string(body[i+len(o.scheme) : i+len(o.scheme)+sepLen])
		out.Write(body[last:i])
		out.WriteString("https" + sep + o.public)
		last, i = i+m, i+m
		n++
	}
	if n == 0 {
		return body, 0
	}
	out.Write(body[last:])
	return out.Bytes(), n
}

// matchAt reports whether an internal-origin URL starts at lower[i]: the
// upstream scheme, "://" or `:\/\/`, the host, an optional port equal to the
// upstream's effective one, and then something that cannot continue a host
// name. It returns the length of the matched origin and of the separator.
func (o *originRewriter) matchAt(lower []byte, i int) (int, int, bool) {
	rest := lower[i:]
	if !bytes.HasPrefix(rest, []byte(o.scheme)) {
		return 0, 0, false
	}
	// The scheme must not be the tail of a longer word ("xhttps://").
	if i > 0 && isSchemeByte(lower[i-1]) {
		return 0, 0, false
	}
	j := len(o.scheme)
	sepLen := 0
	switch {
	case bytes.HasPrefix(rest[j:], []byte("://")):
		sepLen = 3
	case bytes.HasPrefix(rest[j:], []byte(`:\/\/`)):
		sepLen = 5
	default:
		return 0, 0, false
	}
	j += sepLen
	if !bytes.HasPrefix(rest[j:], []byte(o.host)) {
		return 0, 0, false
	}
	j += len(o.host)
	port := defaultPort(o.scheme)
	if j < len(rest) && rest[j] == ':' {
		k := j + 1
		for k < len(rest) && rest[k] >= '0' && rest[k] <= '9' {
			k++
		}
		if k > j+1 {
			port = string(rest[j+1 : k])
			j = k
		}
	}
	if port != o.port {
		return 0, 0, false
	}
	if j < len(rest) && continuesHost(rest[j:]) {
		return 0, 0, false
	}
	return j, sepLen, true
}

func defaultPort(scheme string) string {
	if scheme == "http" {
		return "80"
	}
	return "443"
}

// continuesHost reports whether rest (what follows a matched host) would make
// the host name longer: a letter, digit, hyphen or underscore, or a dot
// followed by one ("pam.example.evil.test"). A dot ending a sentence does not.
func continuesHost(rest []byte) bool {
	c := rest[0]
	if isHostByte(c) {
		return true
	}
	return c == '.' && len(rest) > 1 && isHostByte(rest[1])
}

func isHostByte(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_'
}

func isSchemeByte(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '-' || c == '.'
}

// asciiLower lowers ASCII letters only, so offsets stay those of the input.
func asciiLower(b []byte) []byte {
	out := make([]byte, len(b))
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		out[i] = c
	}
	return out
}

// isRewritableText reports whether a response is text in which an app names
// URLs for the browser to follow: HTML, scripts, JSON, CSS and XML. Anything
// else (images, downloads, plain text, event streams) is never touched.
func isRewritableText(header map[string][]string) bool {
	ct := headerValue(header, "Content-Type")
	if ct == "" {
		return false
	}
	mt, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	switch mt {
	case "text/html", "application/xhtml+xml", "text/css", "text/javascript", "application/javascript",
		"application/x-javascript", "application/json", "text/json", "text/xml", "application/xml":
		return true
	}
	return strings.HasSuffix(mt, "+json") || strings.HasSuffix(mt, "+xml")
}

func headerValue(header map[string][]string, name string) string {
	for k, vs := range header {
		if strings.EqualFold(k, name) && len(vs) > 0 {
			return strings.TrimSpace(vs[0])
		}
	}
	return ""
}

func delHeader(header map[string][]string, name string) {
	for k := range header {
		if strings.EqualFold(k, name) {
			delete(header, k)
		}
	}
}

// contentCoding is the response's Content-Encoding, lower case; "" for none
// or identity.
func contentCoding(header map[string][]string) string {
	v := strings.ToLower(headerValue(header, "Content-Encoding"))
	if v == "identity" {
		return ""
	}
	return v
}

// decodeBody inflates a gzip or deflate body, refusing one that inflates past
// limit. ok is false for any other coding or a corrupt body.
func decodeBody(coding string, raw []byte, limit int64) ([]byte, bool) {
	var r io.Reader
	switch coding {
	case "":
		return raw, true
	case "gzip", "x-gzip":
		zr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, false
		}
		defer zr.Close()
		r = zr
	case "deflate":
		// HTTP "deflate" is zlib-wrapped in practice; some servers send raw.
		if zr, err := zlib.NewReader(bytes.NewReader(raw)); err == nil {
			defer zr.Close()
			r = zr
		} else {
			r = flate.NewReader(bytes.NewReader(raw))
		}
	default:
		return nil, false
	}
	out, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil || int64(len(out)) > limit {
		return nil, false
	}
	return out, true
}

// upstreamAcceptEncoding is what the proxy asks the app for: only codings it
// can open again to rewrite a body, in the browser's own preference.
func upstreamAcceptEncoding(clientValue string) string {
	if acceptsGzip(clientValue) {
		return "gzip"
	}
	if strings.Contains(strings.ToLower(clientValue), "deflate") {
		return "deflate"
	}
	return "identity"
}

// acceptsGzip reports whether an Accept-Encoding value takes gzip (and does
// not refuse it with q=0).
func acceptsGzip(v string) bool {
	for _, part := range strings.Split(v, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		q := strings.ReplaceAll(strings.ToLower(params), " ", "")
		return q != "q=0" && q != "q=0.0" && q != "q=0.00" && q != "q=0.000"
	}
	return false
}

// gzipMinBytes: smaller bodies are sent as they are; compressing them saves
// less than the header costs.
const gzipMinBytes = 1024

// gzipBody compresses a body the proxy changed before it goes to the browser.
// Fast level: this runs on every rewritten page, and the line, not the CPU,
// is what the person waits for.
func gzipBody(b []byte) ([]byte, bool) {
	if len(b) < gzipMinBytes {
		return nil, false
	}
	var out bytes.Buffer
	zw, err := gzip.NewWriterLevel(&out, gzip.BestSpeed)
	if err != nil {
		return nil, false
	}
	if _, err := zw.Write(b); err != nil {
		return nil, false
	}
	if err := zw.Close(); err != nil {
		return nil, false
	}
	return out.Bytes(), true
}
