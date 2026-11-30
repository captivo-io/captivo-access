package main

import (
	"bytes"
	"compress/gzip"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/kurtserdar/captivo-access/tunnel"
)

const testPublic = "cyberark.acme.cloud.captivo.io"

func TestOriginRewriterPointsTheInternalOriginAtTheProxy(t *testing.T) {
	o := newOriginRewriter("https://pam.css.lab/PasswordVault/v10/", testPublic)
	for in, want := range map[string]string{
		// CyberArk PVWA's Classic Options (LoadConfigFile).
		`{"d":"https://pam.css.lab/PasswordVault/editor.aspx?Data=Mz%3d%3d"}`: `{"d":"https://` + testPublic + `/PasswordVault/editor.aspx?Data=Mz%3d%3d"}`,
		`{"u":"https:\/\/PAM.css.lab\/x"}`:                                    `{"u":"https:\/\/` + testPublic + `\/x"}`,
		`<a href="https://pam.css.lab:443/a">`:                                `<a href="https://` + testPublic + `/a">`,
		`go to https://pam.css.lab.`:                                          `go to https://` + testPublic + `.`,
		`a https://pam.css.lab b https://pam.css.lab/c`:                       `a https://` + testPublic + ` b https://` + testPublic + `/c`,
		// Not the internal origin: another port, scheme or host, or a longer name.
		`https://pam.css.lab:8443/a`:      `https://pam.css.lab:8443/a`,
		`http://pam.css.lab/a`:            `http://pam.css.lab/a`,
		`https://pam.css.lab.evil.test/a`: `https://pam.css.lab.evil.test/a`,
		`https://pam.css.labs/a`:          `https://pam.css.labs/a`,
		`https://xpam.css.lab/a`:          `https://xpam.css.lab/a`,
		`xhttps://pam.css.lab/a`:          `xhttps://pam.css.lab/a`,
		`nothing here`:                    `nothing here`,
	} {
		if got, _ := o.rewrite([]byte(in)); string(got) != want {
			t.Errorf("rewrite(%s) = %s, want %s", in, got, want)
		}
	}
	h := newOriginRewriter("http://app.lab:8080", testPublic)
	if got, n := h.rewrite([]byte(`"http://app.lab:8080/x" "http://app.lab/x"`)); n != 1 || string(got) != `"https://`+testPublic+`/x" "http://app.lab/x"` {
		t.Errorf("non-default port: %s (%d)", got, n)
	}
}

func TestWriteProxyResponseRewritesTheInternalOriginInText(t *testing.T) {
	p := &BrowserProxy{}
	inj := injections{upload: true, download: true, origin: newOriginRewriter("https://pam.css.lab/PasswordVault/", testPublic)}
	body := `{"d":"https://pam.css.lab/PasswordVault/editor.aspx?Data=x"}`
	want := `{"d":"https://` + testPublic + `/PasswordVault/editor.aspx?Data=x"}`

	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write([]byte(body))
	_ = zw.Close()

	for name, tc := range map[string]struct {
		hdr  map[string][]string
		body []byte
	}{
		"plain":   {map[string][]string{"Content-Type": {"application/json; charset=utf-8"}, "Content-Length": {"60"}}, []byte(body)},
		"gzipped": {map[string][]string{"Content-Type": {"application/json"}, "Content-Encoding": {"gzip"}}, gz.Bytes()},
	} {
		w := httptest.NewRecorder()
		for k, v := range tc.hdr {
			w.Header()[k] = v
		}
		p.writeProxyResponse(w, tunnel.DialResponse{Status: 200, Header: tc.hdr}, bytes.NewReader(tc.body), inj)
		if got := w.Body.String(); got != want {
			t.Errorf("%s: body = %s", name, got)
		}
		if w.Header().Get("Content-Encoding") != "" || w.Header().Get("Content-Length") != strconv.Itoa(len(want)) {
			t.Errorf("%s: headers %v", name, w.Header())
		}
	}

	// Not text, or text without the address: byte for byte, compressed or not.
	for _, tc := range []struct {
		hdr  map[string][]string
		body []byte
	}{
		{map[string][]string{"Content-Type": {"image/png"}}, []byte("https://pam.css.lab/x")},
		{map[string][]string{"Content-Type": {"text/plain"}}, []byte("https://pam.css.lab/x")},
		{map[string][]string{"Content-Type": {"application/json"}, "Content-Encoding": {"gzip"}}, func() []byte {
			var b bytes.Buffer
			z := gzip.NewWriter(&b)
			_, _ = z.Write([]byte(`{"a":1}`))
			_ = z.Close()
			return b.Bytes()
		}()},
		{map[string][]string{"Content-Type": {"application/json"}, "Content-Encoding": {"br"}}, []byte("opaque")},
	} {
		w := httptest.NewRecorder()
		p.writeProxyResponse(w, tunnel.DialResponse{Status: 200, Header: tc.hdr}, bytes.NewReader(tc.body), inj)
		if !bytes.Equal(w.Body.Bytes(), tc.body) {
			t.Errorf("%v: body changed to %q", tc.hdr, w.Body.Bytes())
		}
	}
}

func TestUpstreamAcceptEncodingOnlyAsksForWhatCanBeOpened(t *testing.T) {
	for in, want := range map[string]string{
		"gzip, deflate, br, zstd": "gzip",
		"br, deflate":             "deflate",
		"br":                      "identity",
		"":                        "identity",
	} {
		if got := upstreamAcceptEncoding(in); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}
