package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

// The isolated browser's web client is served on the console's own origin (or on
// a host of its own, viewerhost.go), but it comes from the customer's network, through a connector. Neither side of
// the relay gets more than it needs: the browser's cookies stay here
// (setKasmVNCAuth), and the answer can't set cookies, clear the console's data
// or load and reach anything outside this host.

// newKasmProxy relays one request to KasmVNC at addr, over dial. framedBy is
// who may frame the answer, as frame-ancestors takes it.
func newKasmProxy(addr, framedBy string, dial func() (net.Conn, error)) *httputil.ReverseProxy {
	proxy := httputil.NewSingleHostReverseProxy(&url.URL{Scheme: "http", Host: addr})
	proxy.Transport = &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) { return dial() },
	}
	proxy.ModifyResponse = func(resp *http.Response) error {
		for _, k := range []string{"Set-Cookie", "Clear-Site-Data", "Service-Worker-Allowed", "Refresh",
			"Access-Control-Allow-Origin", "Access-Control-Allow-Credentials", "Strict-Transport-Security", "Content-Security-Policy-Report-Only"} {
			resp.Header.Del(k)
		}
		if loc := resp.Header.Get("Location"); loc != "" && !localPath(loc) {
			resp.Header.Del("Location")
		}
		resp.Header.Set("Content-Security-Policy", kasmCSP(framedBy, resp.Request.Header.Get("X-Forwarded-Host"), resp.Request.Host))
		resp.Header.Set("X-Content-Type-Options", "nosniff")
		return nil
	}
	return proxy
}

// localPath: a redirect that stays on this host.
func localPath(loc string) bool {
	u, err := url.Parse(loc)
	return err == nil && u.Scheme == "" && u.Host == "" && !strings.HasPrefix(loc, `/\`) && !strings.HasPrefix(loc, `\`)
}

// kasmCSP lets the KasmVNC client do what it does (inline scripts, WebAssembly
// decoders, workers, data and blob images, its WebSocket) on this host only.
func kasmCSP(framedBy string, hosts ...string) string {
	ws := ""
	for _, h := range hosts {
		// Browsers that don't take 'self' to include WebSockets need it by name.
		if h != "" && strings.Trim(h, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-:[]") == "" {
			ws = " wss://" + h + " ws://" + h
			break
		}
	}
	return "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self' data: blob:" + ws +
		"; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors " + framedBy
}
