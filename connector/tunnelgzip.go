package main

import (
	"compress/gzip"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
)

// Compressing an app's text for the tunnel.
//
// Many internal apps send their scripts and styles uncompressed (CyberArk
// PVWA's IIS: an 8.6 MB main script, as is). Everything the connector sends
// crosses its own upload link and then the person's line, so the connector
// compresses text the app left plain, when the data plane asked for gzip.
// A data plane that asks for identity (older ones, the recording player's
// asset fetch) gets the body exactly as the app sent it.

// gzipMinBytes: a body known to be smaller is not worth the gzip header.
const gzipMinBytes = 1024

// gzipForTunnel reports whether resp's body should be gzipped on its way
// through the tunnel, and if so rewrites resp's headers to say it is.
func gzipForTunnel(req *http.Request, resp *http.Response) bool {
	if req.Method == http.MethodHead || resp.StatusCode != http.StatusOK {
		return false
	}
	if !acceptsGzip(req.Header.Get("Accept-Encoding")) {
		return false
	}
	if ce := strings.TrimSpace(resp.Header.Get("Content-Encoding")); ce != "" && !strings.EqualFold(ce, "identity") {
		return false
	}
	// A range answer's bytes are addressed as they are; never change them.
	if resp.Header.Get("Content-Range") != "" {
		return false
	}
	if resp.ContentLength >= 0 && resp.ContentLength < gzipMinBytes {
		return false
	}
	if !compressibleType(resp.Header.Get("Content-Type")) {
		return false
	}
	resp.Header.Del("Content-Length")
	resp.Header.Set("Content-Encoding", "gzip")
	resp.Header.Add("Vary", "Accept-Encoding")
	return true
}

// compressibleType is text worth compressing that is read whole: pages,
// scripts, styles, JSON, XML and SVG. Event streams are read as they arrive and
// would stall in the compressor's buffer; images, media and archives are
// compressed already.
func compressibleType(ct string) bool {
	mt, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	switch mt {
	case "text/event-stream":
		return false
	case "application/javascript", "application/x-javascript", "application/json", "application/xml",
		"application/xhtml+xml", "image/svg+xml", "application/manifest+json":
		return true
	}
	return strings.HasPrefix(mt, "text/") || strings.HasSuffix(mt, "+json") || strings.HasSuffix(mt, "+xml")
}

// acceptsGzip reports whether an Accept-Encoding value takes gzip (and does
// not refuse it with q=0).
func acceptsGzip(v string) bool {
	for _, part := range strings.Split(v, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		params = strings.ToLower(strings.ReplaceAll(params, " ", ""))
		if q, ok := strings.CutPrefix(params, "q="); ok {
			if f, err := strconv.ParseFloat(q, 64); err == nil && f == 0 {
				return false
			}
		}
		return true
	}
	return false
}

// gzipStream compresses body as it is read. Fast level: the line, not the
// connector's CPU, is what the person waits for. stop ends the compressor
// when the reader gives up early (the tunnel stream closed), so it never
// waits on a write nobody will read.
func gzipStream(body io.Reader) (r io.Reader, stop func()) {
	pr, pw := io.Pipe()
	go func() {
		zw, _ := gzip.NewWriterLevel(pw, gzip.BestSpeed)
		_, err := io.Copy(zw, body)
		if cerr := zw.Close(); err == nil {
			err = cerr
		}
		pw.CloseWithError(err)
	}()
	return pr, func() { _ = pr.Close() }
}
